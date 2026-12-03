// The desktop window: the phone list with health on the left, and the studio, a phone's controls or the recordings.
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids.filter((k) => k != null)); return e; };

let phones = [];
let view = { kind: 'studio' }; // or { kind: 'phone', id }, { kind: 'library' }, { kind: 'pictures' } or { kind: 'stopmotion' }
let panel = null; // the mounted control panel, destroyed when the view changes
const health = {}; // phone id → last /api/status health

const fmtTime = (s) => [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(Math.floor(n)).padStart(2, '0')).join(':');
const fmtSize = (b) => b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(1) + ' MB';

function toast(text, { error = false, action } = {}) {
  const t = el('div', { className: 'toast' + (error ? ' err' : '') }, el('span', { textContent: text }), action || null);
  $('toasts').append(t);
  setTimeout(() => t.remove(), error ? 9000 : 6000);
}

/** A small form in a dialog (Electron has no prompt()). Resolves to the values, or null if cancelled. */
function ask(title, text, fields) {
  const d = $('ask');
  $('askTitle').textContent = title;
  $('askText').textContent = text;
  const inputs = fields.map((f) => el('input', { placeholder: f.placeholder || '', value: f.value || '', type: f.type || 'text', required: true }));
  $('askFields').replaceChildren(...inputs);
  d.showModal();
  inputs[0].select();
  return new Promise((resolve) => {
    d.onclose = () => resolve(d.returnValue === 'ok' ? inputs.map((i) => i.value) : null);
  });
}

// ---------- phones ----------

function batteryIcon(pct) {
  const b = el('span', { className: 'battery' }, el('i'));
  b.firstChild.style.width = `calc(${Math.max(4, pct)}% - 2px)`;
  return b;
}

function renderPhones() {
  const list = $('phones');
  // Phones paired by QR code, webcams, stream links and videos live in the studio only, so they have no health here.
  const KIND = { rtc: 'paired by QR code', cam: 'webcam', url: 'stream link', files: 'videos' };
  const paired = Studio.others().map((s) => {
    const card = el('div', { className: 'phone' }, el('div', { className: 'name' }, el('span', { className: 'dot online' }), s.name),
      el('div', { className: 'sub', textContent: KIND[s.kind] + ' · live' }));
    card.onclick = () => { show({ kind: 'studio' }); Studio.focus(s.key); };
    return card;
  });
  if (!phones.length && !paired.length) {
    list.replaceChildren(el('div', { className: 'empty', textContent: 'No phones yet. On the phone, open Picaphone and tap "Start network camera". It appears here within a few seconds if both are on the same Wi-Fi.' }));
    return;
  }
  list.replaceChildren(...phones.map((p) => {
    const h = health[p.id];
    const chips = [];
    if (p.online && h) {
      const b = h.battery || {};
      chips.push(el('span', { className: 'chip' + (b.percent < 20 && !b.charging ? ' warn' : '') }, batteryIcon(b.percent), `${b.percent}%${b.charging ? ' ⚡' : ''}`));
      chips.push(el('span', { className: 'chip' + (b.temperature >= 42 ? ' warn' : '') , textContent: `${b.temperature} °C` }));
      if (h.thermal && !['none', 'light'].includes(h.thermal)) chips.push(el('span', { className: 'chip warn', textContent: `Hot: ${h.thermal}` }));
      if (h.wifi && h.wifi.signal <= 1) chips.push(el('span', { className: 'chip warn', textContent: 'Weak Wi-Fi' }));
    }
    if (p.recording) chips.push(el('span', { className: 'chip warn', textContent: `REC ${fmtTime(p.recording.seconds)}` }));
    const card = el('div', { className: 'phone' + (view.id === p.id ? ' on' : '') },
      el('div', { className: 'name' }, el('span', { className: 'dot' + (p.recording ? ' rec' : p.online ? ' online' : '') }), p.name),
      el('div', { className: 'sub', textContent: `${p.host} · ${!p.online ? 'offline' : p.hasPassword ? 'online' : 'needs its password'}` }),
      chips.length ? el('div', { className: 'chips' }, ...chips) : null);
    // A phone with a live picture opens big in the studio; one that is offline or needs its password opens its own page.
    card.onclick = () => (Studio.has('net:' + p.id) ? (show({ kind: 'studio' }), Studio.focus('net:' + p.id)) : show({ kind: 'phone', id: p.id }));
    return card;
  }), ...paired);
}

async function pollHealth() {
  await Promise.all(phones.filter((p) => p.online && p.hasPassword).map(async (p) => {
    try { health[p.id] = JSON.parse((await pc.api(p.id, 'GET', '/api/status')).data).health; } catch { delete health[p.id]; }
  }));
  renderPhones();
}

pc.on('phones', (list) => {
  const before = JSON.stringify(phones.map((p) => [p.id, p.online, p.hasPassword, !!p.recording]));
  phones = list;
  renderPhones();
  Studio.sync(list);
  // Redraw the open phone only when something that changes its page happened.
  if (view.kind === 'phone' && before !== JSON.stringify(phones.map((p) => [p.id, p.online, p.hasPassword, !!p.recording]))) show(view);
});

