import { bridge } from '../api';
import { useStore, type RoughCutView } from '../model/store';
import { mainTrack, material, projectDuration, rippleDeleteRange, segEnd } from '../model/ops';
import type { Segment } from '../model/types';
import { DEFAULT_ROUGH_CUT, planRoughCut, type RoughCutOptions } from '../engine/roughcut';

const S = useStore.getState;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let stopFlag = false;
/** Stop the rough cut: nothing is changed (a cut in progress is taken back). */
export function stopRoughCut() { stopFlag = true; void bridge?.roughcutCancel(); }

export function roughCutOptions(): RoughCutOptions {
  try { return { ...DEFAULT_ROUGH_CUT, ...JSON.parse(localStorage.getItem('rs-roughcut2') ?? '{}') }; } catch { return DEFAULT_ROUGH_CUT; }
}
export function saveRoughCutOptions(o: RoughCutOptions) { localStorage.setItem('rs-roughcut2', JSON.stringify(o)); }

const view = (patch: Partial<RoughCutView>) => { const v = S().roughCut; if (v) S().set({ roughCut: { ...v, ...patch } }); };

/** Move the scan line smoothly to `to` (timeline seconds) at `speed` timeline seconds per second. */
async function scanTo(to: number, speed: number) {
  const from = S().roughCut?.scan ?? 0;
  const ms = Math.min(4000, (Math.abs(to - from) / speed) * 1000);
  const t0 = performance.now();
  while (!stopFlag) {
    const k = Math.min(1, (performance.now() - t0) / Math.max(1, ms));
    view({ scan: from + (to - from) * k });
    if (k >= 1) break;
    await new Promise((r) => requestAnimationFrame(r));
  }
}

/**
 * The automatic rough cut, shown live on the timeline:
 * 1. listening: a scan line runs along the main-track clips while each is analysed, and the parts to cut
 *    appear behind it (pauses grey, retakes orange with their words, filler sounds yellow);
 * 2. cutting: the scan line runs from 0 s to the end; at each part it flashes red, the part is cut out and
 *    everything after slides left to close the gap.
 * The whole cut is one undo step (Ctrl+Z). Selected clips only, if any main-track clips are selected.
 */
