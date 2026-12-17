#!/usr/bin/env node
// style.mjs: the one tool of the copy-a-video-style kit. Needs Node 22+ and ffmpeg (and yt-dlp to download from a link).
//
//   node style.mjs check [--fix]                          is this computer ready? (--fix downloads the render browser)
//   node style.mjs init <folder>                          make a new style project (copies this tool into it)
//   node style.mjs reference <file or link> [--from 0:10] [--seconds 60]
//                                                         bring the reference video in (60 seconds of it at most)
//   node style.mjs cuts [--threshold 0.3]                 where the reference cuts or changes, and how fast
//   node style.mjs sheet [--from 3] [--to 5] [--fps 12]   contact sheets of the reference, to read it frame by frame
//   node style.mjs frames --at 3.2,7.5                    full-size stills of exact moments (type, layout, detail)
//   node style.mjs colors [--from 0] [--to 60]            the reference's main colours, as hex codes
//   node style.mjs example [--seconds 15]                 start the example video: example/index.html, shaped like the reference
//   node style.mjs snap [--at 0.5,2,6]                    stills of the example, to look before rendering
//   node style.mjs render [--more "why"]                  renders/example.mp4 (three renders, a fourth needs a reason)
//
// Every command but check and init runs inside a style project folder. Times are seconds (12.5) or minutes:seconds (1:05).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HF = 'hyperframes@0.9.40';                       // the HyperFrames version this kit was built and tested on
const HF_ENV = {
  npm_config_before: '2026-11-13T00:45:00Z',           // freeze its dependencies to what was tested, too
  HYPERFRAMES_SKIP_SKILLS: '1',                        // never install anything outside this project
  HYPERFRAMES_NO_TELEMETRY: '1',
};
const MAX_STUDY = 60;                                  // the free kit studies up to a minute of the reference
const MAX_EXAMPLE = 20;                                // and makes one example of up to 20 seconds
const MAX_RENDERS = 3;
const KIT = path.dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === 'win32';
const SIZES = { landscape: [1920, 1080], vertical: [1080, 1920], square: [1080, 1080] };

