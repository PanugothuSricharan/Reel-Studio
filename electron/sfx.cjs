// Sound effects from Openverse (openly licensed, mostly Freesound): find the moments in the edit that want a sound,
// pick the best-fitting effect for each, download it and place it on an "SFX" track.
// Used by the app (IPC in main.cjs) and by Claude as a command line tool (one call, short output = few tokens):
//   node sfx.cjs cues   <project.reelproj> [--cuts]                 list the moments that want a sound
//   node sfx.cjs auto   <project.reelproj> [--cuts] [--soft|--strong] [--no-titles] [--no-transitions] [--no-anims]
//   node sfx.cjs search "<words>" [kind]                             top 5: id | seconds | licence | title
//   node sfx.cjs add    <project.reelproj> <seconds> "<words>|id:<id>" [kind] [volume]
const fs = require('fs'), path = require('path'), crypto = require('crypto'), { execFileSync } = require('child_process');

const API = 'https://api.openverse.org/v1/audio/';
const UA = 'ReelStudio/1.0 (desktop video editor)';
/** What to look for at each kind of moment: search words, usable length (s), loudness, and how early it starts
 *  (lead: a whoosh peaks at the cut, so it starts a little before; 'end' = it builds up and ends on the moment). */
const KINDS = {
  whoosh: { q: ['whoosh', 'swoosh'], min: 0.3, max: 1.6, ideal: 0.8, vol: 0.5, lead: 0.3 },
  swish: { q: ['transition swoosh', 'fast whoosh'], min: 0.15, max: 0.9, ideal: 0.45, vol: 0.28, lead: 0.12 },
  pop: { q: ['pop', 'ui pop'], min: 0.05, max: 0.7, ideal: 0.25, vol: 0.35, lead: 0 },
  click: { q: ['click', 'ui click'], min: 0.03, max: 0.5, ideal: 0.15, vol: 0.3, lead: 0 },
  impact: { q: ['impact hit', 'cinematic hit'], min: 0.3, max: 2.5, ideal: 1.2, vol: 0.45, lead: 0 },
  riser: { q: ['riser', 'swell'], min: 1, max: 5, ideal: 2.5, vol: 0.35, lead: 'end' },
};
const LEVEL = { soft: 0.6, normal: 1, strong: 1.4 };
const SOFT_TR = new Set(['dissolve', 'fadeBlack', 'fadeWhite', 'blur']);  // gentle transitions get a quieter sound
const uid = () => Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
const end = (s) => s.start + s.duration;
const fileUrl = (p) => `media://local/${encodeURIComponent(p.replace(/\\/g, '/'))}`;
const defaultCache = () => path.join(process.env.APPDATA || path.join(require('os').homedir(), '.config'), 'Reel Studio', 'sfx');

