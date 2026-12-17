// Reel Studio: Electron main process.
// Owns the window, local file access (media:// protocol), FFmpeg (probe, waveform, export)
// and Whisper captions. The renderer never touches the disk directly.
const crypto = require('crypto');
const { app, BrowserWindow, ipcMain, dialog, protocol, shell, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');

const isDev = !process.argv.includes('--prod');
const DEV_URL = 'http://127.0.0.1:5199';
const { needWhisper } = require('./engine.cjs');

// draw with the discrete GPU on dual-GPU laptops: exports render about 2x faster there (GTX 1650 vs Intel UHD)
app.commandLine.appendSwitch('force_high_performance_gpu');

protocol.registerSchemesAsPrivileged([
  { scheme: 'media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true, bypassCSP: true } },
]);

// ---------- FFmpeg lookup and the audio mix graph (electron/ffshared.cjs) ----------
const { findTool, FFMPEG, FFPROBE, FF_MAJOR, audioGraph, AUDIO_CODEC } = require('./ffshared.cjs');

// ---------- media:// protocol with byte ranges, so <video> can seek ----------
const MIME = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

function mediaHandler(request) {
  const url = new URL(request.url);
  const filePath = decodeURIComponent(url.pathname.replace(/^\//, ''));
  let stat;
  try { stat = fs.statSync(filePath); } catch { return new Response('Not found', { status: 404 }); }
  const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  const range = request.headers.get('range');
  const toWeb = (stream) => new ReadableStream({
    start(controller) {
      stream.on('data', (c) => controller.enqueue(new Uint8Array(c)));
      stream.on('end', () => controller.close());
      stream.on('error', (e) => controller.error(e));
    },
    cancel() { stream.destroy(); },
  });
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    const start = m && m[1] ? parseInt(m[1], 10) : 0;
    const end = m && m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
    return new Response(toWeb(fs.createReadStream(filePath, { start, end })), {
      status: 206,
      headers: { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Access-Control-Allow-Origin': '*' },
    });
  }
  return new Response(toWeb(fs.createReadStream(filePath)), {
    status: 200, headers: { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': String(stat.size), 'Access-Control-Allow-Origin': '*' },
  });
}

// ---------- window ----------
let win;
let dirty = false;
ipcMain.on('app:dirty', (_e, d) => { dirty = !!d; });
function createWindow() {
  win = new BrowserWindow({
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    width: 1600, height: 960, minWidth: 1100, minHeight: 700,
    backgroundColor: '#0b0b0c', title: 'Reel Studio', autoHideMenuBar: true,
    // our own title bar (like CapCut) with the system minimise / maximise / close buttons on the right
    titleBarStyle: 'hidden', titleBarOverlay: { color: '#0b0b0c', symbolColor: '#c9cbd0', height: 36 },
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  if (isDev) win.loadURL(DEV_URL);
  else win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  win.on('close', (e) => {
    if (!dirty) return;
    const choice = dialog.showMessageBoxSync(win, { type: 'warning', buttons: ['Close without saving', 'Cancel'], defaultId: 1, cancelId: 1, title: 'Reel Studio', message: 'You have unsaved changes.', detail: "Close the window anyway? (Your latest changes are kept in the project's version history.)" });
    if (choice !== 0) { e.preventDefault(); return; }
    // keep the unsaved edits as a version instead of losing them
    try {
      if (lastRecovery !== undefined) {
        const r = safe().recoveryList().find((x) => (x.filePath || null) === (lastRecovery ? path.resolve(lastRecovery) : null));
        if (r && r.filePath && fs.existsSync(r.filePath)) safe().snapshot(r.filePath, 'discarded', r.json);
        if (r && r.filePath) safe().recoveryClear(r.filePath);
        safe().log(`closed without saving: ${lastRecovery || 'untitled project'}`);
      }
    } catch {}
  });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  // the whole window never zooms (Ctrl+scroll / touchpad pinch are for the timeline only)
  win.webContents.on('did-finish-load', () => { win.webContents.setZoomFactor(1); win.webContents.setVisualZoomLevelLimits(1, 1); });
  win.webContents.on('zoom-changed', () => win.webContents.setZoomFactor(1));
}

// ---------- helpers ----------
function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve({ out, err }) : reject(new Error(`${path.basename(cmd)} exited ${code}: ${err.slice(-1500)}`))));
  });
}

async function probe(filePath) {
  const { out } = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath]);
  const j = JSON.parse(out);
  const v = j.streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const a = j.streams.find((s) => s.codec_type === 'audio');
  const ext = path.extname(filePath).toLowerCase();
  const isImage = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'].includes(ext);
  let width = v ? v.width : 0, height = v ? v.height : 0;
  const rot = v && v.side_data_list ? (v.side_data_list.find((s) => s.rotation !== undefined) || {}).rotation : 0;
  if (rot && Math.abs(rot) % 180 === 90) [width, height] = [height, width];
  let fps = 30;
  if (v && v.avg_frame_rate && v.avg_frame_rate !== '0/0') { const [n, d] = v.avg_frame_rate.split('/').map(Number); if (d) fps = n / d; }
  // when it was shot: the camera's recording time, else the file's own times
  const tagTime = [j.format && j.format.tags, v && v.tags, a && a.tags].map((t) => t && (t.creation_time || t['com.apple.quicktime.creationdate'])).find(Boolean);
  let created = tagTime ? Date.parse(tagTime) : NaN;
  if (!(created > Date.UTC(2000, 0, 1))) {
    try { const st = fs.statSync(filePath); created = Math.min(...[st.birthtimeMs, st.mtimeMs].filter((x) => x > 0)); } catch { created = Date.now(); }
  }
  return {
    path: filePath, name: path.basename(filePath), created,
    kind: isImage ? 'image' : v ? 'video' : a ? 'audio' : 'unknown',
    duration: isImage ? 5 : parseFloat(j.format.duration || '0'),
    width, height, fps, hasAudio: !!a,
  };
}

// ---------- IPC ----------
ipcMain.handle('media:pick', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Import media', properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Media', extensions: ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'mp3', 'wav', 'm4a', 'aac', 'ogg', 'png', 'jpg', 'jpeg', 'webp', 'gif'] }],
  });
  return r.canceled ? [] : r.filePaths;
});

ipcMain.handle('media:probe', async (_e, filePath) => probe(filePath));

// ----- preview proxies: big camera files (4K, high bitrate) get a light copy for smooth playback.
// Export always uses the original file. Proxies are cached by path, size and date. They are made one at a time
// (on the graphics card when it can), so a reopened project never has several encoders fighting the preview.
// ----- per-project folders (electron/projectFiles.cjs): the files the app makes for a project live with it
let _pf = null;
const pf = () => (_pf ??= require('./projectFiles.cjs')({ userData: app.getPath('userData') }));
let currentProject = null; // the project open in the editor (its file), told by the window
ipcMain.handle('project:current', (_e, f) => { currentProject = f || null; return true; });
/** A file from the old shared cache in userData, moved into the open project's folder (once). */
const adopt = (legacy, target) => { try { if (!fs.existsSync(target) && fs.existsSync(legacy)) pf().move(legacy, target); } catch {} return fs.existsSync(target); };

