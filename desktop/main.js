// Picaphone desktop: finds phones in network camera mode, shows their health and camera controls, and records them.
const { app, BrowserWindow, ipcMain, shell, dialog, safeStorage, clipboard, protocol, net } = require('electron');
const { pathToFileURL } = require('url');
const fs = require('fs');
const path = require('path');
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
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

// The web viewer (QR pairing over WebRTC), bundled from ../public by "npm run sync". It is served on a private
// picaphone:// scheme because Chromium won't load its ES modules from file://.
const WEB = path.join(__dirname, 'web');
protocol.registerSchemesAsPrivileged([{ scheme: 'picaphone', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
let viewerWin = null;
function openViewer() {
  if (viewerWin) return viewerWin.focus();
  viewerWin = new BrowserWindow({ width: 1280, height: 820, minWidth: 700, minHeight: 500, backgroundColor: '#0e0f12', title: 'Picaphone viewer' });
  viewerWin.setMenuBarVisibility(false);
  viewerWin.loadURL('picaphone://app/viewer/index.html');
  viewerWin.on('closed', () => { viewerWin = null; });
}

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
ipcMain.handle('viewer:open', () => { openViewer(); });
ipcMain.handle('rtsp', async (_e, id) => phones.rtspUrl(await phone(id)));

// ---------- life cycle ----------

app.whenReady().then(() => {
  load();
  protocol.handle('picaphone', (req) => {
    const file = path.join(WEB, decodeURIComponent(new URL(req.url).pathname));
    if (!file.startsWith(WEB + path.sep)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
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
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