export async function runRoughCut(opts: RoughCutOptions = roughCutOptions()) {
  const st = S();
  if (st.roughCut || !bridge) return;
  const p = st.project, main = mainTrack(p);
  const usable = (s: Segment) => { const m = material(p, s.materialId); return !!m && !!m.path && (m.kind === 'video' || m.kind === 'audio') && m.hasAudio && !s.disabled && !(s.speedCurve && s.speedCurve.length > 1); };
  // the talking: main-track clips plus voice-overs on audio tracks (songs are recognised by their sound and left
  // alone, below). Selected clips only, if any talking clips are selected.
  const onAudio = new Set<string>();
  for (const t of p.tracks) if (t.kind === 'audio' && !t.muted) for (const s of t.segments) if (usable(s) && !s.muted && !s.linkedVideoId) onAudio.add(s.id);
  const all = [...(main ? main.segments.filter(usable) : []), ...p.tracks.flatMap((t) => t.segments).filter((s) => onAudio.has(s.id))];
  let targets = all;
  const picked = all.filter((s) => st.selection.includes(s.id));
  if (picked.length) targets = picked;
  if (!targets.length) { st.notify('Rough cut works on your talking clips: put your raw footage on the main track or your voice-over on an audio track'); return; }
  targets = [...targets].sort((a, b) => a.start - b.start);

  stopFlag = false;
  st.setPlaying(false);
  S().set({ roughCut: { phase: 'listening', scan: targets[0].start, label: 'Listening…', marks: [] } });
  const marks: RoughCutView['marks'] = [];
  let skippedSongs = 0;
  const fps = p.fps || 30, fr = (t: number) => Math.round(t * fps) / fps;
  type Active = { seg: Segment; id: string; k: number };
  let active = null as Active | null;
  // the scan line follows the real analysis progress of the clip being listened to
  const off = bridge.onRoughcutProgress((r) => { if (active && r.id === active.id) active.k = Math.max(active.k, r.pct); });
  let anim = true;
  void (async () => {
    while (anim && !stopFlag) {
      const v = S().roughCut;
      if (v && active) {
        const target = active.seg.start + active.seg.duration * active.k;
        view({ scan: v.scan + (target - v.scan) * 0.15 });
      }
      await new Promise((r) => requestAnimationFrame(r));
    }
  })();

  try {
    for (let i = 0; i < targets.length && !stopFlag; i++) {
      const seg = targets[i], m = material(p, seg.materialId)!;
      const srcEnd = seg.srcStart + seg.duration * seg.speed;
      active = { seg, id: `${seg.id}-${Date.now()}`, k: 0 };
      view({ label: `Listening… clip ${i + 1} of ${targets.length}` });
      let a;
      try { a = await bridge.roughcutAnalyze({ file: m.path, from: Math.max(0, seg.srcStart - 0.5), to: srcEnd + 0.5, id: active.id }); }
      catch (e) { if (stopFlag) break; throw e; }
      active.k = 1;
      // a clip on an audio track that sounds like music (no breaths between words) is a song, not a voice-over
      if (onAudio.has(seg.id) && !picked.includes(seg) && looksLikeMusic(a, m, seg.srcStart, srcEnd)) { skippedSongs++; continue; }
      const rem = planRoughCut(a, seg.srcStart, srcEnd, opts);
      for (const r of rem) {
        const t0 = fr(Math.max(seg.start, seg.start + (r.from - seg.srcStart) / seg.speed));
        const t1 = fr(Math.min(segEnd(seg), seg.start + (r.to - seg.srcStart) / seg.speed));
        if (t1 - t0 >= 1 / fps) marks.push({ id: `${seg.id}-${t0}`, t0, t1, kind: r.kind, text: r.text });
      }
      view({ marks: [...marks] });
      await wait(150);
    }
    anim = false;
    off();
    if (stopFlag) { S().set({ roughCut: null }); S().notify('Rough cut stopped: nothing was changed'); return; }
    if (!marks.length) { S().set({ roughCut: null }); S().notify(skippedSongs && skippedSongs === targets.length ? 'Rough cut: these clips sound like music, so nothing was cut (select a voice-over clip to cut it anyway)' : 'Rough cut: no long pauses or retakes found'); return; }

    // ---- cutting pass ----
    const before = projectDuration(S().project);
    const counts = { pause: 0, retake: 0, filler: 0, ends: 0 };
    marks.sort((x, y) => x.t0 - y.t0);
    const speed = Math.max(4, before / 7);                       // the whole pass takes about 7 s of scanning
    const cutMs = Math.max(110, Math.min(420, 7000 / marks.length)); // plus a short beat per cut
    await wait(500);
    view({ phase: 'cutting', label: 'Cutting…', scan: 0 });
    S().begin();
    let left = [...marks];
    while (left.length && !stopFlag) {
      const mk = left[0];
      await scanTo(mk.t0, speed);
      if (stopFlag) break;
      left = left.map((x) => (x === mk ? { ...x, cutting: true } : x));
      view({ marks: left, label: `Cutting ${labelOf(mk.kind)}…` });
      await wait(cutMs * 0.45);
      const d = mk.t1 - mk.t0;
      S().live((q) => rippleDeleteRange(q, mk.t0, mk.t1));
      counts[mk.kind]++;
      left = left.slice(1).map((x) => ({ ...x, t0: x.t0 - d, t1: x.t1 - d }));
      view({ marks: left });
      await wait(cutMs * 0.55);
    }
    if (stopFlag) { S().cancel(); S().set({ roughCut: null }); S().notify('Rough cut stopped: nothing was changed'); return; }
    await scanTo(projectDuration(S().project), speed);
    S().end();
    const after = projectDuration(S().project);
    S().set({ roughCut: null });
    const parts = [counts.pause && `${counts.pause} pauses`, counts.retake && `${counts.retake} retakes`, counts.filler && `${counts.filler} filler sounds`, counts.ends && 'quiet start/end'].filter(Boolean).join(', ');
    S().notify(`Rough cut: cut ${parts} · ${fmt(before)} → ${fmt(after)} · Ctrl+Z to undo`);
  } catch (e) {
    anim = false; off();
    if (S().tx) S().cancel();
    S().set({ roughCut: null });
    S().notify(`Rough cut failed: ${(e as Error).message}`);
  }
}

/**
 * A clip on an audio track is a song (left alone) rather than a voice-over when: it came from the sound library
 * (has a credit), its name says so, Whisper hears it as music ("[Music]", ♪), or there is hardly any talking in it.
 */
export function looksLikeMusic(a: { words: { text: string; start: number; end: number }[] }, m: { name: string; credit?: string }, from: number, to: number) {
  if (m.credit) return true;
  if (/\b(song|music|bgm|beat|instrumental|soundtrack|remix|lofi|lo-fi)\b/i.test(m.name)) return true;
  const ws = a.words.filter((w) => w.end > from && w.start < to);
  const marks = ws.filter((w) => /music|♪|\[|\(/i.test(w.text)).length;
  if (marks >= 2 && marks >= ws.length * 0.1) return true;
  return ws.length - marks < Math.max(3, (to - from) * 0.6); // a voice-over says well over 1 word a second
}

const labelOf = (k: string) => (k === 'retake' ? 'retake' : k === 'filler' ? 'filler sound' : k === 'ends' ? 'quiet part' : 'pause');
const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

