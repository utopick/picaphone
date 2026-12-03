// Recording a phone's RTSP stream to MP4 with the bundled ffmpeg, and the recordings library.
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

// ffmpeg-static points inside app.asar once packaged; the binary itself is unpacked next to it.
const ffmpeg = require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');

const active = new Map(); // phone id → { proc, part, file, started }

// Local time, as in "2026-12-03 19.51.20" (no colons: Windows forbids them in file names).
const stamp = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ` +
  [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join('.');
const safe = (s) => s.replace(/[\\/:*?"<>|]/g, '-');

/**
 * Start recording [url] into [folder]. ffmpeg writes a fragmented MP4 first, which stays playable if the app or
 * the computer dies mid-recording; stop() then rewrites it as a normal MP4 that seeks well.
 */
function start(id, name, url, folder, onEnd) {
  if (active.has(id)) return active.get(id);
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${safe(name)} ${stamp()}.mp4`);
  const part = file.replace(/\.mp4$/, '.part.mp4');
  const proc = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', url,
    '-c', 'copy', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-y', part]);
  let errors = '';
  proc.stderr.on('data', (d) => { errors = (errors + d).slice(-2000); });
  let finished;
  const rec = { proc, part, file, started: Date.now(), done: new Promise((r) => { finished = r; }) };
  active.set(id, rec);
  proc.on('exit', async () => {
    active.delete(id);
    const ok = fs.existsSync(part) && fs.statSync(part).size > 0;
    if (ok) await remux(part, file);
    onEnd(ok ? null : (errors.trim() || 'The recording could not start'), ok ? file : null);
    finished();
  });
  return rec;
}

/** Stop a recording; the exit handler finishes the file. */
function stop(id) {
  const rec = active.get(id);
  if (!rec) return;
  rec.proc.stdin.write('q'); // ffmpeg's own "quit cleanly"
  setTimeout(() => rec.proc.kill(), 5000);
}

function remux(part, file) {
  return new Promise((resolve) => {
    execFile(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', part, '-c', 'copy', '-movflags', '+faststart', '-y', file], (err) => {
      if (!err) fs.rmSync(part, { force: true });
      else fs.renameSync(part, file); // keep the fragmented file rather than lose it
      resolve();
    });
  });
}

function status() {
  return Object.fromEntries([...active].map(([id, r]) => [id, {
    file: r.file, seconds: Math.round((Date.now() - r.started) / 1000),
    bytes: fs.existsSync(r.part) ? fs.statSync(r.part).size : 0,
  }]));
}

/** Duration and a thumbnail for a video, cached by path and modification time. */
function probe(file, cacheDir, mtime) {
  const key = Buffer.from(file).toString('base64url').slice(-80) + '-' + Math.round(mtime);
  const thumb = path.join(cacheDir, key + '.jpg');
  const meta = path.join(cacheDir, key + '.json');
  if (fs.existsSync(meta)) return Promise.resolve(JSON.parse(fs.readFileSync(meta, 'utf8')));
  fs.mkdirSync(cacheDir, { recursive: true });
  return new Promise((resolve) => {
    // One ffmpeg run gives both: the duration on stderr and a frame from a second in.
    execFile(ffmpeg, ['-hide_banner', '-ss', '1', '-i', file, '-frames:v', '1', '-vf', 'scale=320:-2', '-y', thumb], (err, out, errText) => {
      const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(errText || '');
      const info = { seconds: m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null, thumb: fs.existsSync(thumb) ? thumb : null };
      fs.writeFileSync(meta, JSON.stringify(info));
      resolve(info);
    });
  });
}

/** The videos in [folder], newest first, with size, date, duration and thumbnail. */
async function list(folder, cacheDir) {
  if (!fs.existsSync(folder)) return [];
  const busy = new Set([...active.values()].map((r) => r.part));
  const files = fs.readdirSync(folder)
    .filter((f) => /\.(mp4|mov|mkv|webm)$/i.test(f))
    .map((f) => path.join(folder, f))
    .filter((f) => !busy.has(f))
    .map((f) => ({ path: f, name: path.basename(f), ...(({ size, mtimeMs }) => ({ size, mtime: mtimeMs }))(fs.statSync(f)) }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const f of files) {
    Object.assign(f, await probe(f.path, cacheDir, f.mtime));
    f.url = pathToFileURL(f.path).href;
    f.thumbUrl = f.thumb && pathToFileURL(f.thumb).href;
  }
  return files;
}

module.exports = { start, stop, status, list, active, remux, safe, stamp, ffmpeg };