// ---------- small helpers
const die = (msg) => { console.error('\n✋ ' + msg + '\n'); process.exit(1); };
const q = (a) => (WIN && /[\s"&()]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
function run(cmd, args, opts = {}) {
  const sh = WIN && cmd === 'npx';                     // npx is a .cmd on Windows, which only runs through the shell
  const r = spawnSync(sh ? 'npx.cmd' : cmd, sh ? args.map(q) : args, {
    encoding: opts.binary ? 'buffer' : 'utf8', maxBuffer: 1 << 30, shell: sh,
    env: { ...process.env, ...(opts.env || {}) }, stdio: opts.inherit ? 'inherit' : 'pipe',
  });
  if (r.error) return { code: 127, out: '', err: String(r.error.message) };
  return { code: r.status, out: r.stdout, err: r.stderr ? String(r.stderr) : '' };
}
const hf = (args, inherit = true) => run('npx', ['-y', HF, ...args], { env: HF_ENV, inherit });
function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2); const v = argv[i + 1]; if (v === undefined || v.startsWith('--')) o[k] = true; else { o[k] = v; i++; } }
    else o._.push(a);
  }
  return o;
}
// "75", "75.5", "1:15", "0:01:15" -> seconds
function secs(v, what) {
  if (v === undefined || v === true) return undefined;
  const parts = String(v).split(':').map(Number);
  if (parts.some((p) => !Number.isFinite(p) || p < 0)) die(`${what} should be seconds (12.5) or minutes:seconds (1:05), not "${v}".`);
  return parts.reduce((t, p) => t * 60 + p, 0);
}
const clock = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
// every time the tools print is seconds into the studied stretch; say once where that stretch sits in the original
const offsetNote = (inf) => (inf.from > 0 ? `   (Times are inside the studied stretch, which starts at ${clock(inf.from)} of the video: add ${clock(inf.from)} for the video's own clock.)` : '');
function probe(file) {
  const r = run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file]);
  if (r.code) die(`ffprobe could not read ${file}\n${r.err}`);
  const j = JSON.parse(r.out);
  const v = j.streams.find((s) => s.codec_type === 'video');
  if (!v) die(`${file} has no video in it.`);
  let rot = 0;
  for (const sd of v.side_data_list || []) if (sd.rotation !== undefined) rot = +sd.rotation;
  if (v.tags && v.tags.rotate) rot = +v.tags.rotate;
  const swap = Math.abs(rot) % 180 === 90;             // a phone video filmed upright is often stored sideways
  const [n, d] = (v.avg_frame_rate && v.avg_frame_rate !== '0/0' ? v.avg_frame_rate : v.r_frame_rate).split('/').map(Number);
  return { w: swap ? v.height : v.width, h: swap ? v.width : v.height, fps: n / (d || 1), duration: +(j.format.duration || v.duration || 0) };
}
const shapeOf = (w, h) => (Math.abs(w - h) / Math.max(w, h) < 0.08 ? 'square' : w > h ? 'landscape' : 'vertical');
// the frame rate the example is made at: the reference's own, halved above 30 (smooth enough, renders twice as fast)
function pickRate(fps) {
  const R = [['24000/1001', 23.976], ['24', 24], ['25', 25], ['30000/1001', 29.97], ['30', 30]];
  const f = fps > 31 ? fps / 2 : fps;
  let best = R[R.length - 1];
  for (const r of R) if (Math.abs(r[1] - f) < Math.abs(best[1] - f)) best = r;
  return best;
}
const inProject = () => { if (!fs.existsSync('style.mjs') || !fs.existsSync('template.html')) die('Run this inside a style project folder (make one with: node style.mjs init <folder>).'); };
function info() {
  inProject();
  if (!fs.existsSync('reference/info.json')) die('No reference yet. Bring one in first: node style.mjs reference <file or link>');
  return JSON.parse(fs.readFileSync('reference/info.json', 'utf8'));
}
function span(o, inf) {
  const from = secs(o.from, '--from') ?? 0, to = Math.min(secs(o.to, '--to') ?? inf.seconds, inf.seconds);
  if (!(to > from)) die(`--from ${from} --to ${to} is empty: the studied stretch runs 0 to ${inf.seconds.toFixed(1)} s.`);
  return [from, to];
}