const proxyJobs = new Map();
let proxyChain = Promise.resolve();
const fileKey = (filePath, extra = '') => { const st = fs.statSync(filePath); return require('node:crypto').createHash('sha1').update(`${filePath}|${st.size}|${st.mtimeMs}${extra}`).digest('hex').slice(0, 16); };
const proxyOut = (filePath, short) => {
  const name = `${fileKey(filePath, `|${short}`)}.mp4`, out = path.join(pf().sub(currentProject, 'Cache', 'proxies'), name);
  adopt(path.join(app.getPath('userData'), 'proxies', name), out);
  return out;
};
ipcMain.handle('proxy:make', async (_e, filePath, short = 540) => {
  const out = proxyOut(filePath, short);
  if (fs.existsSync(out)) return out;
  if (proxyJobs.has(out)) return proxyJobs.get(out);
  const tmp = `${out}.part.mp4`;
  const sharp = short >= 1080; // the copy "Best quality" plays: looks like the original, at most 24 Mbit/s
  const vf = `scale='if(gt(iw,ih),-2,${short})':'if(gt(iw,ih),${short},-2)':flags=${sharp ? 'bicubic' : 'bilinear'},format=yuv420p`;
  const common = ['-g', '15', '-bf', '0', '-c:a', 'aac', '-b:a', sharp ? '192k' : '128k', '-movflags', '+faststart', tmp];
  const make = () => run(FFMPEG, ['-y', '-v', 'error', '-i', filePath, '-vf', vf, '-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', sharp ? '19' : '25', '-b:v', '0', ...(sharp ? ['-maxrate', '24M', '-bufsize', '48M'] : []), ...common])
    .catch(() => run(FFMPEG, ['-y', '-v', 'error', '-i', filePath, '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', sharp ? '18' : '24', ...common]))
    .then(() => { fs.renameSync(tmp, out); return out; });
  const job = (proxyChain = proxyChain.catch(() => {}).then(make)).finally(() => proxyJobs.delete(out));
  proxyJobs.set(out, job);
  return job;
});

// ----- left/right balance: how loud each side of a clip's sound is (RMS dB), to pick the fix
ipcMain.handle('audio:balance', async (_e, filePath, from = 0, dur = 0) => {
  const t = Math.min(Math.max(dur, 1), 180); // up to 3 minutes is plenty to judge
  const { err } = await run(FFMPEG, ['-hide_banner', '-nostats', '-ss', String(Math.max(0, from)), '-t', String(t), '-i', filePath, '-vn',
    '-af', 'astats=measure_overall=none:measure_perchannel=RMS_level', '-f', 'null', '-']);
  const levels = [...err.matchAll(/RMS level dB:\s*(-?[\d.]+|-inf)/g)].map((m) => (m[1] === '-inf' ? -120 : +m[1]));
  return { channels: levels.length, levels };
});

// ----- playable copy: some files (WhatsApp Web downloads) have a damaged sound packet. FFmpeg (export) skips it,
// but the preview player refuses the whole sound track and plays silence. Make a clean copy for the preview:
// sound re-encoded, picture copied as is. Lives in the project's Cache (rebuildable); export keeps the original.
const repairJobs = new Map();
ipcMain.handle('media:repair', async (_e, filePath, kind) => {
  const video = kind === 'video';
  const out = path.join(pf().sub(currentProject, 'Cache', 'repaired'), `${fileKey(filePath, '|fix1')}.${video ? 'mp4' : 'm4a'}`);
  if (fs.existsSync(out)) return out;
  if (repairJobs.has(out)) return repairJobs.get(out);
  const tmp = `${out}.part.${video ? 'mp4' : 'm4a'}`;
  const args = ['-y', '-v', 'error', '-err_detect', 'ignore_err', '-i', filePath,
    ...(video ? ['-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy'] : ['-vn']),
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', tmp];
  const job = run(FFMPEG, args).then(() => { fs.renameSync(tmp, out); return out; })
    .catch((e) => { try { fs.rmSync(tmp, { force: true }); } catch {} throw e; })
    .finally(() => repairJobs.delete(out));
  repairJobs.set(out, job);
  return job;
});

// ----- cached previews: timeline thumbnails, waveform and proxy of a file, so reopening a project does no
// decoding at all (it used to rebuild all of them from the 4K originals while you tried to play).
const assetCacheFile = (filePath) => {
  const name = `${fileKey(filePath)}.json`, out = path.join(pf().sub(currentProject, 'Cache', 'previews'), name);
  adopt(path.join(app.getPath('userData'), 'assetcache', name), out);
  return out;
};
const readAssetCache = (filePath) => { try { return JSON.parse(fs.readFileSync(assetCacheFile(filePath), 'utf8')); } catch { return {}; } };
const writeAssetCache = (filePath, patch) => { try { const f = assetCacheFile(filePath); fs.writeFileSync(f, JSON.stringify({ ...readAssetCache(filePath), ...patch })); } catch {} };
ipcMain.handle('assets:cached', (_e, filePath, short = 540) => {
  try {
    const c = readAssetCache(filePath);
    const px = proxyOut(filePath, short);
    const fixed = ['m4a', 'mp4'].map((x) => path.join(pf().sub(currentProject, 'Cache', 'repaired'), `${fileKey(filePath, '|fix1')}.${x}`)).find((f) => fs.existsSync(f));
    const sh = proxyOut(filePath, 1080);
    return { proxy: fs.existsSync(px) ? px : null, sharp: fs.existsSync(sh) ? sh : null, repaired: fixed ?? null, film: c.film ?? null, wave: c.wave ?? null };
  } catch { return { proxy: null, film: null, wave: null }; }
});
ipcMain.handle('assets:saveFilm', (_e, filePath, film) => { writeAssetCache(filePath, { film }); return true; });

ipcMain.handle('media:waveform', async (_e, filePath) => {
  try { const c = readAssetCache(filePath); if (c.wave) return c.wave; } catch {}
  const out = path.join(os.tmpdir(), `reelstudio-wave-${Date.now()}-${Math.random().toString(36).slice(2)}.png`);
  try {
    await run(FFMPEG, ['-y', '-v', 'error', '-vn', '-i', filePath, '-filter_complex', 'aformat=channel_layouts=mono,showwavespic=s=2000x80:colors=#7fd1c7', '-frames:v', '1', out]);
    const data = fs.readFileSync(out).toString('base64');
    fs.unlinkSync(out);
    const wave = `data:image/png;base64,${data}`;
    writeAssetCache(filePath, { wave });
    return wave;
  } catch { return null; }
});

// ----- save the preview frame as a picture (cover / thumbnail)
ipcMain.handle('frame:save', async (_e, name, dataUrl) => {
  const r = await dialog.showSaveDialog(win, { title: 'Save frame as image', defaultPath: path.join(app.getPath('pictures'), `${String(name || 'frame').replace(/[\/:*?"<>|]/g, '_')}.png`), filters: [{ name: 'PNG image', extensions: ['png'] }, { name: 'JPEG image', extensions: ['jpg'] }] });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, Buffer.from(String(dataUrl).split(',')[1], 'base64'));
  return r.filePath;
});

// ----- project file safety: crash-proof saves, version history, crash recovery (electron/safety.cjs) -----
let _safe = null;
const safe = () => (_safe ??= require('./safety.cjs')(app.getPath('userData')));
let lastRecovery = undefined; // the project whose unsaved edits were last journaled (path, or null = untitled)
ipcMain.handle('history:list', (_e, f) => safe().history(f));
ipcMain.handle('history:restore', (_e, f, id) => { safe().restore(f, id); return true; });
ipcMain.handle('recovery:write', (_e, f, json) => { lastRecovery = f || null; return safe().recoveryWrite(f, json); });
ipcMain.handle('recovery:clear', (_e, f) => { safe().recoveryClear(f); return true; });
ipcMain.handle('recovery:list', () => safe().recoveryList());
/** Unsaved edits the user chose not to keep: kept as a version anyway (for a saved project), then dropped. */
ipcMain.handle('recovery:discard', (_e, f, json) => {
  if (f && json && fs.existsSync(f)) safe().snapshot(f, 'discarded', json);
  safe().recoveryClear(f);
  safe().log(`unsaved edits discarded: ${f || 'untitled project'}`);
  return true;
});