pc.on('recorded', ({ error, file }) => {
  if (error) toast('Recording failed: ' + error, { error: true });
  else toast('Saved ' + file.split(/[\\/]/).pop(), { action: el('button', { textContent: 'Show', onclick: () => pc.library.reveal(file) }) });
  if (view.kind === 'library') show(view);
});

// ---------- views ----------

function show(v) {
  view = v;
  panel?.destroy(); panel = null;
  $('library').classList.toggle('on', v.kind === 'library');
  for (const k of ['studio', 'stopmotion', 'pictures']) $(k).classList.toggle('on', v.kind === k);
  renderPhones();
  if (v.kind === 'library') return showLibrary();
  if (v.kind === 'pictures') return showPictures();
  if (v.kind === 'stopmotion') return StopMotion.mount($('main'));
  if (v.kind === 'phone') return showPhone(phones.find((p) => p.id === v.id));
  Studio.mount($('main'));
}

function showPhone(p) {
  if (!p) return show({ kind: 'studio' });
  const recBtn = p.recording
    ? el('button', { className: 'rec', textContent: `■ Stop  ${fmtTime(p.recording.seconds)}`, onclick: () => pc.record.stop(p.id) })
    : el('button', { className: 'rec', textContent: '● Record', disabled: !p.online || !p.hasPassword, onclick: () => pc.record.start(p.id) });
  recBtn.id = 'recBtn';
  const top = el('div', { className: 'top' },
    el('div', { className: 'grow' }, el('h1', { textContent: p.name }), el('div', { className: 'sub', textContent: `${p.host}${p.model ? ' · ' + p.model : ''}` })),
    recBtn,
    el('button', { textContent: 'Copy stream link', title: 'An RTSP link for VLC, OBS or other players', onclick: async () => { await pc.copy(await pc.rtsp(p.id)); toast('Stream link copied. It includes the password, so share it carefully.'); } }),
    el('button', { textContent: 'Rename', onclick: async () => { const r = await ask('Rename phone', 'The name used in this app and for its recordings.', [{ value: p.name }]); if (r) pc.phones.rename(p.id, r[0]); } }),
    el('button', { className: 'danger', textContent: 'Forget', onclick: () => { pc.phones.forget(p.id); show({ kind: 'studio' }); } }));

  if (!p.online) {
    return $('main').replaceChildren(top, el('div', { className: 'notice' }, el('h3', { textContent: 'This phone is offline' }),
      el('p', { textContent: 'Open Picaphone on the phone and tap "Start network camera". Make sure the phone and this computer are on the same Wi-Fi.' })));
  }
  if (!p.hasPassword) return $('main').replaceChildren(top, passwordForm(p));

  const box = el('div');
  $('main').replaceChildren(top, box);
  const json = (r) => JSON.parse(r.data);
  panel = PicaphoneControls.mount(box, {
    state: () => pc.api(p.id, 'GET', '/api/state').then(json),
    set: (changes) => pc.api(p.id, 'POST', '/api/set', changes).then(json),
    status: () => pc.api(p.id, 'GET', '/api/status').then(json),
    snapshot: async () => URL.createObjectURL(new Blob([(await pc.api(p.id, 'GET', '/api/snapshot.jpg?w=960')).data], { type: 'image/jpeg' })),
  });
}

function passwordForm(p) {
  const input = el('input', { type: 'password', placeholder: 'Six digits', autofocus: true });
  const form = el('form', {}, input, el('button', { className: 'primary', textContent: 'Connect' }));
  form.onsubmit = async (e) => {
    e.preventDefault();
    try { await pc.phones.password(p.id, input.value.trim()); } catch (err) { toast(err.message.replace(/^.*Error: /, ''), { error: true }); }
  };
  return el('div', { className: 'notice' }, el('h3', { textContent: 'Sign in to this phone' }),
    el('p', { textContent: 'Type the password shown on the phone\'s screen, when you tap its info card. The app remembers it.' }), form);
}

