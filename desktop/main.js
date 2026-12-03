// Picaphone desktop: finds phones, shows their health and camera controls, mixes them in a studio and records them.
const { app, BrowserWindow, ipcMain, shell, dialog, safeStorage, clipboard } = require('electron');
const { spawn, execFile } = require('child_process');
const http = require('http');
const { pathToFileURL } = require('url');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const phones = require('./phones');
const recorder = require('./recorder');

// ---------- saved state: known phones and settings, in the app's own data folder ----------

const dataFile = () => path.join(app.getPath('userData'), 'picaphone.json');
let store = { phones: {}, folder: null };
function load() {
  try { store = { ...store, ...JSON.parse(fs.readFileSync(dataFile(), 'utf8')) }; } catch { /* first run */ }
}
function save() { fs.writeFileSync(dataFile(), JSON.stringify(store, null, 2)); }
const folder = () => store.folder || path.join(app.getPath('videos'), 'Picaphone');
const pictures = () => path.join(app.getPath('pictures'), 'Picaphone');
const stopFolder = () => path.join(pictures(), 'Stop motion');

// The studio plays sound from videos and phones without a click first.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// Passwords are kept encrypted by the system keychain when it offers one.
const seal = (p) => safeStorage.isEncryptionAvailable() ? 'enc:' + safeStorage.encryptString(p).toString('base64') : p;
const unseal = async (p) => p && p.startsWith('enc:') ? (await safeStorage.decryptStringAsync(Buffer.from(p.slice(4), 'base64'))).result : p;
const phone = async (id) => { const p = store.phones[id]; return p && { ...p, password: await unseal(p.password) }; };

const online = new Set();
let win;

function publicList() {
  const rec = recorder.status();
  return Object.values(store.phones).map((p) => ({
    id: p.id, name: p.name, host: p.host, model: p.model, online: online.has(p.id), hasPassword: !!p.password, recording: rec[p.id] || null,
  }));
}
const changed = () => win && !win.isDestroyed() && win.webContents.send('phones', publicList());

// Look for phones every few seconds; a phone that moved to a new address is followed by its id.
async function scan() {
  const found = await phones.discover();
  const seen = new Set();
  for (const f of found) {
    seen.add(f.id);
    // A phone first added by its address keeps its password and name once discovery finds it.
    const byHost = store.phones[f.host];
    if (byHost && !store.phones[f.id]) { store.phones[f.id] = { ...byHost, id: f.id }; delete store.phones[f.host]; }
    const p = store.phones[f.id] || { id: f.id, name: 'Picaphone' + (f.model ? ` (${f.model})` : '') };
    store.phones[f.id] = { ...p, host: f.host, port: f.port, model: f.model };
  }
  // Phones added by address don't answer probes from every network; count them online if the API answers.
  for (const p of Object.values(store.phones)) {
    if (!seen.has(p.id)) {
      try { await phones.request(await phone(p.id), 'GET', '/api/status'); seen.add(p.id); } catch { /* offline */ }
    }
  }
  online.clear(); seen.forEach((id) => online.add(id));
  save();
  changed();
}

// ---------- the window ----------

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 900, minHeight: 600,
    backgroundColor: '#0e0f12',
    title: 'Picaphone',
    // Not throttled when hidden or behind OBS, so the program output keeps its frame rate.
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

// ---------- the studio: live pictures in, program out ----------