ipcMain.handle('project:save', async (_e, { json, filePath }) => {
  let target = filePath;
  if (!target) {
    let nm = 'Untitled'; try { nm = (JSON.parse(json).name || nm).replace(/[\\/:*?"<>|]/g, '_'); } catch {}
    const r = await dialog.showSaveDialog(win, { title: 'Save project', defaultPath: path.join(projectsDir(), nm + '.reelproj'), filters: [{ name: 'Reel Studio project', extensions: ['reelproj'] }] });
    if (r.canceled) return null;
    target = r.filePath;
  }
  safe().saveProject(target, json);
  safe().recoveryClear(filePath || null);
  if (!filePath) safe().recoveryClear(target);
  try { remember(target); } catch {}
  return target;
});

// a .reelproj given on the command line (Open Reel Studio.cmd "file.reelproj") opens at start
const projectArg = (argv) => argv.slice(1).find((a) => a.toLowerCase().endsWith('.reelproj') && fs.existsSync(a));
let pendingProject = projectArg(process.argv);
const readProject = (f) => {
  try { remember(f); } catch {}
  const json = fs.readFileSync(f, 'utf8');
  if (!safe().summary(json)) { safe().log(`damaged project file opened: ${f}`); return { filePath: path.resolve(f), json, damaged: true }; }
  // files the app made for this project that are missing at their saved place, but are in its folder: point to them
  try { const p = JSON.parse(json); const n = pf().relink(p, f); if (n) { safe().log(`relinked ${n} file(s): ${f}`); return { filePath: path.resolve(f), json: JSON.stringify(p, null, 1) }; } } catch {}
  safe().snapshot(f, 'opened', json); // the project as it was when opened (skipped if unchanged since the last version)
  return { filePath: path.resolve(f), json };
};
ipcMain.handle('project:initial', () => { const f = pendingProject; pendingProject = null; return f ? readProject(f) : null; });

ipcMain.handle('project:open', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Open project', properties: ['openFile'], filters: [{ name: 'Reel Studio project', extensions: ['reelproj'] }] });
  if (r.canceled) return null;
  return readProject(r.filePaths[0]);
});

// ----- projects home screen: every project the app knows about, with a cover picture -----
const projectsFile = () => path.join(app.getPath('userData'), 'projects.json');
const coversDir = () => { const d = path.join(app.getPath('userData'), 'covers'); fs.mkdirSync(d, { recursive: true }); return d; };
const coverPath = (f) => path.join(coversDir(), crypto.createHash('sha1').update(path.resolve(f).toLowerCase()).digest('hex') + '.jpg');
const projectsDir = () => { const d = process.env.RS_PROJECTS_DIR || path.join(app.getPath('videos'), 'Reel Studio', 'Projects'); fs.mkdirSync(d, { recursive: true }); return d; };
function readList() { try { return JSON.parse(fs.readFileSync(projectsFile(), 'utf8')); } catch { return { known: [], hidden: [], scanned: false }; } }
function writeList(l) { fs.writeFileSync(projectsFile(), JSON.stringify(l, null, 1)); }
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
function remember(f) {
  const l = readList();
  l.known = l.known.filter((x) => !same(x.path, f));
  l.known.unshift({ path: path.resolve(f), opened: Date.now() });
  l.hidden = (l.hidden || []).filter((x) => !same(x, f));
  writeList(l);
}
/** .reelproj files under a folder (a few levels deep), for the first start. */
function findProjects(dir, depth = 4, out = []) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const f = path.join(dir, e.name);
    if (e.isDirectory() && depth > 0) findProjects(f, depth - 1, out);
    else if (e.isFile() && e.name.toLowerCase().endsWith('.reelproj')) out.push(f);
  }
  return out;
}
/** A cover for a project that has none yet: a frame of its first clip on the main track. */
async function firstFrameCover(p, out) {
  const vids = (p.tracks || []).filter((t) => t.kind === 'video');
  const main = vids[vids.length - 1];
  const seg = main && [...main.segments].sort((x, y) => x.start - y.start).find((s) => s.kind === 'video' || s.kind === 'image');
  const m = seg && (p.materials || []).find((x) => x.id === seg.materialId);
  if (!m || !m.path || !fs.existsSync(m.path)) return;
  const at = seg.kind === 'video' ? Math.max(0, (seg.srcStart || 0) + Math.min(1, seg.duration / 2)) : 0;
  try { await run(FFMPEG, ['-y', '-v', 'error', '-ss', String(at), '-i', m.path, '-frames:v', '1', '-vf', 'scale=360:360:force_original_aspect_ratio=decrease', '-q:v', '5', out]); } catch {}
}
ipcMain.handle('projects:list', async () => {
  const l = readList();
  if (!l.scanned) {
    // first start: pick up projects already on disk (the app's projects folder and the folder around the app)
    for (const f of [...findProjects(projectsDir(), 2), ...findProjects(process.env.RS_SCAN_DIR || path.resolve(__dirname, '..', '..'), 4)])
      if (!l.known.some((x) => same(x.path, f))) l.known.push({ path: f, opened: 0 });
    l.scanned = true; writeList(l);
  }
  for (const f of findProjects(projectsDir(), 2)) if (!l.known.some((x) => same(x.path, f)) && !(l.hidden || []).some((h) => same(h, f))) l.known.push({ path: f, opened: 0 });
  const out = [];
  for (const k of l.known) {
    if ((l.hidden || []).some((h) => same(h, k.path))) continue;
    let st; try { st = fs.statSync(k.path); } catch { continue; }
    let name = path.basename(k.path, '.reelproj'), duration = 0, clips = 0, width = 1080, height = 1920;
    try {
      const p = JSON.parse(fs.readFileSync(k.path, 'utf8'));
      name = p.name || name; width = p.width; height = p.height;
      for (const t of p.tracks || []) for (const s of t.segments || []) { clips++; duration = Math.max(duration, s.start + s.duration); }
      if (!fs.existsSync(coverPath(k.path))) await firstFrameCover(p, coverPath(k.path));
    } catch { continue; }
    const cp = coverPath(k.path);
    out.push({ path: k.path, name, duration, clips, width, height, size: st.size, modified: st.mtimeMs, created: st.birthtimeMs || st.ctimeMs, opened: k.opened,
      cover: fs.existsSync(cp) ? 'data:image/jpeg;base64,' + fs.readFileSync(cp).toString('base64') : null });
  }
  writeList(l);
  return out;
});
ipcMain.handle('projects:touch', (_e, { filePath, cover }) => {
  remember(filePath);
  if (cover && cover.startsWith('data:image/jpeg;base64,')) fs.writeFileSync(coverPath(filePath), Buffer.from(cover.split(',')[1], 'base64'));
  return true;
});
ipcMain.handle('projects:read', (_e, f) => { remember(f); return readProject(f); });
/** A name Windows can use for a folder: it drops dots and spaces at the end, and a few words are reserved. */
const safeName = (n) => { const c = String(n).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().replace(/[. ]+$/, ''); return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(c) ? `${c}_` : c; };
ipcMain.handle('projects:create', (_e, base) => {
  const dir = projectsDir();
  const clean = safeName(base || 'Untitled') || 'Untitled';
  const f = pf().newProjectPath(dir, clean); // its own folder: Projects/<name>/<name>.reelproj
  return { filePath: f, name: path.basename(f, '.reelproj') };
});
/** Rename: the project's name and its file (same folder). Returns the new path. */
ipcMain.handle('projects:rename', async (_e, { filePath, name }) => {
  const clean = safeName(name);
  if (!clean) throw new Error('Name is empty');
  const p = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  p.name = String(name).trim();
  safe().snapshot(filePath, 'before-rename');
  const oldData = pf().dataDir(filePath);
  let { dir, target } = pf().renamePlan(filePath, clean);
  if (dir && !same(dir, path.dirname(filePath))) {
    // the project's own folder is renamed (a preview copy being read can hold it for a moment: retry)
    let ok = false;
    for (let i = 0; i < 6 && !ok; i++) { try { fs.renameSync(path.dirname(filePath), dir); ok = true; } catch { await new Promise((r) => setTimeout(r, 400)); } }
    if (!ok) throw new Error('Could not rename the project folder: close any window using its files and try again');
    const moved = path.join(dir, path.basename(filePath));
    if (!same(moved, target)) {
      fs.renameSync(moved, target);
      if (fs.existsSync(`${moved}.bak`)) try { fs.renameSync(`${moved}.bak`, `${target}.bak`); } catch {}
    }
  } else if (!same(target, filePath)) {
    fs.renameSync(filePath, target);
    if (fs.existsSync(`${filePath}.bak`)) try { fs.renameSync(`${filePath}.bak`, `${target}.bak`); } catch {}
    const nd = pf().dataDir(target);
    if (fs.existsSync(oldData) && !fs.existsSync(nd)) try { fs.renameSync(oldData, nd); } catch {}
  }
  const newData = pf().dataDir(target);
  const relocated = fs.existsSync(newData) && !same(oldData, newData) ? pf().relocate(p, oldData, newData) : 0;
  safe().atomicWrite(target, JSON.stringify(p, null, 1));
  if (!same(target, filePath)) {
    safe().moveHistory(filePath, target);
    safe().log(`renamed: ${filePath} -> ${target}`);
    const oc = coverPath(filePath); if (fs.existsSync(oc)) fs.renameSync(oc, coverPath(target));
    const l = readList(); for (const k of l.known) if (same(k.path, filePath)) k.path = target; writeList(l);
    if (currentProject && same(currentProject, filePath)) currentProject = target;
    // other projects that use files from this one's folder (e.g. a copy of it) follow the move
    if (!same(oldData, newData)) for (const k of l.known) {
      if (same(k.path, target)) continue;
      try {
        const q = JSON.parse(fs.readFileSync(k.path, 'utf8'));
        if (pf().relocate(q, oldData, newData)) { safe().snapshot(k.path, 'before-relink'); safe().atomicWrite(k.path, JSON.stringify(q, null, 1)); safe().log(`relinked: ${k.path}`); }
      } catch {}
    }
  }
  return { target, relocated, from: oldData, to: newData };
});
ipcMain.handle('projects:duplicate', (_e, f) => {
  const p = JSON.parse(fs.readFileSync(f, 'utf8'));
  const base = path.basename(f, '.reelproj') + ' copy';
  let target;
  if (pf().ownFolder(f)) target = pf().newProjectPath(path.dirname(path.dirname(f)), base);
  else { let n = 1; do { target = path.join(path.dirname(f), `${base}${n > 1 ? ' ' + n : ''}.reelproj`); n++; } while (fs.existsSync(target)); }
  p.name = path.basename(target, '.reelproj');
  // the app-made files the project uses (stabilized clips, cleaned voice) are copied; the cache is rebuilt
  const oldMedia = path.join(pf().dataDir(f), 'Media');
  if (fs.existsSync(oldMedia)) {
    const newMedia = path.join(pf().dataDir(target), 'Media');
    fs.cpSync(oldMedia, newMedia, { recursive: true });
    pf().relocate(p, oldMedia, newMedia);
  }
  safe().atomicWrite(target, JSON.stringify(p, null, 1));
  const oc = coverPath(f); if (fs.existsSync(oc)) fs.copyFileSync(oc, coverPath(target));
  const l = readList(); l.known.unshift({ path: target, opened: Date.now() }); writeList(l);
  return target;
});
ipcMain.handle('projects:hide', (_e, f) => { const l = readList(); l.hidden = [...(l.hidden || []), path.resolve(f)]; writeList(l); return true; });
ipcMain.handle('projects:trash', async (e, f) => {
  // keep the project in its version history too, so it can come back even after the Recycle Bin is emptied
  safe().snapshot(f, 'deleted');
  safe().log(`moved to Recycle Bin: ${f} (asked by ${e.senderFrame?.url?.slice(0, 60) || 'window'})`);
  // the project and the files the app made for it (its folder): that space comes back
  for (const x of pf().trashList(f)) { safe().log(`moved to Recycle Bin: ${x}`); await shell.trashItem(x); }
  const l = readList(); l.known = l.known.filter((x) => !same(x.path, f)); writeList(l);
  return true;
});
ipcMain.handle('projects:reveal', (_e, f) => { shell.showItemInFolder(f); return true; });
ipcMain.handle('projects:dir', () => projectsDir());