// ---------- Openverse ----------
/** Search Openverse (results cached 7 days; anonymous limit is 1000 a day). Only licences that allow commercial use. */
async function search(q, cacheDir = defaultCache()) {
  const dir = path.join(cacheDir, 'search');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, crypto.createHash('sha1').update(q.toLowerCase()).digest('hex').slice(0, 16) + '.json');
  try { if (Date.now() - fs.statSync(f).mtimeMs < 7 * 864e5) return JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
  const r = await fetch(`${API}?q=${encodeURIComponent(q)}&license_type=commercial&page_size=20`, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(r.status === 429 ? 'Openverse limit reached, try again later' : `Openverse ${r.status}`);
  const j = await r.json();
  const list = (j.results || []).filter((x) => x.url && x.duration > 0).map((x) => ({
    id: x.id, title: String(x.title || 'Sound').slice(0, 80), url: x.url, dur: x.duration / 1000,
    license: `${x.license}${x.license_version ? ' ' + x.license_version : ''}`, cc0: x.license === 'cc0' || x.license === 'pdm',
    credit: x.attribution || `"${x.title}" by ${x.creator || 'unknown'} (${x.license})`, ext: (x.filetype || 'mp3').replace(/[^a-z0-9]/gi, '') || 'mp3',
  }));
  fs.writeFileSync(f, JSON.stringify(list));
  return list;
}
/** Best matches for a kind of moment: right length first, then free of credit (CC0), then closest to the ideal length. */
function rank(list, kind) {
  const k = KINDS[kind] || KINDS.whoosh;
  const score = (x) => (x.dur < k.min ? 3 + (k.min - x.dur) : x.dur > k.max * 3 ? 3 + x.dur / k.max : x.dur > k.max ? 1 : 0)
    + (x.cc0 ? 0 : 0.6) + Math.abs(Math.min(x.dur, k.max) - k.ideal) / k.ideal * 0.5
    + (k.q.some((q) => q.split(' ').some((w) => x.title.toLowerCase().includes(w))) ? 0 : 0.7)   // title says what it is
    + (/sword|gun|scream|voice|music|loop|ambien/i.test(x.title) ? 1.5 : 0);                     // not a clean editing sound
  return [...list].sort((a, b) => score(a) - score(b));
}
async function download(item, cacheDir = defaultCache()) {
  const dir = path.join(cacheDir, 'files');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${item.id}.${item.ext}`);
  if (fs.existsSync(f) && fs.statSync(f).size > 0) return f;
  const r = await fetch(item.url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(`Download failed (${r.status})`);
  fs.writeFileSync(f + '.part', Buffer.from(await r.arrayBuffer()));
  fs.renameSync(f + '.part', f);
  return f;
}
function probeDur(file, ffprobe = 'ffprobe') {
  try { return parseFloat(execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { windowsHide: true }).toString()) || 0; } catch { return 0; }
}

// ---------- moments in the edit ----------
/** Moments that want a sound: transitions, titles appearing, clips flying/zooming in, and (optional) plain cuts. */
function cues(p, o = {}) {
  const out = [];
  const add = (t, kind, why, level = 1) => out.push({ t: Math.max(0, t), kind, why, level });
  const vids = p.tracks.filter((t) => t.kind === 'video');
  const main = vids[vids.length - 1];
  if (main) {
    let lastCut = -9;
    for (const s of main.segments.slice(1)) {
      const tr = s.transitionIn && s.transitionIn.type !== 'none' ? s.transitionIn.type : null;
      if (tr && o.transitions !== false) add(s.start, SOFT_TR.has(tr) ? 'swish' : 'whoosh', `transition ${tr}`, SOFT_TR.has(tr) ? 0.8 : 1);
      else if (o.cuts && s.start - lastCut >= 2.5) { add(s.start, 'swish', 'cut', 0.8); lastCut = s.start; }
    }
  }
  for (const t of p.tracks) for (const s of t.segments) {
    if (s.disabled) continue;
    const a = s.animIn && s.animIn.type;
    if (s.kind === 'text') {
      if (s.words && s.words.length) continue;                       // captions: far too many, never get a sound
      if (o.titles !== false) add(s.start, a === 'typewriter' ? 'click' : 'pop', 'title', a && a !== 'none' ? 1 : 0.8);
    } else if ((s.kind === 'video' || s.kind === 'image') && o.anims !== false && a && a !== 'none' && a !== 'fade') {
      add(s.start, a === 'pop' ? 'pop' : 'whoosh', `clip ${a}`, a.startsWith('zoom') ? 1.1 : 1);
    }
  }
  // one sound per moment, and none where the SFX track already has one
  const have = p.tracks.filter((t) => t.kind === 'audio' && /sfx/i.test(t.name)).flatMap((t) => t.segments.map((s) => s.sfxAt ?? s.start));
  out.sort((a, b) => a.t - b.t);
  return out.filter((c, i) => !(i > 0 && c.t - out[i - 1].t < 0.35) && !have.some((h) => Math.abs(h - c.t) < 0.3));
}

// ---------- putting sounds on the timeline ----------
function sfxTrack(p) {
  let t = p.tracks.find((x) => x.kind === 'audio' && /^sfx/i.test(x.name));
  if (!t) { t = { id: uid(), kind: 'audio', name: 'SFX', segments: [], muted: false, hidden: false, locked: false }; p.tracks.push(t); }
  return t;
}
function place(p, { t, kind, level = 1, file, item, dur, vol, cacheLevel = 1 }) {
  const k = KINDS[kind] || KINDS.whoosh;
  let m = p.materials.find((x) => x.path === file);
  if (!m) {
    m = { id: uid(), kind: 'audio', name: `SFX · ${item.title}`, path: file, url: fileUrl(file), duration: dur, width: 0, height: 0, fps: 0, hasAudio: true, imported: Date.now(), credit: item.cc0 ? undefined : item.credit };
    p.materials.push(m);
  }
  const len = Math.max(0.05, Math.min(dur, k.max));
  const start = Math.max(0, k.lead === 'end' ? t - len : t - Math.min(k.lead, len / 2));
  const tr = sfxTrack(p);
  // never overlap on the SFX track: shorten the sound before, or skip if there is no room
  const prev = tr.segments.filter((s) => s.start <= start).sort((a, b) => b.start - a.start)[0];
  if (prev && end(prev) > start) prev.duration = Math.max(0.05, start - prev.start);
  const next = tr.segments.filter((s) => s.start > start).sort((a, b) => a.start - b.start)[0];
  const d = next ? Math.min(len, next.start - start) : len;
  if (d < 0.05) return null;
  const seg = {
    id: uid(), kind: 'audio', materialId: m.id, start, duration: d, srcStart: 0, speed: 1,
    volume: +(vol ?? Math.min(1, k.vol * level * cacheLevel)).toFixed(3), muted: false, fadeIn: 0, fadeOut: +Math.min(0.15, d / 3).toFixed(3),
    transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 }, flipH: false, flipV: false, blend: 'normal',
    adjust: Object.fromEntries(['exposure', 'brightness', 'contrast', 'saturation', 'vibrance', 'temperature', 'tint', 'highlights', 'shadows', 'whites', 'blacks', 'fade', 'sharpen', 'vignette', 'grain'].map((x) => [x, 0])),
    chroma: { enabled: false, color: [0, 1, 0], intensity: 0.5, shadow: 0, spill: 0.5 }, keyframes: [],
    animIn: { type: 'none', duration: 0.4 }, animOut: { type: 'none', duration: 0.4 }, transitionIn: { type: 'none', duration: 0.5 },
    name: item.title, sfxAt: t,
  };
  tr.segments.push(seg);
  tr.segments.sort((a, b) => a.start - b.start);
  return seg;
}
/** Find sounds for every moment and put them on the SFX track. Returns what was added (short) and the credits needed. */
async function auto(p, o = {}, env = {}) {
  const cacheDir = env.cacheDir || defaultCache(), ffprobe = env.ffprobe || 'ffprobe';
  const list = cues(p, o);
  const lvl = LEVEL[o.level] ?? 1;
  const used = new Map(), lists = new Map(), added = [];
  for (const c of list) {
    const k = KINDS[c.kind];
    if (!lists.has(c.kind)) { let all = []; for (const q of k.q) { try { all = all.concat(await search(q, cacheDir)); } catch (e) { if (!all.length && q === k.q[k.q.length - 1]) throw e; } } lists.set(c.kind, rank([...new Map(all.map((x) => [x.id, x])).values()], c.kind).slice(0, 4)); }
    const top = lists.get(c.kind);
    if (!top.length) continue;
    const n = used.get(c.kind) || 0; used.set(c.kind, n + 1);
    const item = top[n % Math.min(3, top.length)];                    // a little variety: rotate through the best 3
    const file = await download(item, cacheDir);
    const seg = place(p, { ...c, file, item, dur: probeDur(file, ffprobe) || item.dur, cacheLevel: lvl });
    if (seg) added.push({ t: +c.t.toFixed(2), kind: c.kind, why: c.why, title: item.title, license: item.license, credit: item.cc0 ? null : item.credit });
  }
  return { added, credits: [...new Set(added.map((a) => a.credit).filter(Boolean))] };
}
async function addOne(p, t, what, kind = 'whoosh', vol, env = {}) {
  const cacheDir = env.cacheDir || defaultCache();
  const list = what.startsWith('id:') ? [] : rank(await search(what, cacheDir), kind);
  const item = what.startsWith('id:') ? Object.values(readAllCached(cacheDir)).find((x) => x.id.startsWith(what.slice(3))) : list[0];
  if (!item) throw new Error('No sound found for: ' + what);
  const file = await download(item, cacheDir);
  return { seg: place(p, { t, kind, file, item, dur: probeDur(file, env.ffprobe) || item.dur, vol }), item };
}
function readAllCached(cacheDir) {
  const out = {};
  try { for (const f of fs.readdirSync(path.join(cacheDir, 'search'))) for (const x of JSON.parse(fs.readFileSync(path.join(cacheDir, 'search', f), 'utf8'))) out[x.id] = x; } catch {}
  return out;
}

module.exports = { KINDS, search, rank, download, cues, auto, addOne, probeDur };

// ---------- command line (for Claude: one call, compact output) ----------
if (require.main === module) {
  const [cmd, a1, a2, a3, a4] = process.argv.slice(2);
  const flags = new Set(process.argv.slice(2).filter((x) => x.startsWith('--')));
  const o = { cuts: flags.has('--cuts'), level: flags.has('--soft') ? 'soft' : flags.has('--strong') ? 'strong' : 'normal', titles: !flags.has('--no-titles'), transitions: !flags.has('--no-transitions'), anims: !flags.has('--no-anims') };
  const load = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  const save = (f, p) => fs.writeFileSync(f, JSON.stringify(p, null, 1));
  (async () => {
    if (cmd === 'cues') { const c = cues(load(a1), o); console.log(c.length ? c.map((x) => `${x.t.toFixed(2)} ${x.kind} (${x.why})`).join('\n') : 'no moments found (try --cuts)'); }
    else if (cmd === 'auto') {
      const p = load(a1); const r = await auto(p, o); save(a1, p);
      console.log(r.added.length ? r.added.map((x) => `${x.t} ${x.kind} "${x.title}" ${x.license}`).join('\n') : 'nothing added (no moments found; try --cuts)');
      if (r.credits.length) console.log('CREDITS NEEDED (CC BY):\n' + r.credits.join('\n'));
    } else if (cmd === 'search') { const l = rank(await search(a1), a2 || 'whoosh').slice(0, 5); console.log(l.map((x) => `id:${x.id.slice(0, 8)} | ${x.dur.toFixed(2)}s | ${x.license} | ${x.title}`).join('\n') || 'no results'); }
    else if (cmd === 'add') { const p = load(a1); const r = await addOne(p, parseFloat(a2), a3, a4 || 'whoosh', process.argv[7] ? parseFloat(process.argv[7]) : undefined); save(a1, p); console.log(r.seg ? `added "${r.item.title}" at ${r.seg.start.toFixed(2)}s (${r.seg.duration.toFixed(2)}s, ${r.item.license})` : 'no room on the SFX track there'); }
    else console.log('usage: cues|auto|search|add (see top of sfx.cjs)');
  })().catch((e) => { console.error('error: ' + e.message); process.exit(1); });
}
