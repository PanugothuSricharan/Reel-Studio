// Download a video from a link (YouTube, Instagram, and the other sites yt-dlp knows) into the B-roll folder that sits
// next to the project's raw footage. Runs fully on this PC: no Claude, no account, no tokens.
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const BROLL = /^b[\s_-]*rolls?$/i;

/**
 * The B-roll folder for a project: next to the raw footage (the folder most of the project's videos come from).
 * An existing "B Roll" / "broll" / "b-roll" folder is used whatever its spelling. With no footage yet, it goes beside
 * the project file, or into `fallback` while the project is unsaved. Nothing is created here.
 */
function brollDir(videoPaths, projectFile, fallback) {
  const projDir = projectFile ? path.dirname(path.resolve(projectFile)) : null;
  const count = new Map();
  for (const p of videoPaths) {
    const parts = path.dirname(path.resolve(p)).split(path.sep);
    const b = parts.findIndex((x) => BROLL.test(x));
    const inBroll = b > 0;
    const dir = (inBroll ? parts.slice(0, b) : parts).join(path.sep);
    if (projDir && (dir + path.sep).toLowerCase().startsWith(projDir.toLowerCase() + path.sep)) continue; // made by the app
    if (!fs.existsSync(dir)) continue;
    const key = dir.toLowerCase(), c = count.get(key) || { dir, n: 0 };
    c.n += inBroll ? 0.01 : 1; // raw footage decides; b-roll only when there is nothing else
    count.set(key, c);
  }
  const base = [...count.values()].sort((a, b) => b.n - a.n)[0]?.dir ?? projDir ?? fallback;
  let have;
  try { have = fs.readdirSync(base, { withFileTypes: true }).find((d) => d.isDirectory() && BROLL.test(d.name))?.name; } catch {}
  return path.join(base, have || 'B Roll');
}

function friendly(err) {
  const last = (err.match(/ERROR: .*/g) || []).pop() || '';
  if (/There is no video|No video formats/i.test(err)) return 'There is no video in that post (photos cannot be downloaded this way)';
  if (/login required|log in|sign in|cookies|rate-limit|private|not available to everyone/i.test(last)) return 'That video is private or the site asks for a login, so it cannot be downloaded';
  if (/Unsupported URL|is not a valid URL/i.test(last)) return 'That link is not a video link';
  if (/getaddrinfo|resolve|timed out|Connection|unreachable/i.test(last)) return 'Could not reach the site: check your internet connection';
  if (/unavailable|removed|404/i.test(last)) return 'That video is not available any more';
  if (/No space left/i.test(last)) return 'The disk is full';
  return last.replace(/^ERROR: (\[[^\]]*\] )?/, '').slice(0, 200) || 'The download did not work';
}