// ----- stabilise a clip: FFmpeg vid.stab, two passes (track the shake, then smooth it), on the used part only -----
const STAB = {
  low: { shakiness: 4, smoothing: 10 },
  medium: { shakiness: 6, smoothing: 20 },
  high: { shakiness: 9, smoothing: 40 },
};
let stabProc = null, stabCancelled = false;
function runStep(args, cwd, dur, onPct) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-nostats', '-progress', 'pipe:1', ...args], { windowsHide: true, cwd });
    stabProc = p;
    let err = '', buf = '';
    p.stdout.on('data', (d) => {
      buf += d; const lines = buf.split('\n'); buf = lines.pop();
      for (const l of lines) { const m = /^out_time_(?:us|ms)=(\d+)/.exec(l); if (m && dur > 0) onPct(Math.min(1, Number(m[1]) / 1e6 / dur)); }
    });
    p.stderr.on('data', (d) => { err += d; if (err.length > 8000) err = err.slice(-4000); });
    p.on('error', reject);
    p.on('close', (code) => { stabProc = null; if (stabCancelled) reject(new Error('cancelled')); else if (code === 0) resolve(); else reject(new Error(`FFmpeg stopped (${code}): ${err.slice(-600)}`)); });
  });
}
ipcMain.handle('stabilize:run', async (e, { filePath, start, end, level }) => {
  const cfg = STAB[level] || STAB.medium;
  const dir = pf().sub(currentProject, 'Media', 'stabilized');
  const st = fs.statSync(filePath);
  const key = crypto.createHash('sha1').update(`${filePath}|${st.size}|${st.mtimeMs}|${start.toFixed(3)}|${end.toFixed(3)}|${level}|v1`).digest('hex').slice(0, 16);
  const out = path.join(dir, `${key}.mp4`);
  if (fs.existsSync(out)) return out; // done before: reuse
  const old = path.join(app.getPath('userData'), 'stabilized', `${key}.mp4`);
  if (fs.existsSync(old)) return old; // made before projects had folders (other projects may use it)
  const dur = Math.max(0.1, end - start);
  const trf = `${key}.trf`;          // relative: avoids escaping a Windows path inside the filter
  const tmp = path.join(dir, `${key}.part.mp4`);
  const send = (phase, pct) => { try { e.sender.send('stabilize:progress', { phase, pct }); } catch {} };
  stabCancelled = false;
  const input = ['-ss', start.toFixed(3), '-t', dur.toFixed(3), '-i', filePath];
  try {
    await runStep(['-y', ...input, '-vf', `vidstabdetect=shakiness=${cfg.shakiness}:accuracy=15:result=${trf}`, '-an', '-f', 'null', '-'], dir, dur, (x) => send('analyse', x));
    await runStep(['-y', ...input, '-vf', `vidstabtransform=input=${trf}:smoothing=${cfg.smoothing}:optzoom=1:zoomspeed=0.25:interpol=bicubic,unsharp=5:5:0.6:3:3:0.3,format=yuv420p`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', tmp], dir, dur, (x) => send('render', x));
    fs.renameSync(tmp, out);
    return out;
  } finally {
    try { fs.unlinkSync(path.join(dir, trf)); } catch {}
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
});
ipcMain.handle('stabilize:cancel', () => { stabCancelled = true; try { stabProc && stabProc.kill(); } catch {} return true; });

// ----- Cleanvoice AI: cleans a voice recording in the cloud. The API key stays in userData/cleanvoice.json -----
// Only cleaning that keeps the timing is used (noise, room echo, mouth clicks, breaths, loudness): with muted:true
// removed sounds become silence instead of being cut out, so the voice stays in sync with the video.
const CV_API = 'https://api.cleanvoice.ai/v2';
const cvFile = () => path.join(app.getPath('userData'), 'cleanvoice.json');
const cvKey = () => { try { return String(JSON.parse(fs.readFileSync(cvFile(), 'utf8')).apiKey || ''); } catch { return ''; } };
let cvCancelled = false;
async function cvFetch(p, init = {}) {
  const r = await fetch(p.startsWith('http') ? p : CV_API + p, { ...init, headers: { 'X-API-Key': cvKey(), ...(init.headers || {}) } });
  if (!r.ok) {
    const t = (await r.text().catch(() => '')).slice(0, 300);
    if (r.status === 401 || r.status === 403) throw new Error('Cleanvoice did not accept the API key (check it in the Audio tab)');
    if (r.status === 402) throw new Error('Not enough Cleanvoice credits on your account');
    throw new Error(`Cleanvoice ${r.status}: ${t}`);
  }
  return r;
}
// ----- videos from a link (YouTube, Instagram...) into the B-roll folder beside the raw footage: electron/linkdl.cjs -----
const LINK = require('./linkdl.cjs');
let _link = null;
const link = () => (_link ??= LINK({ userData: app.getPath('userData'), ffmpeg: FFMPEG }));
app.on('before-quit', () => { if (_link) _link.cancel(); });
const brollFor = (videos) => LINK.brollDir(videos || [], currentProject, path.join(app.getPath('videos'), 'Reel Studio'));
ipcMain.handle('link:folder', (_e, videos) => brollFor(videos));
ipcMain.handle('link:openFolder', (_e, videos) => { const d = brollFor(videos); fs.mkdirSync(d, { recursive: true }); return shell.openPath(d); });
ipcMain.handle('link:cancel', () => { link().cancel(); return true; });
ipcMain.handle('link:download', async (e, { url, videos }) => {
  const files = await link().download(url, brollFor(videos), (p) => { if (!e.sender.isDestroyed()) e.sender.send('link:progress', p); });
  return files;
});
// ----- sound effects from Openverse (shared with Claude's command line tool: electron/sfx.cjs) -----
const SFX = require('./sfx.cjs');
const sfxEnv = () => ({ cacheDir: path.join(app.getPath('userData'), 'sfx'), ffprobe: FFPROBE });
ipcMain.handle('sfx:search', async (_e, q, kind) => SFX.rank(await SFX.search(q, sfxEnv().cacheDir), kind || 'whoosh').slice(0, 20));
ipcMain.handle('sfx:fetch', async (_e, item) => SFX.download(item, sfxEnv().cacheDir));
ipcMain.handle('sfx:cues', (_e, json, o) => SFX.cues(JSON.parse(json), o));
ipcMain.handle('sfx:auto', async (_e, json, o) => { const p = JSON.parse(json); const r = await SFX.auto(p, o, sfxEnv()); return { json: JSON.stringify(p), ...r }; });
ipcMain.handle('sfx:cli', () => path.join(__dirname, 'sfx.cjs'));
ipcMain.handle('cleanvoice:key', () => { const k = cvKey(); return k ? `••••${k.slice(-4)}` : null; });
ipcMain.handle('cleanvoice:setKey', (_e, k) => { fs.writeFileSync(cvFile(), JSON.stringify({ apiKey: String(k || '').trim() })); return true; });
ipcMain.handle('cleanvoice:cancel', () => { cvCancelled = true; return true; });
ipcMain.handle('cleanvoice:run', async (e, { filePath, start, end, opts }) => {
  if (!cvKey()) throw new Error('Add your Cleanvoice API key first (Audio tab)');
  const config = {
    remove_noise: opts.remove_noise !== false, studio_sound: !!opts.studio_sound, normalize: !!opts.normalize,
    mouth_sounds: !!opts.mouth_sounds, breath: opts.breath ? 'natural' : false,
    muted: true, export_format: 'wav',
  };
  const dir = pf().sub(currentProject, 'Media', 'cleanvoice');
  const st = fs.statSync(filePath);
  const key = crypto.createHash('sha1').update(`${filePath}|${st.size}|${st.mtimeMs}|${start.toFixed(3)}|${end.toFixed(3)}|${JSON.stringify(config)}|v1`).digest('hex').slice(0, 16);
  const out = path.join(dir, `${key}.wav`);
  if (fs.existsSync(out)) return { path: out, cached: true };
  const oldOut = path.join(app.getPath('userData'), 'cleanvoice', `${key}.wav`);
  if (fs.existsSync(oldOut)) return { path: oldOut, cached: true };
  const send = (phase, info) => { try { e.sender.send('cleanvoice:progress', { phase, info }); } catch {} };
  const stop = () => { if (cvCancelled) throw new Error('cancelled'); };
  cvCancelled = false;
  const dur = Math.max(0.1, end - start);
  const up = path.join(dir, `${key}.upload.mp3`);
  const tmp = path.join(dir, `${key}.part.wav`);
  try {
    // 1) the used part of the sound, as a high-quality MP3 (small to upload)
    send('prepare');
    await run(FFMPEG, ['-y', '-ss', start.toFixed(3), '-t', dur.toFixed(3), '-i', filePath, '-vn', '-c:a', 'libmp3lame', '-b:a', '320k', up]);
    stop();
    // 2) upload: ask for a signed URL, PUT the file there
    send('upload');
    const { signedUrl } = await (await cvFetch(`/upload?filename=${encodeURIComponent(`${key}.mp3`)}`, { method: 'POST' })).json();
    const put = await fetch(signedUrl, { method: 'PUT', body: fs.readFileSync(up), headers: { 'Content-Type': 'audio/mpeg' } });
    if (!put.ok) throw new Error(`Upload to Cleanvoice failed (${put.status})`);
    stop();
    // 3) start the clean-up
    const { id } = await (await cvFetch('/edits', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: { files: [signedUrl.split('?')[0]], config } }) })).json();
    // 4) wait for it (first look after 15 s, then every 8 s; Cleanvoice asks for no more than one look per 5 s)
    const t0 = Date.now();
    let res = null;
    for (let wait = 15000; ; wait = 8000) {
      for (let w = 0; w < wait; w += 500) { stop(); await new Promise((r) => setTimeout(r, 500)); }
      const j = await (await cvFetch(`/edits/${id}`)).json();
      send('process', `${String(j.status || '').toLowerCase()} · ${Math.round((Date.now() - t0) / 1000)} s`);
      if (j.status === 'SUCCESS') { res = j; break; }
      if (j.status === 'FAILURE') throw new Error('Cleanvoice could not process this audio');
      if (Date.now() - t0 > 40 * 60000) throw new Error('Cleanvoice took too long (over 40 minutes)');
    }
    const url = res.result && res.result.download_url;
    if (!url) throw new Error('Cleanvoice finished but gave no download link');
    // 5) download the cleaned sound
    send('download');
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Download failed (${r.status})`);
    fs.writeFileSync(tmp, Buffer.from(await r.arrayBuffer()));
    stop();
    fs.renameSync(tmp, out);
    let length = null;
    try { const { out: o } = await run(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out]); length = parseFloat(o); } catch {}
    return { path: out, cached: false, length, sent: dur };
  } finally {
    try { fs.unlinkSync(up); } catch {}
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
});

// ----- export: renderer sends raw RGBA frames, FFmpeg encodes them and mixes the audio -----

ipcMain.handle('export:pickPath', async (_e, name) => {
  const r = await dialog.showSaveDialog(win, { title: 'Export video', defaultPath: name || 'export.mp4', filters: [{ name: 'MP4 video', extensions: ['mp4'] }] });
  return r.canceled ? null : r.filePath;
});
ipcMain.handle('export:defaultDir', () => { const d = path.join(app.getPath('videos'), 'Reel Studio'); fs.mkdirSync(d, { recursive: true }); return d; });
ipcMain.handle('export:pickDir', async (_e, current) => {
  const r = await dialog.showOpenDialog(win, { title: 'Export to', defaultPath: current || undefined, properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
// dir + title + ext, with " (2)", " (3)"… added if the file is already there
ipcMain.handle('export:uniquePath', (_e, dir, title, ext) => {
  const base = String(title || 'export').replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').trim() || 'export';
  fs.mkdirSync(dir, { recursive: true });
  let f = path.join(dir, `${base}.${ext}`);
  for (let i = 2; fs.existsSync(f); i++) f = path.join(dir, `${base} (${i}).${ext}`);
  return f;
});

// compound clips are rendered into Videos/Reel Studio/Compound
ipcMain.handle('render:path', async (_e, name) => {
  const dir = path.join(app.getPath('videos'), 'Reel Studio', 'Compound');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${String(name || 'compound').replace(/[^\w.-]+/g, '_')}-${Date.now()}.mp4`);
});