// ---------- init
function init(o) {
  const dir = o._[1] || die('Say where: node style.mjs init <folder>');
  if (fs.existsSync(path.join(dir, 'style.mjs'))) die(`${dir} is already a style project.`);
  for (const d of ['reference', 'study/sheets', 'study/frames', 'example/assets', 'renders']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  for (const f of ['style.mjs', 'template.html']) fs.copyFileSync(path.join(KIT, f), path.join(dir, f));
  console.log(`✅ New style project: ${path.resolve(dir)}\n   Next: cd into it, then  node style.mjs reference <file or link>`);
}

// ---------- check
function check(o) {
  const rows = []; let ok = true;
  const add = (good, what, detail, fix) => { rows.push([good, what, detail, fix]); if (good === false) ok = false; };
  const nv = process.versions.node.split('.').map(Number);
  add(nv[0] >= 22, 'Node.js', 'v' + process.versions.node, 'Install Node 22 or newer from nodejs.org (the LTS button), then reopen your terminal.');
  const ff = run('ffmpeg', ['-hide_banner', '-version']);
  const fp = run('ffprobe', ['-hide_banner', '-version']);
  add(ff.code === 0 && fp.code === 0, 'ffmpeg', ff.code === 0 ? ff.out.split('\n')[0].split(' ').slice(0, 3).join(' ') : 'not found',
    WIN ? 'Run:  winget install --id Gyan.FFmpeg  then close and reopen your terminal.' : process.platform === 'darwin' ? 'Run:  brew install ffmpeg  (no Homebrew? get it from brew.sh first).' : 'Run:  sudo apt install ffmpeg  (or your system\'s package manager).');
  const yt = run('yt-dlp', ['--version']);
  add(yt.code === 0 ? true : 'warn', 'yt-dlp (downloads a video from a link)', yt.code === 0 ? yt.out.trim() : 'not found',
    'Optional. Without it, save the reference video to your computer and drag the file in. To add it: ' +
    (WIN ? 'winget install --id yt-dlp.yt-dlp' : process.platform === 'darwin' ? 'brew install yt-dlp' : 'pipx install yt-dlp'));
  if (nv[0] >= 22) {
    console.log('Checking HyperFrames (the first time downloads it, about a minute)...');
    const d = hf(['doctor', '--json'], false);
    let doc = null; try { doc = JSON.parse(d.out.slice(d.out.indexOf('{'))); } catch { /* not json */ }
    if (!doc) add(false, 'HyperFrames', 'could not start', 'Check your internet connection, then run this check again.\n' + (d.err || '').slice(-400));
    else {
      add(true, 'HyperFrames', HF.split('@')[1], '');
      // the renderer uses its own browser (a "headless shell"), not the Chrome you browse with: doctor counts your Chrome as
      // fine, but the first render would then download its own anyway, so only the headless shell counts as ready
      const browserReady = (j) => { const c = ((j && (j.checks || j.results)) || []).find((x) => /chrome/i.test(x.name || x.id || '')); return !!c && /headless-shell/i.test(c.detail || ''); };
      let again = browserReady(doc);
      if (!again && o.fix) {
        console.log('Downloading the browser HyperFrames renders with (one time, about 200 MB)...');
        hf(['browser', 'ensure'], false);
        const r = hf(['doctor', '--json'], false); try { again = browserReady(JSON.parse(r.out.slice(r.out.indexOf('{')))); } catch { again = false; }
      }
      add(again, 'Render browser', again ? 'ready' : 'not downloaded yet', 'Run this check again with --fix at the end: it downloads it once (about 200 MB).');
    }
  }
  const free = (() => { try { const s = fs.statfsSync('.'); return s.bavail * s.bsize / 1e9; } catch { return null; } })();
  if (free !== null) rows.push([free > 3 ? true : 'warn', 'Free disk space', free.toFixed(0) + ' GB', 'Free up a few GB: videos and renders need room.']);
  console.log('');
  for (const [g, what, detail, fix] of rows) {
    console.log(`${g === true ? '✅' : g === 'warn' ? '⚠️ ' : '❌'} ${what}: ${detail}`);
    if (g !== true && fix) console.log('   → ' + fix);
  }
  console.log(ok ? '\nAll set. You can copy a style on this computer.' : '\nNot ready yet: fix the ❌ lines above, then run this check again.');
  process.exit(ok ? 0 : 1);
}

// ---------- reference
function reference(o) {
  inProject();
  const src = o._[1] || die('Which video? node style.mjs reference <file or link>');
  let file = src;
  if (/^https?:\/\//i.test(src)) {
    if (run('yt-dlp', ['--version']).code !== 0) die('Downloading from a link needs yt-dlp (see: node style.mjs check). Or save the video to your computer and give me the file.');
    for (const f of fs.readdirSync('reference')) if (f.startsWith('source.')) fs.rmSync(path.join('reference', f));
    console.log('Downloading the reference...');
    const r = run('yt-dlp', ['--no-playlist', '-f', 'bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b', '--merge-output-format', 'mp4', '-o', 'reference/source.%(ext)s', src], { inherit: true });
    const got = fs.readdirSync('reference').find((f) => f.startsWith('source.') && !/\.(part|ytdl)$/.test(f));
    if (r.code || !got) die('The download failed. Some sites (Instagram, TikTok) block downloads: save the video to your computer another way and give me the file.');
    file = path.join('reference', got);
  } else if (!fs.existsSync(src)) die(`Can't find ${src}`);
  const p = probe(file);
  const from = secs(o.from, '--from') ?? 0;
  const want = secs(o.seconds, '--seconds') ?? MAX_STUDY;
  if (want > MAX_STUDY) die(`This free kit studies up to ${MAX_STUDY} seconds of a video at a time. Pick the best minute with --from.`);
  if (from >= p.duration) die(`The video is only ${p.duration.toFixed(1)} s long, so --from ${from} is past its end.`);
  const seconds = Math.min(want, p.duration - from);
  const long = Math.max(p.w, p.h), k = long > 1280 ? 1280 / long : 1;
  const W = Math.round(p.w * k / 2) * 2, H = Math.round(p.h * k / 2) * 2;
  console.log(`Cutting ${clock(from)} to ${clock(from + seconds)} of ${path.basename(file)} to study...`);
  const r = run('ffmpeg', ['-v', 'error', '-y', '-ss', String(from), '-i', file, '-t', String(seconds), '-vf', `scale=${W}:${H}:flags=lanczos,setsar=1,format=yuv420p`,
    ...(p.fps > 61 ? ['-r', '60'] : []), '-an', '-c:v', 'libx264', '-crf', '16', '-preset', 'fast', '-movflags', '+faststart', 'reference/study.mp4']);
  if (r.code) die('ffmpeg failed:\n' + r.err.slice(-800));
  const rel = path.relative(process.cwd(), path.resolve(file));
  const inf = { source: rel.startsWith('..') || path.isAbsolute(rel) ? path.resolve(file) : rel, from, seconds: +seconds.toFixed(3), width: p.w, height: p.h, fps: +p.fps.toFixed(3), shape: shapeOf(p.w, p.h), total: +p.duration.toFixed(1) };
  fs.writeFileSync('reference/info.json', JSON.stringify(inf, null, 2));
  console.log(`✅ reference/study.mp4: ${seconds.toFixed(1)} s, ${p.w}x${p.h} (${inf.shape}), ${inf.fps} fps. The whole video is ${clock(p.duration)}.`);
  console.log('   Next: node style.mjs cuts, then node style.mjs sheet');
}

// ---------- cuts
function cuts(o) {
  const inf = info();
  const th = +(o.threshold || 0.3);
  const r = run('ffmpeg', ['-hide_banner', '-i', 'reference/study.mp4', '-vf', `select='gt(scene,${th})',showinfo`, '-an', '-f', 'null', '-']);
  if (r.code) die('ffmpeg failed:\n' + r.err.slice(-800));
  const t = [...r.err.matchAll(/pts_time:([\d.]+)/g)].map((m) => +(+m[1]).toFixed(2));
  const edges = [0, ...t, inf.seconds], shots = edges.slice(1).map((e, i) => +(e - edges[i]).toFixed(2));
  const avg = inf.seconds / shots.length;
  const J = { note: 'times are seconds into reference/study.mp4; a "change" is a hard cut, a flash, or a graphic popping on full screen',
    threshold: th, changes: t, count: t.length, per_minute: +(t.length / inf.seconds * 60).toFixed(1),
    average_shot: +avg.toFixed(2), shortest: Math.min(...shots), longest: Math.max(...shots), shots };
  fs.writeFileSync('study/cuts.json', JSON.stringify(J, null, 2));
  console.log(`✅ study/cuts.json: ${t.length} big changes in ${inf.seconds.toFixed(0)} s (${J.per_minute} a minute), a shot every ${avg.toFixed(1)} s on average, ${J.shortest} s shortest, ${J.longest} s longest.`);
  if (t.length) console.log('   At: ' + t.map(clock).join('  '));
  if (inf.from > 0) console.log(offsetNote(inf));
  console.log('   A soft change (a graphic sliding in over the same shot) may not count here: the sheets show those.');
}

// ---------- sheet
function sheet(o) {
  const inf = info();
  const [from, to] = span(o, inf);
  const fps = +(o.fps || (to - from > 20 ? 1 : to - from > 6 ? 2 : 6));
  if (!(fps > 0 && fps <= 30)) die('--fps is how many stills a second, from 0.2 to 30.');
  const shape = inf.shape;
  const [tw, th, cols, rows] = shape === 'vertical' ? [216, 384, 8, 4] : shape === 'square' ? [288, 288, 6, 5] : [384, 216, 6, 5];
  const n = Math.max(1, Math.floor((to - from) * fps + 1e-6)), per = cols * rows, pages = Math.ceil(n / per);
  const label = `${from.toFixed(1)}-${to.toFixed(1)}s@${fps}fps`;
  for (const f of fs.readdirSync('study/sheets')) if (f.startsWith(label + '-')) fs.rmSync(path.join('study/sheets', f));
  const r = run('ffmpeg', ['-v', 'error', '-y', '-ss', String(from), '-i', 'reference/study.mp4', '-t', String(to - from),
    '-vf', `fps=${fps}:start_time=0,scale=${tw}:${th}:force_original_aspect_ratio=decrease,pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=black,tile=${cols}x${rows}:padding=6:margin=6:color=white`,
    '-frames:v', String(pages), '-q:v', '3', `study/sheets/${label}-%02d.jpg`]);
  if (r.code) die('ffmpeg failed:\n' + r.err.slice(-800));
  const made = fs.readdirSync('study/sheets').filter((f) => f.startsWith(label + '-') && f.endsWith('.jpg')).sort();
  const index = made.map((f, p) => ({ sheet: `study/sheets/${f}`, tiles: Array.from({ length: Math.min(per, n - p * per) }, (_, i) => +(from + (p * per + i) / fps).toFixed(3)) }));
  fs.writeFileSync(`study/sheets/${label}.json`, JSON.stringify({ note: 'each tile\'s time in seconds, left to right, top to bottom', cols, rows, pages: index }, null, 2));
  console.log(`✅ ${made.length} sheet${made.length > 1 ? 's' : ''}, ${cols} across, read left to right, top to bottom, one still every ${(1 / fps).toFixed(2).replace(/\.?0+$/, '')} s:`);
  for (const pg of index) console.log(`   ${pg.sheet}   ${clock(pg.tiles[0])} to ${clock(pg.tiles[pg.tiles.length - 1])}`);
  if (inf.from > 0) console.log(offsetNote(inf));
}

// ---------- frames
function frames(o) {
  const inf = info();
  const at = String(o.at || die('Which moments? node style.mjs frames --at 3.2,7.5')).split(',').map((v) => secs(v.trim(), '--at'));
  const long = Math.max(inf.width, inf.height), k = long > 1920 ? 1920 / long : 1;
  const W = Math.round(inf.width * k / 2) * 2, H = Math.round(inf.height * k / 2) * 2;
  for (const t of at) {
    if (t > inf.seconds) { console.log(`⚠️  ${t} s is past the studied stretch (0 to ${inf.seconds} s), skipped`); continue; }
    const out = `study/frames/at-${t.toFixed(2)}s.png`;
    const r = fs.existsSync(inf.source)
      ? run('ffmpeg', ['-v', 'error', '-y', '-ss', String(inf.from + t), '-i', inf.source, '-frames:v', '1', '-vf', `scale=${W}:${H}:flags=lanczos`, out])
      : run('ffmpeg', ['-v', 'error', '-y', '-ss', String(t), '-i', 'reference/study.mp4', '-frames:v', '1', out]);
    console.log(r.code ? `⚠️  could not grab ${t} s` : `✅ ${out}`);
  }
}

// ---------- colors
function colors(o) {
  const inf = info();
  const [from, to] = span(o, inf);
  const w = inf.shape === 'vertical' ? 54 : 96, h = inf.shape === 'vertical' ? 96 : inf.shape === 'square' ? 96 : 54;
  const r = run('ffmpeg', ['-v', 'error', '-ss', String(from), '-i', 'reference/study.mp4', '-t', String(to - from), '-vf', `fps=2,scale=${w}:${h}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { binary: true });
  if (r.code || !r.out.length) die('ffmpeg could not read the reference.');
  const px = r.out, total = px.length / 3, bins = new Map();
  for (let i = 0; i < px.length; i += 3) {
    const key = (px[i] >> 4) << 8 | (px[i + 1] >> 4) << 4 | (px[i + 2] >> 4);
    const b = bins.get(key) || [0, 0, 0, 0]; b[0]++; b[1] += px[i]; b[2] += px[i + 1]; b[3] += px[i + 2]; bins.set(key, b);
  }
  // merge neighbouring bins into colours a person would call the same
  const list = [...bins.values()].map((b) => ({ n: b[0], c: [b[1] / b[0], b[2] / b[0], b[3] / b[0]] })).sort((a, b) => b.n - a.n);
  const merged = [];
  for (const e of list) {
    const m = merged.find((x) => Math.hypot(x.c[0] - e.c[0], x.c[1] - e.c[1], x.c[2] - e.c[2]) < 38);
    if (m) { const n = m.n + e.n; m.c = m.c.map((v, j) => (v * m.n + e.c[j] * e.n) / n); m.n = n; } else merged.push({ ...e });
  }
  const hex = (c) => '#' + c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
  const sat = (c) => { const mx = Math.max(...c), mn = Math.min(...c); return { s: mx ? (mx - mn) / mx : 0, v: mx / 255 }; };
  merged.sort((a, b) => b.n - a.n);
  const main = merged.filter((m) => m.n / total >= 0.01).slice(0, 8);
  const accents = merged.filter((m) => !main.includes(m) && m.n / total >= 0.002 && sat(m.c).s > 0.45 && sat(m.c).v > 0.35).slice(0, 4);
  const row = (m) => ({ hex: hex(m.c), share: +(m.n / total * 100).toFixed(1), saturated: sat(m.c).s > 0.45 && sat(m.c).v > 0.35 });
  const J = { note: 'share = % of all pixels sampled; footage colours (skin, a room) count too, so read them against the sheets', from, to, main: main.map(row), accents: accents.map(row) };
  fs.writeFileSync('study/colors.json', JSON.stringify(J, null, 2));
  console.log('✅ study/colors.json');
  for (const c of J.main) console.log(`   ${c.hex}  ${String(c.share).padStart(5)} %${c.saturated ? '  (bold colour)' : ''}`);
  if (J.accents.length) console.log('   Small but bold (often the accent): ' + J.accents.map((c) => `${c.hex} ${c.share} %`).join(', '));
}

// ---------- example
function example(o) {
  inProject();
  const inf = fs.existsSync('reference/info.json') ? JSON.parse(fs.readFileSync('reference/info.json', 'utf8')) : null;
  if (fs.existsSync('example/index.html') && !o.fresh) die('example/index.html is already there: edit it. (--fresh starts it over and throws the old one away.)');
  const shape = o.shape && o.shape !== 'auto' ? o.shape : inf ? inf.shape : 'landscape';
  const [W, H] = SIZES[shape] || die('--shape is one of: auto, landscape, vertical, square');
  const dur = secs(o.seconds, '--seconds') ?? 15;
  if (dur > MAX_EXAMPLE) die(`This free kit makes one example of up to ${MAX_EXAMPLE} seconds.`);
  if (dur < 4) die('Give the example at least 4 seconds.');
  const [rate, fps] = pickRate(inf ? inf.fps : 30);
  // the sample's three beats, spread over whatever length was asked for
  const b = (s, e) => [(s * dur).toFixed(2), ((e - s) * dur).toFixed(2)];
  const [b1, b2, b3] = [b(0.04, 0.32), b(0.36, 0.64), b(0.68, 1)];
  let html = fs.readFileSync('template.html', 'utf8');
  for (const [k, v] of Object.entries({ W, H, FPS: String(+fps.toFixed(3)), RATE: rate, DURATION: dur.toFixed(3), SHAPE: shape,
    B1S: b1[0], B1D: b1[1], B2S: b2[0], B2D: b2[1], B3S: b3[0], B3D: b3[1] })) html = html.replaceAll(`{{${k}}}`, String(v));
  fs.writeFileSync('example/index.html', html);
  console.log(`✅ example/index.html: ${W}x${H} (${shape}), ${dur} s at ${fps.toFixed(3).replace(/\.?0+$/, '')} fps. It starts as a working sample: rewrite it in the style.`);
}

// ---------- the example's length and rate, read back from its root
function root() {
  if (!fs.existsSync('example/index.html')) die('No example yet: node style.mjs example');
  const html = fs.readFileSync('example/index.html', 'utf8');
  const tag = html.match(/<[^>]*data-composition-id="[^"]*"[^>]*>/);
  if (!tag) die('example/index.html lost its root (the element with data-composition-id).');
  const dur = +(tag[0].match(/data-duration="([\d.]+)"/) || [])[1];
  const rate = (tag[0].match(/data-rate="([^"]+)"/) || [])[1] || '30';
  if (!(dur > 0)) die('The root of example/index.html needs data-duration in seconds.');
  if (dur > MAX_EXAMPLE + 0.01) die(`The example is ${dur} s long. This free kit makes one example of up to ${MAX_EXAMPLE} seconds.`);
  return { dur, rate };
}

// ---------- snap
function snap(o) {
  inProject();
  const { dur } = root();
  const lint = hf(['lint', 'example'], false);
  if (lint.code) console.log('⚠️  HyperFrames lint found problems, fix these first:\n' + ((lint.out || '') + (lint.err || '')).trim().slice(-2500) + '\n');
  const at = o.at ? String(o.at) : Array.from({ length: 8 }, (_, i) => (0.25 + i * (dur - 0.5) / 7).toFixed(2)).join(',');
  const out = path.resolve('renders', 'snaps');
  fs.rmSync(out, { recursive: true, force: true });
  console.log(`Taking stills of the example at ${at} s...`);
  const r = hf(['snapshot', 'example', '--output', out, '--at', at, ...(o.at ? ['--no-end'] : [])], false);
  if (r.code || !fs.existsSync(path.join(out, 'contact-sheet.jpg'))) die('The snapshot failed:\n' + ((r.err || '') + (r.out || '')).slice(-1500));
  console.log(`\n✅ Stills in renders/snaps/ (contact-sheet.jpg shows them all). Look at them before rendering.`);
}

// ---------- render
function render(o) {
  inProject();
  const { rate } = root();
  const countFile = 'renders/.count', n = +(fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8') : 0);
  if (n >= MAX_RENDERS && !o.more) die(`That would be render ${n + 1}. Three is the budget: the first shows what is wrong, the second fixes it, the third is the one. Fix it from the stills (node style.mjs snap), or say why with --more "why".`);
  let out = 'renders/example.mp4';
  for (let i = 2; fs.existsSync(out); i++) out = `renders/example-${i}.mp4`;
  console.log(`Rendering the example (render ${n + 1}; about a minute or two)...`);
  const r = hf(['render', 'example', '--fps', rate, '--quality', 'high', '--output', path.resolve(out)], false);
  if (r.code || !fs.existsSync(out)) die('The render failed. Run  node style.mjs check  if this is the first render on this computer.\n' + ((r.err || '') + (r.out || '')).slice(-1500));
  fs.writeFileSync(countFile, String(n + 1));
  console.log(`\n✅ ${path.resolve(out)}`);
}

// ---------- main
const o = parseArgs(process.argv.slice(2));
const cmd = o._[0];
const CMDS = { init, check, reference, cuts, sheet, frames, colors, example, snap, render };
const FLAGS = { init: [], check: ['fix'], reference: ['from', 'seconds'], cuts: ['threshold'], sheet: ['from', 'to', 'fps'], frames: ['at'],
  colors: ['from', 'to'], example: ['seconds', 'shape', 'fresh'], snap: ['at'], render: ['more'] };
if (!CMDS[cmd]) {
  console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 17).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exit(cmd ? 1 : 0);
}
for (const k of Object.keys(o)) if (k !== '_' && !FLAGS[cmd].includes(k))
  die(`--${k} is not an option of "${cmd}". ${FLAGS[cmd].length ? 'It takes: ' + FLAGS[cmd].map((f) => '--' + f).join(', ') : 'It takes no options'}.`);
// the copy of this tool inside a style project works from any folder: it runs in its own project
if (cmd !== 'init' && cmd !== 'check' && fs.existsSync(path.join(KIT, 'template.html')) && fs.existsSync(path.join(KIT, 'reference'))) process.chdir(KIT);
CMDS[cmd](o);