// Each phone's RTSP picture is rewrapped (not re-encoded) by ffmpeg as fragmented MP4 for a <video> in the window.
const live = new Map(); // source key → ffmpeg process
let liveGen = 0; // each stream's number, so the window can ignore bytes from one it replaced
// A key is "net:<phone id>" for a phone, whose stream is copied as it is, or "url:<n>" for any other stream link,
// which is re-encoded to H.264 and AAC because it could be in any format.
ipcMain.handle('live:start', async (e, key, url) => {
  live.get(key)?.kill();
  let args;
  if (key.startsWith('net:')) {
    args = ['-rtsp_transport', 'tcp', '-fflags', 'nobuffer', '-i', phones.rtspUrl(await phone(key.slice(4))), '-c', 'copy'];
  } else {
    const isLive = /^(rtsp|rtmp|srt|udp|tcp):/i.test(url);
    args = [...(isLive ? (/^rtsp:/i.test(url) ? ['-rtsp_transport', 'tcp'] : []) : ['-re']), '-i', url,
      '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-g', '30', '-c:a', 'aac', '-ar', '48000'];
  }
  const proc = spawn(recorder.ffmpeg, ['-hide_banner', '-loglevel', 'error', ...args,
    '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '100000', 'pipe:1']);
  live.set(key, proc);
  const to = e.sender, gen = ++liveGen;
  proc.stdout.on('data', (chunk) => live.get(key) === proc && !to.isDestroyed() && to.send('live:data', { key, gen, chunk }));
  proc.on('exit', () => {
    if (live.get(key) !== proc) return; // replaced by a newer one
    live.delete(key);
    if (!to.isDestroyed()) to.send('live:end', { key, gen });
  });
  return gen;
});
ipcMain.handle('live:stop', (_e, key) => { live.get(key)?.kill(); live.delete(key); });

// The program (what is on air) is served as MJPEG on this computer only, for an OBS Browser Source,
// whose OBS Virtual Camera then turns it into a webcam.
const PROGRAM_PORT = 47554;
const programUrl = `http://127.0.0.1:${PROGRAM_PORT}/`;
const watchers = new Set();
const tellWatchers = () => win && !win.isDestroyed() && win.webContents.send('program:watchers', watchers.size);
http.createServer((req, res) => {
  if (req.url.startsWith('/program.mjpg')) {
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame', 'Cache-Control': 'no-store' });
    watchers.add(res); tellWatchers();
    req.on('close', () => { watchers.delete(res); tellWatchers(); });
  } else {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>Picaphone program</title><body style="margin:0;background:#000;overflow:hidden">' +
      '<img src="/program.mjpg" style="width:100vw;height:100vh;object-fit:contain;display:block">');
  }
}).on('error', (e) => console.warn('program output:', e.message)).listen(PROGRAM_PORT, '127.0.0.1');
ipcMain.on('program:frame', (_e, buf) => {
  const jpg = Buffer.from(buf);
  for (const res of watchers) {
    if (res.writableLength > 4e6) continue; // a slow watcher skips frames instead of piling them up
    res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.length}\r\n\r\n`);
    res.write(jpg); res.write('\r\n');
  }
});
ipcMain.handle('program:url', () => programUrl);

// Recordings made in the window (the program, and phones paired by QR code) arrive as MediaRecorder chunks.
// They are written to a ".rec" file, which the library ignores, and remuxed into a normal video when they stop.
const takes = new Map(); // token → { fd, part, file }
ipcMain.handle('take:open', (_e, name, ext) => {
  fs.mkdirSync(folder(), { recursive: true });
  const file = path.join(folder(), `${recorder.safe(name)} ${recorder.stamp()}.${ext === 'webm' ? 'webm' : 'mp4'}`);
  const part = file + '.rec';
  const token = crypto.randomUUID();
  takes.set(token, { fd: fs.openSync(part, 'w'), part, file });
  return token;
});
ipcMain.handle('take:chunk', (_e, token, buf) => { const t = takes.get(token); if (t) fs.writeSync(t.fd, Buffer.from(buf)); });
ipcMain.handle('take:close', async (_e, token) => {
  const t = takes.get(token);
  if (!t) return;
  takes.delete(token);
  fs.closeSync(t.fd);
  // MediaRecorder's sound is Opus, which QuickTime and many editors can't open inside an MP4, so it becomes AAC.
  await new Promise((resolve) => execFile(recorder.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', t.part, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
    '-movflags', '+faststart', '-y', t.file], (err) => { if (err) fs.renameSync(t.part, t.file); else fs.rmSync(t.part, { force: true }); resolve(); }));
  return t.file;
});

// ---------- what the window can ask for ----------

ipcMain.handle('phones:list', () => publicList());
ipcMain.handle('phones:scan', () => scan().then(publicList));
ipcMain.handle('phones:add', async (_e, host, password) => {
  host = host.trim().replace(/^https?:\/\//, '').replace(/[:/].*$/, '');
  const p = { id: host, name: `Picaphone at ${host}`, host, port: 8000, password: seal(password) };
  const r = await phones.request({ ...p, password }, 'GET', '/api/status');
  if (r.status === 401) throw new Error('Wrong password');
  if (r.status !== 200) throw new Error(`The phone answered ${r.status}`);
  store.phones[host] = p; online.add(host); save(); changed();
  return host;
});
ipcMain.handle('phones:password', async (_e, id, password) => {
  const r = await phones.request({ ...(await phone(id)), password }, 'GET', '/api/status');
  if (r.status === 401) throw new Error('Wrong password');
  store.phones[id].password = seal(password); save(); changed();
});
ipcMain.handle('phones:rename', (_e, id, name) => { store.phones[id].name = name.trim() || store.phones[id].name; save(); changed(); });
ipcMain.handle('phones:forget', (_e, id) => { recorder.stop(id); delete store.phones[id]; save(); changed(); });

// The phone's control API: returns { status, type, data } where data is text, or bytes for images.
ipcMain.handle('api', async (_e, id, method, apiPath, body) => {
  const p = await phone(id);
  if (!p) throw new Error('Unknown phone');
  const r = await phones.request(p, method, apiPath, body === undefined ? undefined : JSON.stringify(body));
  if (r.status === 401) throw new Error('Wrong password');
  if (r.status !== 200) throw new Error(`The phone answered ${r.status}`);
  return { type: r.type, data: r.type.startsWith('image/') ? r.data : r.data.toString('utf8') };
});

ipcMain.handle('record:start', async (_e, id) => {
  const p = await phone(id);
  recorder.start(id, p.name, phones.rtspUrl(p), folder(), (error, file) => {
    if (win && !win.isDestroyed()) win.webContents.send('recorded', { id, error, file });
    changed();
  });
  changed();
});
ipcMain.handle('record:stop', (_e, id) => recorder.stop(id));
ipcMain.handle('record:status', () => recorder.status());

ipcMain.handle('library:list', () => recorder.list(folder(), path.join(app.getPath('userData'), 'thumbs')));
ipcMain.handle('library:folder', () => folder());
ipcMain.handle('library:open', () => { fs.mkdirSync(folder(), { recursive: true }); return shell.openPath(folder()); });
ipcMain.handle('library:choose', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: folder() });
  if (!r.canceled) { store.folder = r.filePaths[0]; save(); }
  return folder();
});
// Only files inside the recordings folder can be touched from the window.
const inside = (f) => path.resolve(f).startsWith(path.resolve(folder()) + path.sep);
ipcMain.handle('library:reveal', (_e, f) => inside(f) && shell.showItemInFolder(f));
ipcMain.handle('library:trash', (_e, f) => inside(f) && shell.trashItem(f));
ipcMain.handle('library:rename', (_e, f, name) => {
  if (!inside(f)) return f;
  const to = path.join(path.dirname(f), name.replace(/[\\/:*?"<>|]/g, '-').replace(/(\.mp4)?$/i, path.extname(f)));
  if (fs.existsSync(to)) throw new Error('A file with that name already exists');
  fs.renameSync(f, to);
  return to;
});
ipcMain.handle('copy', (_e, text) => clipboard.writeText(text));

// ---------- other sources, and files the window may play ----------

ipcMain.handle('sources:list', () => store.sources || []);
ipcMain.handle('sources:save', (_e, list) => { store.sources = list; save(); });
const KINDS = {
  video: [{ name: 'Videos', extensions: ['mp4', 'mov', 'm4v', 'webm', 'mkv'] }],
  audio: [{ name: 'Sounds and music', extensions: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'flac', 'opus', 'webm'] }],
};
ipcMain.handle('files:choose', async (_e, kind) => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], filters: KINDS[kind] || KINDS.video });
  return r.canceled ? [] : r.filePaths.map((f) => ({ path: f, name: path.basename(f), url: pathToFileURL(f).href }));
});

// ---------- pictures: captures from the studio, and stop-motion frames ----------

const within = (dir, f) => path.resolve(f).startsWith(path.resolve(dir) + path.sep);
ipcMain.handle('pictures:save', (_e, name, buf) => {
  fs.mkdirSync(pictures(), { recursive: true });
  const file = path.join(pictures(), `${recorder.safe(name)} ${recorder.stamp()}.jpg`);
  fs.writeFileSync(file, Buffer.from(buf));
  return file;
});
ipcMain.handle('pictures:list', () => {
  if (!fs.existsSync(pictures())) return [];
  return fs.readdirSync(pictures()).filter((f) => /\.(jpe?g|png)$/i.test(f)).map((f) => path.join(pictures(), f))
    .map((f) => ({ path: f, name: path.basename(f), url: pathToFileURL(f).href, mtime: fs.statSync(f).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
});
ipcMain.handle('pictures:folder', () => { fs.mkdirSync(pictures(), { recursive: true }); return shell.openPath(pictures()); });
ipcMain.handle('pictures:reveal', (_e, f) => within(pictures(), f) && shell.showItemInFolder(f));
ipcMain.handle('pictures:trash', (_e, f) => within(pictures(), f) && shell.trashItem(f));

// A stop-motion project is a folder of numbered JPEGs; deleting a frame leaves a gap in the numbers, which is fine.
const project = (name) => {
  const dir = path.join(stopFolder(), recorder.safe(name).trim() || 'Untitled');
  if (!within(stopFolder(), dir)) throw new Error('Bad project name');
  return dir;
};
const frames = (dir) => fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^\d+\.jpg$/.test(f)).sort() : [];
ipcMain.handle('stop:projects', () => fs.existsSync(stopFolder())
  ? fs.readdirSync(stopFolder(), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => ({ name: d.name, frames: frames(path.join(stopFolder(), d.name)).length }))
  : []);
ipcMain.handle('stop:frames', (_e, name) => {
  const dir = project(name);
  return frames(dir).map((f) => ({ name: f, url: pathToFileURL(path.join(dir, f)).href + '?' + fs.statSync(path.join(dir, f)).mtimeMs }));
});
ipcMain.handle('stop:add', (_e, name, buf) => {
  const dir = project(name);
  fs.mkdirSync(dir, { recursive: true });
  const last = frames(dir).pop();
  const f = String((last ? parseInt(last, 10) : 0) + 1).padStart(5, '0') + '.jpg';
  fs.writeFileSync(path.join(dir, f), Buffer.from(buf));
  return { name: f, url: pathToFileURL(path.join(dir, f)).href };
});
ipcMain.handle('stop:remove', (_e, name, f) => { const file = path.join(project(name), path.basename(f)); return fs.existsSync(file) && shell.trashItem(file); });
ipcMain.handle('stop:reveal', (_e, name) => { const dir = project(name); fs.mkdirSync(dir, { recursive: true }); return shell.openPath(dir); });
// Export plays each frame for 1/fps of a second through ffmpeg's concat list, into the recordings folder.
ipcMain.handle('stop:export', (_e, name, fps) => new Promise((resolve, reject) => {
  const dir = project(name), list = frames(dir);
  if (!list.length) return reject(new Error('No frames yet'));
  fs.mkdirSync(folder(), { recursive: true });
  const listFile = path.join(app.getPath('temp'), `picaphone-${Date.now()}.txt`);
  const q = (f) => `file '${path.join(dir, f).replace(/'/g, "'\\''")}'`;
  fs.writeFileSync(listFile, list.map((f) => `${q(f)}\nduration ${1 / fps}`).join('\n') + `\n${q(list[list.length - 1])}\n`);
  const out = path.join(folder(), `${recorder.safe(name)} ${recorder.stamp()}.mp4`);
  execFile(recorder.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile,
    '-vf', `fps=${fps},scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p`, '-c:v', 'libx264', '-crf', '18', '-movflags', '+faststart', '-y', out], (err, _o, errText) => {
    fs.rmSync(listFile, { force: true });
    if (err) reject(new Error((errText || err.message).trim().split('\n').pop())); else resolve(out);
  });
}));
ipcMain.handle('rtsp', async (_e, id) => phones.rtspUrl(await phone(id)));

// ---------- life cycle ----------

app.whenReady().then(() => {
  load();
  createWindow();
  scan();
  setInterval(scan, 8000);
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

// Recordings are finished properly before the app quits, so no file is left half-written.
let quitting = false;
app.on('before-quit', (e) => {
  if (quitting || recorder.active.size === 0) return;
  e.preventDefault();
  quitting = true;
  const done = [...recorder.active.values()].map((r) => r.done);
  [...recorder.active.keys()].forEach(recorder.stop);
  Promise.all(done).then(() => app.quit());
});
app.on('will-quit', () => { live.forEach((p) => p.kill()); takes.forEach((t) => fs.closeSync(t.fd)); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