// loudness of the timeline's sound, through exactly the mix an export uses (nothing is written)
ipcMain.handle('audio:loudness', async (_e, { audio, duration }) => {
  const none = { i: -70, peak: -100, lra: 0, low: null, high: null };
  const g = audio && audio.length ? audioGraph(audio, 0) : null;
  if (!g) return none;
  fs.appendFileSync(g.script, ';\n[aout]ebur128=peak=true:framelog=info[lout]');
  let err;
  try { ({ err } = await run(FFMPEG, ['-hide_banner', '-nostats', ...g.inputs, ...g.args, '-map', '[lout]', '-t', Number(duration).toFixed(3), '-f', 'null', '-'])); }
  finally { try { fs.unlinkSync(g.script); } catch {} }
  const num = (re) => { const m = [...err.slice(err.lastIndexOf('Summary:')).matchAll(re)].pop(); return m && m[1] !== '-inf' ? +m[1] : null; };
  const i = num(/I:\s+(-?[\d.]+|-inf) LUFS/g) ?? -70;
  // 3-second windows; silence and gaps don't count as a quiet part
  let low = null, high = null;
  for (const m of err.matchAll(/t:\s*([\d.]+)\s+TARGET:.*?S:\s*(-?[\d.]+)/g)) {
    const t = +m[1], v = +m[2];
    if (t < 3 || t > duration || v < i - 20) continue;
    if (!low || v < low.v) low = { t: t - 1.5, v };
    if (!high || v > high.v) high = { t: t - 1.5, v };
  }
  return { i, peak: num(/Peak:\s+(-?[\d.]+|-inf) dBFS/g) ?? -100, lra: num(/LRA:\s+([\d.]+) LU/g) ?? 0, low, high };
});

