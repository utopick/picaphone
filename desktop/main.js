// Picaphone desktop: finds phones, shows their health and camera controls, mixes them in a studio and records them.
const { app, BrowserWindow, ipcMain, shell, dialog, safeStorage, clipboard } = require('electron');
const { spawn } = require('child_process');
const http = require('http');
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
const live = new Map(); // phone id → ffmpeg process
let liveGen = 0; // each stream's number, so the window can ignore bytes from one it replaced
ipcMain.handle('live:start', async (e, id) => {
  // Always a fresh ffmpeg: a reloaded window needs the stream's first bytes (its init segment) again.
  live.get(id)?.kill();
  const p = await phone(id);
  const proc = spawn(recorder.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-fflags', 'nobuffer', '-i', phones.rtspUrl(p),
    '-an', '-c:v', 'copy', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '100000', 'pipe:1']);
  live.set(id, proc);
  const to = e.sender, gen = ++liveGen;
  proc.stdout.on('data', (chunk) => live.get(id) === proc && !to.isDestroyed() && to.send('live:data', { id, gen, chunk }));
  proc.on('exit', () => {
    if (live.get(id) !== proc) return; // replaced by a newer one
    live.delete(id);
    if (!to.isDestroyed()) to.send('live:end', { id, gen });
  });
  return gen;
});
ipcMain.handle('live:stop', (_e, id) => { live.get(id)?.kill(); live.delete(id); });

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
  await recorder.remux(t.part, t.file);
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