module.exports = ({ userData, ffmpeg }) => {
  const own = path.join(userData, 'tools', 'yt-dlp.exe');
  let proc = null, cancelled = false;

  function findExe() {
    if (fs.existsSync(own)) return own;
    const pkgs = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
    try {
      for (const d of fs.readdirSync(pkgs)) if (d.startsWith('yt-dlp.yt-dlp')) { const f = path.join(pkgs, d, 'yt-dlp.exe'); if (fs.existsSync(f)) return f; }
    } catch {}
    for (const d of (process.env.PATH || '').split(path.delimiter)) { const f = path.join(d, 'yt-dlp.exe'); if (d && fs.existsSync(f)) return f; }
    return null;
  }

  const kill = () => { if (proc) spawn('taskkill', ['/pid', String(proc.pid), '/t', '/f'], { windowsHide: true }); }; // its FFmpeg too
  const run = (exe, args, onLine) => new Promise((res, rej) => {
    let err = '', buf = '';
    proc = spawn(exe, args, { windowsHide: true });
    proc.stdout.setEncoding('utf8'); proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (d) => { buf += d; const ls = buf.split(/\r?\n/); buf = ls.pop(); ls.forEach(onLine); });
    proc.stderr.on('data', (d) => { err = (err + d).slice(-8000); });
    proc.on('error', (e) => { proc = null; rej(e); });
    proc.on('close', (code) => { if (buf) onLine(buf); proc = null; res({ code, err }); });
  });

  /** Sites change often: keep an own copy of the downloader and let it update itself from its official releases. */
  async function update(exe) {
    try {
      if (exe !== own) { fs.mkdirSync(path.dirname(own), { recursive: true }); fs.copyFileSync(exe, own); }
      let changed = false;
      await run(own, ['--ignore-config', '-U'], (l) => { if (/^Updated yt-dlp/i.test(l)) changed = true; });
      return changed;
    } catch { return false; }
  }

  async function download(url, dir, onProgress) {
    let u;
    try { u = new URL(url); } catch { throw new Error('That is not a link'); }
    if (!/^https?:$/.test(u.protocol)) throw new Error('That is not a web link');
    if (/(^|\.)youtube\.com$/.test(u.hostname) && /^\/(playlist|channel|c\/|@|feed)/.test(u.pathname)) throw new Error('Paste the link of one video, not a playlist or channel');
    if (proc) throw new Error('Another download is running');
    let exe = findExe();
    if (!exe) throw new Error('The downloader (yt-dlp) is not installed. Run this once in PowerShell: winget install yt-dlp.yt-dlp');
    cancelled = false;
    fs.mkdirSync(dir, { recursive: true });
    const before = new Set(fs.readdirSync(dir));
    const args = ['--ignore-config', '--encoding', 'utf-8', '--no-playlist', '--playlist-end', '20', '--js-runtimes', 'node', '-N', '4',
      // 1080p, in the H.264 + AAC form that plays and exports fastest here; the closest there is otherwise
      '-S', 'res:1080,vcodec:h264,acodec:aac,channels:2', '--merge-output-format', 'mp4', '--remux-video', 'mp4',
      // a bare name means it is on PATH, where yt-dlp finds it too; given as a location it would be "missing", and
      // without FFmpeg picture and sound cannot be joined (only 360p, or no sound)
      ...(path.isAbsolute(ffmpeg) ? ['--ffmpeg-location', ffmpeg] : []), '--no-mtime', '--windows-filenames', '-P', dir, '-o', '%(title).60s [%(id)s].%(ext)s',
      '--newline', '--progress', '--progress-template', 'download:RSP|%(info.vcodec)s|%(progress._percent_str)s',
      '--print', 'before_dl:RST|%(title)s', '--print', 'after_move:RSF|%(filepath)s', '--', url];
    const attempt = async () => {
      const files = [];
      const r = await run(exe, args, (l) => {
        const [tag, a, b] = l.split('|');
        if (tag === 'RSF') files.push(l.slice(4));
        else if (tag === 'RST') onProgress({ pct: 0, title: l.slice(4) });
        else if (tag === 'RSP') { const n = parseFloat(b); if (Number.isFinite(n)) onProgress({ pct: a === 'none' ? 90 + n * 0.09 : n * 0.9 }); }
      });
      return { ...r, files: [...new Set(files)].filter((f) => fs.existsSync(f)) };
    };
    onProgress({ pct: 0 });
    let r = await attempt();
    if (!r.files.length && !cancelled && !/no video in|Unsupported URL|not a valid URL|private|unavailable|getaddrinfo/i.test(r.err)) {
      onProgress({ pct: 0, title: 'Updating the downloader…' });
      if (await update(exe) && !cancelled) { exe = own; r = await attempt(); }
    }
    if (cancelled) { // leave no half files behind in the B-roll folder
      await new Promise((r2) => setTimeout(r2, 500));
      for (const f of fs.readdirSync(dir)) if (!before.has(f) && /\.(part|ytdl|part-Frag\d+)$|\.f[\w-]+\.(mp4|m4a|webm)$|\.temp\.mp4$/i.test(f)) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
      throw new Error('Download cancelled');
    }
    if (!r.files.length) throw new Error(friendly(r.err));
    return r.files;
  }

  return { download, update: () => update(findExe()), cancel: () => { cancelled = true; kill(); } };
};
module.exports.brollDir = brollDir;