// audio only: the timeline's sound mixed to one MP3 / WAV / AAC file (no picture is rendered)
ipcMain.handle('export:audio', async (_e, { outPath, duration, audio, format }) => {
  const g = audioGraph(audio, 0);
  const args = ['-y', '-v', 'error'];
  if (g) args.push(...g.inputs, ...g.args, '-map', '[aout]');
  else args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
  args.push('-ar', '48000', ...(AUDIO_CODEC[format] || AUDIO_CODEC.mp3), '-t', duration.toFixed(4), outPath);
  const r = await new Promise((resolve) => {
    const proc = spawn(FFMPEG, args, { windowsHide: true });
    let err = '';
    proc.stderr.on('data', (d) => (err += d));
    proc.on('close', (code) => resolve({ code, err }));
    proc.on('error', (x) => resolve({ code: -1, err: String(x) }));
  });
  if (g) try { fs.unlinkSync(g.script); } catch {}
  if (r.code !== 0) throw new Error(`FFmpeg could not write the audio: ${r.err.slice(-1200)}`);
  return outPath;
});

ipcMain.handle('shell:reveal', (_e, p) => shell.showItemInFolder(p));

// ----- export engine: runs in the editor window's preload (electron/exportEngine.cjs), next to the renderer -----

// ----- auto captions with the local Whisper setup (electron/engine.cjs) -----
// ----- rough cut: loudness and words of a clip, for cutting pauses, retakes and filler sounds (electron/roughcut.cjs) -----
let _rc = null;
const rc = () => (_rc ??= require('./roughcut.cjs')({ FFMPEG, userData: app.getPath('userData'), cacheDir: () => pf().sub(currentProject, 'Cache', 'roughcut'), adopt }));
ipcMain.handle('roughcut:analyze', (e, { file, from, to, id, lang }) =>
  rc().analyze(file, from, to, (pct, stage) => { try { e.sender.send('roughcut:progress', { id, pct, stage }); } catch {} }, lang));
ipcMain.handle('roughcut:cancel', () => { rc().cancel(); return true; });

ipcMain.handle('captions:transcribe', async (_e, { filePath, language }) => {
  needWhisper();
  const script = path.join(__dirname, 'transcribe.mjs');
  const out = path.join(os.tmpdir(), `reelstudio-words-${Date.now()}.json`);
  const env = { ...process.env, PATH: `${path.dirname(FFMPEG)}${path.delimiter}${process.env.PATH}` };
  await new Promise((resolve, reject) => {
    const p = spawn(process.platform === 'win32' ? 'node.exe' : 'node', [script, filePath, out, language || 'auto'], { windowsHide: true, env, cwd: __dirname });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (c) => (c === 0 ? resolve() : reject(new Error(err.slice(-1500) || `transcribe exited ${c}`))));
  });
  const json = JSON.parse(fs.readFileSync(out, 'utf8'));
  fs.unlinkSync(out);
  return json.words || [];
});

// ----- Voice enhance with Adobe Podcast (their free website, opened inside Reel Studio) -----
// The user signs in to Adobe in this window themselves. When the page asks for a file, Reel Studio fills in
// the clip's audio; when the user downloads the result, it is saved in userData/enhance and sent to the editor.
const enhanceDir = () => pf().sub(currentProject, 'Media', 'enhanced');
const enhancePrepDir = () => pf().sub(currentProject, 'Cache', 'enhance');
let enhanceWin = null, enhanceFile = null, enhanceKey = null;