async function showLibrary() {
  const folder = await pc.library.folder();
  const grid = el('div', { className: 'grid', textContent: 'Loading…' });
  $('main').replaceChildren(
    el('div', { className: 'top' },
      el('div', { className: 'grow' }, el('h1', { textContent: 'Recordings' }), el('div', { className: 'sub', textContent: folder })),
      el('button', { textContent: 'Open folder', onclick: () => pc.library.open() }),
      el('button', { textContent: 'Change folder…', onclick: async () => { await pc.library.choose(); showLibrary(); } })),
    grid);
  const files = await pc.library.list();
  if (view.kind !== 'library') return;
  if (!files.length) return grid.replaceChildren(el('div', { className: 'empty', textContent: 'No recordings yet. Pick a phone and press Record.' }));
  grid.replaceChildren(...files.map((f) => {
    const thumb = el('div', { className: 'thumb', title: 'Play' }, f.seconds != null ? el('span', { textContent: fmtTime(f.seconds) }) : null);
    if (f.thumbUrl) thumb.style.backgroundImage = `url("${f.thumbUrl}")`;
    thumb.onclick = () => play(f);
    return el('div', { className: 'video' }, thumb, el('div', { className: 'body' },
      el('div', { className: 'title', textContent: f.name }),
      el('div', { className: 'meta', textContent: `${new Date(f.mtime).toLocaleString()} · ${fmtSize(f.size)}` }),
      el('div', { className: 'actions' },
        el('button', { textContent: 'Play', onclick: () => play(f) }),
        el('button', { textContent: 'Show in folder', onclick: () => pc.library.reveal(f.path) }),
        el('button', { textContent: 'Rename', onclick: async () => {
          const r = await ask('Rename recording', '', [{ value: f.name.replace(/\.[^.]+$/, '') }]);
          if (r) try { await pc.library.rename(f.path, r[0]); showLibrary(); } catch (e) { toast(e.message.replace(/^.*Error: /, ''), { error: true }); }
        } }),
        el('button', { className: 'danger', textContent: 'Delete', title: 'Moves it to the trash', onclick: async () => { await pc.library.trash(f.path); showLibrary(); } }))));
  }));
}

async function showPictures() {
  const grid = el('div', { className: 'grid pics', textContent: 'Loading…' });
  $('main').replaceChildren(
    el('div', { className: 'top' },
      el('div', { className: 'grow' }, el('h1', { textContent: 'Pictures' }), el('div', { className: 'sub', textContent: 'Captured from the studio with each camera\'s Capture button.' })),
      el('button', { textContent: 'Open folder', onclick: () => pc.pictures.folder() })),
    grid);
  const pics = await pc.pictures.list();
  if (view.kind !== 'pictures') return;
  if (!pics.length) return grid.replaceChildren(el('div', { className: 'empty', textContent: 'No pictures yet. In the studio, click a camera and press Capture.' }));
  grid.replaceChildren(...pics.map((f) => {
    const thumb = el('div', { className: 'thumb', title: 'Open' });
    thumb.style.backgroundImage = `url("${f.url}")`;
    thumb.onclick = () => { const d = $('viewPic'); d.querySelector('img').src = f.url; d.showModal(); };
    return el('div', { className: 'video' }, thumb, el('div', { className: 'body' },
      el('div', { className: 'title', textContent: f.name }),
      el('div', { className: 'meta', textContent: new Date(f.mtime).toLocaleString() }),
      el('div', { className: 'actions' },
        el('button', { textContent: 'Show in folder', onclick: () => pc.pictures.reveal(f.path) }),
        el('button', { className: 'danger', textContent: 'Delete', title: 'Moves it to the trash', onclick: async () => { await pc.pictures.trash(f.path); showPictures(); } }))));
  }));
}
$('closePic').onclick = () => $('viewPic').close();

function play(f) {
  const d = $('player');
  const v = d.querySelector('video');
  v.src = f.url;
  d.showModal();
  v.play();
}
$('closePlayer').onclick = () => $('player').close();
$('player').onclose = () => { const v = $('player').querySelector('video'); v.pause(); v.removeAttribute('src'); v.load(); };

// ---------- sidebar buttons ----------

$('library').onclick = () => show({ kind: 'library' });
$('studio').onclick = () => show({ kind: 'studio' });
$('stopmotion').onclick = () => show({ kind: 'stopmotion' });
$('pictures').onclick = () => show({ kind: 'pictures' });
$('addSource').onclick = () => { show({ kind: 'studio' }); Studio.addSource(); };
$('viewer').onclick = () => { show({ kind: 'studio' }); Studio.pair(); };
$('scan').onclick = async () => { $('scan').disabled = true; phones = await pc.phones.scan(); renderPhones(); $('scan').disabled = false; };
$('add').onclick = async () => {
  const r = await ask('Add a phone by address',
    'Use this when the phone doesn\'t appear by itself, for example on a network that blocks discovery. The address and password are on the phone\'s screen.',
    [{ placeholder: 'Address, e.g. 192.168.1.20' }, { placeholder: 'Password', type: 'password' }]);
  if (!r) return;
  try { const id = await pc.phones.add(r[0], r[1]); show({ kind: 'phone', id }); } catch (e) { toast(e.message.replace(/^.*Error: /, ''), { error: true }); }
};

// The record timer ticks every second while anything records.
setInterval(async () => {
  if (!phones.some((p) => p.recording)) return;
  const st = await pc.record.status();
  phones.forEach((p) => { p.recording = st[p.id] || null; });
  renderPhones();
  const p = view.kind === 'phone' && phones.find((x) => x.id === view.id);
  if (p?.recording && $('recBtn')) $('recBtn').textContent = `■ Stop  ${fmtTime(p.recording.seconds)}`;
}, 1000);

pc.phones.list().then((list) => { phones = list; Studio.sync(list); show({ kind: 'studio' }); pollHealth(); setInterval(pollHealth, 5000); });