// audio files go up as they are; for videos the sound is copied out to a WAV first
ipcMain.handle('enhance:prepare', async (_e, srcPath) => {
  const ext = path.extname(srcPath).toLowerCase();
  if (['.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg'].includes(ext)) return srcPath;
  const key = crypto.createHash('sha1').update(`${srcPath}|${fs.statSync(srcPath).mtimeMs}`).digest('hex').slice(0, 10);
  const out = path.join(enhancePrepDir(), `${path.basename(srcPath, ext)}-${key}.wav`);
  if (fs.existsSync(out)) return out;
  await new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG, ['-y', '-v', 'error', '-i', srcPath, '-vn', '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', out], { windowsHide: true });
    let err = ''; proc.stderr.on('data', (d) => (err += d));
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Could not copy the sound out: ${err.slice(-800)}`))));
  });
  return out;
});

function setupEnhanceSession(ses) {
  if (ses.__rsReady) return;
  ses.__rsReady = true;
  // a normal Chrome user agent, so Adobe's sign-in treats this window like a browser
  ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|reel-studio|ReelStudio)\/\S+/gi, ''));
  ses.on('will-download', (_e, item) => {
    const name = item.getFilename() || 'enhanced.wav';
    const ext = path.extname(name) || '.wav';
    const base = enhanceFile ? path.basename(enhanceFile, path.extname(enhanceFile)) : path.basename(name, ext);
    let out = path.join(enhanceDir(), `${base} (enhanced)${ext}`);
    for (let i = 2; fs.existsSync(out); i++) out = path.join(enhanceDir(), `${base} (enhanced ${i})${ext}`);
    item.setSavePath(out);
    if (win) win.webContents.send('enhance:status', { state: 'downloading' });
    item.once('done', (_ev, state) => {
      if (!win) return;
      if (state === 'completed') win.webContents.send('enhance:done', { path: out, key: enhanceKey });
      else win.webContents.send('enhance:status', { state: 'failed', message: `Download ${state}` });
    });
  });
}

function watchFileChooser(wc) {
  const dbg = wc.debugger;
  const arm = async () => {
    try {
      if (!dbg.isAttached()) dbg.attach('1.3');
      await dbg.sendCommand('Page.enable');
      await dbg.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true });
    } catch (x) { console.warn('file chooser hook failed', x); }
  };
  dbg.on('message', async (_e, method, params) => {
    if (method !== 'Page.fileChooserOpened') return;
    try {
      if (enhanceFile && params.backendNodeId) {
        await dbg.sendCommand('DOM.setFileInputFiles', { files: [enhanceFile], backendNodeId: params.backendNodeId });
        if (win) win.webContents.send('enhance:status', { state: 'uploaded' });
      } else {
        // not a normal file box: let the page show the usual Windows file dialog next time
        await dbg.sendCommand('Page.setInterceptFileChooserDialog', { enabled: false });
      }
    } catch (x) { console.warn('could not fill the file box', x); }
  });
  wc.on('did-finish-load', arm);
  void arm();
}

ipcMain.handle('enhance:open', (_e, { file, key }) => {
  enhanceFile = file; enhanceKey = key;
  if (enhanceWin && !enhanceWin.isDestroyed()) { enhanceWin.show(); enhanceWin.focus(); return true; }
  const ses = require('electron').session.fromPartition('persist:adobe-podcast');
  setupEnhanceSession(ses);
  enhanceWin = new BrowserWindow({
    parent: win, width: 1180, height: 820, title: 'Enhance voice · Adobe Podcast', backgroundColor: '#ffffff', autoHideMenuBar: true,
    webPreferences: { session: ses, contextIsolation: true, sandbox: true },
  });
  enhanceWin.setMenu(null);
  // sign-in pop-ups stay inside Reel Studio, in the same signed-in session
  enhanceWin.webContents.setWindowOpenHandler(({ url }) => (/^https:\/\//.test(url)
    ? { action: 'allow', overrideBrowserWindowOptions: { parent: enhanceWin, width: 560, height: 720, autoHideMenuBar: true, webPreferences: { session: ses, sandbox: true } } }
    : { action: 'deny' }));
  watchFileChooser(enhanceWin.webContents);
  enhanceWin.on('closed', () => { enhanceWin = null; if (win) win.webContents.send('enhance:status', { state: 'closed' }); });
  enhanceWin.loadURL('https://podcast.adobe.com/enhance');
  return true;
});
ipcMain.handle('enhance:close', () => { if (enhanceWin && !enhanceWin.isDestroyed()) enhanceWin.close(); return true; });

// Google refuses to sign in inside apps ("This browser or app may not be secure"). When its page shows up,
// offer the two ways that work: an Adobe email sign-in here, or Adobe in the user's own browser.
let googleWarned = false;
app.on('web-contents-created', (_e, wc) => {
  wc.on('did-start-navigation', (_ev, url, _inPlace, isMain) => {
    if (!isMain || !/^https:\/\/accounts\.google\.com\//.test(url) || wc.session !== require('electron').session.fromPartition('persist:adobe-podcast')) return;
    if (googleWarned) return;
    googleWarned = true;
    const owner = BrowserWindow.fromWebContents(wc) || enhanceWin;
    dialog.showMessageBox(owner, {
      type: 'info', title: 'Google sign-in',
      message: 'Google does not allow signing in inside apps.',
      detail: 'Choose one:\n\n• Sign in with email: go back and use your Adobe account email (and password or emailed code) instead of "Continue with Google".\n\n• Use my browser: Adobe Podcast opens in your web browser, where Google sign-in works. Reel Studio picks up the enhanced file from your Downloads folder by itself.',
      buttons: ['Sign in with email', 'Use my browser'], defaultId: 0, cancelId: 0, noLink: true,
    }).then(({ response }) => {
      googleWarned = false;
      if (response === 1) { openEnhanceInBrowser(); if (enhanceWin && !enhanceWin.isDestroyed()) enhanceWin.close(); }
      else { if (owner && owner !== enhanceWin && !owner.isDestroyed()) owner.close(); else if (wc.canGoBack()) wc.goBack(); }
    });
  });
});

// Browser fallback: open Adobe Podcast in the default browser, show the file to upload,
// and watch Downloads for the enhanced file
let dlWatch = null;
function openEnhanceInBrowser() {
  shell.openExternal('https://podcast.adobe.com/enhance');
  if (enhanceFile) shell.showItemInFolder(enhanceFile);
  if (dlWatch) dlWatch.stop();
  const dir = app.getPath('downloads');
  const since = Date.now() - 2000;
  const seen = new Map();
  const audio = /\.(wav|mp3|m4a|aac|flac)$/i;
  const timer = setInterval(() => {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => audio.test(f)); } catch { return; }
    for (const f of files) {
      const full = path.join(dir, f);
      let st; try { st = fs.statSync(full); } catch { continue; }
      if (st.mtimeMs < since || st.birthtimeMs < since) continue;
      if (enhanceFile && path.resolve(full) === path.resolve(enhanceFile)) continue;
      // finished once its size stops changing
      const prev = seen.get(full);
      seen.set(full, st.size);
      if (prev === undefined || prev !== st.size || st.size === 0) continue;
      const key = enhanceKey;
      stop();
      const out = path.join(enhanceDir(), f);
      try { fs.copyFileSync(full, out); } catch { }
      if (win) win.webContents.send('enhance:done', { path: fs.existsSync(out) ? out : full, key });
      return;
    }
  }, 1500);
  const limit = setTimeout(() => stop(), 60 * 60 * 1000);
  const stop = () => { clearInterval(timer); clearTimeout(limit); dlWatch = null; };
  dlWatch = { stop };
  if (win) win.webContents.send('enhance:status', { state: 'browser' });
}
ipcMain.handle('enhance:openBrowser', (_e, o) => { if (o) { enhanceFile = o.file; enhanceKey = o.key; } openEnhanceInBrowser(); return true; });
ipcMain.handle('enhance:stopWatching', () => { if (dlWatch) dlWatch.stop(); return true; });


// ----- Claude Code inside the app -----
// Uses the Claude Code CLI: on PATH, or the copy that ships with the Claude desktop app.
function findClaude() {
  try {
    const r = spawnSync('where', ['claude'], { windowsHide: true });
    const hit = String(r.stdout || '').split(/\r?\n/).map((x) => x.trim()).find((x) => /\.(exe|cmd)$/i.test(x));
    if (hit) return hit;
  } catch {}
  const found = [];
  const base = path.join(process.env.LOCALAPPDATA || '', 'Claude-Data');
  try {
    for (const a of fs.readdirSync(base)) {
      const cc = path.join(base, a, 'claude-code');
      if (!fs.existsSync(cc)) continue;
      for (const ver of fs.readdirSync(cc)) {
        const vd = path.join(cc, ver);
        if (!fs.statSync(vd).isDirectory()) continue;
        for (const h of fs.readdirSync(vd)) {
          const exe = path.join(vd, h, 'claude.exe');
          if (fs.existsSync(exe)) found.push({ exe, t: fs.statSync(exe).mtimeMs });
        }
      }
    }
  } catch {}
  const local = path.join(os.homedir(), '.local', 'bin', 'claude.exe');
  if (fs.existsSync(local)) found.push({ exe: local, t: fs.statSync(local).mtimeMs });
  found.sort((a, b) => b.t - a.t);
  return found[0] ? found[0].exe : null;
}

let claudeProc = null;
const claudeDir = () => { const d = path.join(app.getPath('userData'), 'claude'); fs.mkdirSync(d, { recursive: true }); return d; };
ipcMain.handle('claude:info', () => ({ exe: findClaude(), liveFile: path.join(claudeDir(), 'live.reelproj'), toolsDir: __dirname, ffmpeg: FFMPEG, sfxCli: path.join(__dirname, 'sfx.cjs') }));
ipcMain.handle('claude:writeLive', (_e, json) => { const f = path.join(claudeDir(), 'live.reelproj'); fs.writeFileSync(f, json, 'utf8'); return f; });
ipcMain.handle('claude:readLive', () => { const f = path.join(claudeDir(), 'live.reelproj'); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null; });
ipcMain.handle('claude:stop', () => { if (claudeProc) { try { claudeProc.kill(); } catch {} } return true; });
// Claude Code gets a clean environment: settings inherited from another Claude session must not leak into it.
function claudeEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/i.test(k)));
  env.PATH = `${path.dirname(FFMPEG)}${path.delimiter}${env.PATH || env.Path || ''}`;
  return env;
}
ipcMain.handle('claude:status', () => {
  const exe = findClaude();
  if (!exe) return { exe: null, loggedIn: false };
  try {
    const r = spawnSync(exe, ['auth', 'status', '--json'], { env: claudeEnv(), windowsHide: true, timeout: 30000 });
    const j = JSON.parse(String(r.stdout || '{}'));
    return { exe, loggedIn: !!j.loggedIn };
  } catch { return { exe, loggedIn: false }; }
});
// Signs in with no terminal: runs "claude auth login" hidden; it opens the sign-in page in the browser and finishes by itself.
let loginProc = null;
ipcMain.handle('claude:login', (e) => {
  const exe = findClaude();
  if (!exe) throw new Error('Claude Code was not found on this PC');
  if (loginProc) return true;
  const p = spawn(exe, ['auth', 'login', '--claudeai'], { env: claudeEnv(), windowsHide: true });
  loginProc = p;
  let out = '', sentUrl = false;
  const scan = (d) => {
    out += d;
    const m = out.match(/https:\/\/\S+/);
    if (m && !sentUrl) { sentUrl = true; e.sender.send('claude:loginUrl', m[0].replace(/[).,]+$/, '')); }
  };
  p.stdout.on('data', scan);
  p.stderr.on('data', scan);
  p.on('error', (x) => { out += String(x); });
  p.on('close', (code) => { loginProc = null; e.sender.send('claude:loginDone', { code, out: out.slice(-1500) }); });
  return true;
});
ipcMain.handle('claude:loginCancel', () => { if (loginProc) { try { loginProc.kill(); } catch {} } return true; });
ipcMain.handle('claude:openUrl', (_e, url) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return true; });
// a tiny request on the smallest model, only to read the plan usage that Claude Code reports
ipcMain.handle('claude:usage', async () => {
  const exe = findClaude();
  if (!exe) return [];
  return new Promise((resolve) => {
    const p = spawn(exe, ['-p', 'Reply OK', '--output-format', 'stream-json', '--verbose', '--max-turns', '1', '--model', 'haiku'], { cwd: claudeDir(), env: claudeEnv(), windowsHide: true });
    p.stdin.end();
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('error', () => resolve([]));
    p.on('close', () => resolve(out.split(/\r?\n/).filter((l) => l.includes('rate_limit_event'))));
  });
});
ipcMain.handle('claude:run', (e, { prompt, cwd, sessionId, systemPrompt }) => {
  if (claudeProc) throw new Error('Claude is still working on the last request');
  const exe = findClaude();
  if (!exe) throw new Error('Claude Code was not found on this PC');
  const live = claudeDir();
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits',
    '--allowedTools', 'Read Edit Write Glob Grep Bash(ffmpeg:*) Bash(ffprobe:*) Bash(node:*)',
    '--add-dir', live, '--append-system-prompt', systemPrompt];
  if (sessionId) args.push('--resume', sessionId);
  const dir = cwd && fs.existsSync(cwd) ? cwd : live;
  const p = spawn(exe, args, { cwd: dir, env: claudeEnv(), windowsHide: true });
  claudeProc = p;
  p.stdin.end();
  let buf = '', err = '';
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (line) e.sender.send('claude:event', line);
    }
  });
  p.stderr.on('data', (d) => (err += d));
  p.on('error', (x) => { err += String(x); });
  p.on('close', (code) => { claudeProc = null; if (buf.trim()) e.sender.send('claude:event', buf.trim()); e.sender.send('claude:done', { code, err: err.slice(-2000) }); });
  return true;
});

// ----- Copy style: a style card from a sample video (electron/copystyle.cjs) -----
let _styles = null;
const styles = () => (_styles ??= require('./copystyle.cjs')({ userData: app.getPath('userData'), env: claudeEnv, findClaude, download: () => LINK({ userData: app.getPath('userData'), ffmpeg: FFMPEG }) }));
app.on('before-quit', () => { if (_styles) _styles.stop(); });
const styleProgress = (e) => (p) => { if (!e.sender.isDestroyed()) e.sender.send('style:progress', p); };
ipcMain.handle('style:pick', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose a sample video', properties: ['openFile'], filters: [{ name: 'Video', extensions: ['mp4', 'mov', 'm4v', 'webm', 'mkv'] }] });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('style:list', () => styles().list());
ipcMain.handle('style:get', (_e, id) => styles().get(id));
ipcMain.handle('style:measure', (e, o) => styles().measure(o, styleProgress(e)));
ipcMain.handle('style:read', (e, id) => styles().read(id, styleProgress(e)));
ipcMain.handle('style:stop', () => { styles().stop(); return true; });
ipcMain.handle('style:open', (_e, id) => shell.openPath(styles().dirOf(id)));
ipcMain.handle('style:delete', async (_e, id) => { await shell.trashItem(styles().dirOf(id)); return true; });

// one window at a time: opening the app again brings the running one to the front
// one taskbar button: the pinned shortcut carries the same ID
if (process.platform === 'win32') app.setAppUserModelId('TechyBoyCharan.ReelStudio');
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', (_e, argv) => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
  const f = projectArg(argv);
  if (f) win.webContents.send('project:openFile', readProject(f));
});

app.whenReady().then(() => {
  // no default menu: its accelerators (Ctrl+R reload, Ctrl+± zoom) would take the editor's shortcuts
  Menu.setApplicationMenu(null);
  protocol.handle('media', mediaHandler);
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
