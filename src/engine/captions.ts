import { bridge } from '../api';
import { useStore } from '../model/store';
import { defaultTextStyle, newSegment, newTrack } from '../model/defaults';
import { material, srcLength } from '../model/ops';
import type { Material, TextStyle } from '../model/types';
import { alignWords } from './align';
import { drawText } from './textRender';
import { looksLikeMusic } from '../ui/roughCutRun';

/** A gap (s) between one caption's last word and the next caption that still counts as the same flow of talk. */
const HOLD = 1.0;
const cache = new Map<string, { text: string; start: number; end: number }[]>();

interface Word { text: string; start: number; end: number } // timeline seconds

/** Words Whisper does not know and writes as something else: "FPV" comes out as "FB", "FBE", "FP" or "FPE". */
const FIXES: [RegExp, string][] = [[/^F(?:B|BE|P|PE|PB|BV)$/, 'FPV']];
function fixWord(t: string) {
  const m = t.match(/^(.*?)([.,!?;:]*)$/)!;
  for (const [re, to] of FIXES) if (re.test(m[1])) return to + m[2];
  return t;
}

/** Transcribe every clip's audio with local Whisper and lay captions on a new text track. */
export async function autoCaptions(style: Partial<TextStyle>, language = 'auto', maxWords = 4) {
  try { return await runCaptions(style, language, maxWords); } finally { useStore.getState().setBusy(null); }
}

async function runCaptions(style: Partial<TextStyle>, language: string, maxWords: number) {
  if (!bridge) throw new Error('Auto captions need the desktop app');
  const st = useStore.getState();
  const p = st.project;
  const words: Word[] = [];
  // every voice that is heard: clips' own sound, their split-off / cleaned voice, and voice-overs on audio tracks.
  // Songs and sound effects are left out (Whisper writes made-up words for music): library sounds and files named
  // like music now, and clips that turn out to sound like music once they have been listened to (below).
  const heard = p.tracks.filter((t) => (t.kind === 'video' || t.kind === 'audio') && !t.muted)
    .flatMap((t) => t.segments).filter((s) => { const m = material(p, s.materialId); return m && m.hasAudio && m.path && !s.muted && !s.disabled; });
  const split = new Set(heard.filter((s) => s.kind === 'audio' && s.linkedVideoId).map((s) => s.linkedVideoId));
  let sources = heard.filter((s) => {
    if (s.kind === 'video') return !split.has(s.id); // its sound is already on an audio track: listen there, once
    if (s.linkedVideoId) return true;
    const m = material(p, s.materialId)!;
    return !m.credit && !/(song|music|bgm|beat|instrumental|soundtrack|remix|lofi|lo-fi|sfx|whoosh)/i.test(m.name);
  });
  if (!sources.length) throw new Error('No clip with a voice on the timeline');

  // each file is listened to once (shared with the rough cut's cache): loudness every 10 ms + Whisper's word moments,
  // then each word gets the time its sound really starts and stops (alignWords)
  const byMat = new Map<string, { m: Material; lo: number; hi: number }>();
  for (const s of sources) {
    const m = material(p, s.materialId)!;
    const e = byMat.get(m.id) ?? { m, lo: Infinity, hi: 0 };
    e.lo = Math.min(e.lo, s.srcStart); e.hi = Math.max(e.hi, s.srcStart + srcLength(s));
    byMat.set(m.id, e);
  }
  let n = 0, label = '', runId = '';
  const off = bridge.onRoughcutProgress((r) => { if (r.id === runId) st.setBusy(`${label} ${Math.round(r.pct * 100)}%`); });
  try {
    for (const { m, lo, hi } of byMat.values()) {
      const key = `${m.path}|${language}`;
      if (cache.has(key)) continue;
      // most of the file is used (usual after a rough cut): listen to all of it, the same range the rough cut used
      const whole = hi - lo > 0.5 * m.duration;
      const from = whole ? 0 : Math.max(0, lo - 0.5), to = whole ? m.duration + 0.5 : hi + 0.5;
      label = `Listening to ${m.name} (${++n}/${byMat.size})…`; runId = `cap-${m.id}-${Date.now()}`;
      st.setBusy(label);
      const a = await bridge.roughcutAnalyze({ file: m.path, from, to, id: runId, lang: language === 'auto' ? 'auto' : language });
      cache.set(key, alignWords(a));
    }
  } finally { off(); }
  // a separate audio clip that sounds like music (hardly any words for its length) is not a voice-over
  const own = new Set(sources.filter((s) => s.kind === 'video' || s.linkedVideoId).map((s) => s.materialId));
  sources = sources.filter((s) => {
    if (own.has(s.materialId)) return true;
    const m = material(p, s.materialId)!, e = byMat.get(m.id)!;
    return !looksLikeMusic({ words: cache.get(`${m.path}|${language}`)! }, m, e.lo, e.hi);
  });

  for (const s of sources) {
    const m = material(p, s.materialId)!;
    const srcEnd = s.srcStart + srcLength(s);
    const rate = srcLength(s) / Math.max(1e-6, s.duration); // average speed (exact unless curve speed)
    for (const w of cache.get(`${m.path}|${language}`)!) {
      // a word belongs to the piece where it ends (Whisper's word ends are reliable, its starts are not: a word
      // after a long silence can "start" seconds early). A word cut in half by the rough cut is shown once.
      const e = w.end - 0.03;
      if (e < s.srcStart || e >= srcEnd || !w.text.trim()) continue;
      const a0 = Math.max(w.start, s.srcStart), a1 = Math.min(w.end, srcEnd);
      words.push({ text: fixWord(w.text.trim()), start: s.start + (a0 - s.srcStart) / rate, end: s.start + (a1 - s.srcStart) / rate });
    }
  }
  words.sort((a, b) => a.start - b.start);
  if (!words.length) throw new Error('No speech found');

  // group into readable chunks that never mix two sentences: split the talk at sentence ends and pauses, then
  // cut each sentence into even pieces of about maxWords words (3 + 2, not 4 + 1), preferring a break after a comma
  const phrases: Word[][] = [];
  let cur: Word[] = [];
  words.forEach((w, i) => {
    cur.push(w);
    const next = words[i + 1];
    if (!next || /[.!?।]$/.test(w.text) || next.start - w.end > 0.6) { phrases.push(cur); cur = []; }
  });
  const chunks: Word[][] = [];
  for (const ph of phrases) {
    const n = ph.length, k = Math.max(1, Math.ceil(n / (maxWords + 1)), Math.round(n / maxWords));
    let from = 0;
    for (let j = 1; j <= k; j++) {
      let to = j === k ? n : Math.round((n * j) / k);
      // a comma one word either side is a better place to break
      if (j < k) for (const d of [0, -1, 1]) if (to + d > from + 1 && to + d < n && /,$/.test(ph[to + d - 1].text)) { to += d; break; }
      let piece = ph.slice(from, to);
      // too long to read at once (long words): halve it
      if (piece.length > 2 && piece.map((x) => x.text).join(' ').length > 30) { const h = Math.ceil(piece.length / 2); chunks.push(piece.slice(0, h)); piece = piece.slice(h); }
      chunks.push(piece); from = to;
    }
  }
  // a lone word (a one-word sentence, or the end of the talk) joins the caption before it when that is close by
  for (let i = chunks.length - 1; i > 0; i--) {
    const c = chunks[i], prev = chunks[i - 1];
    if (c.length === 1 && c[0].start - prev[prev.length - 1].end < 1.2 && prev.length <= maxWords) { prev.push(...c); chunks.splice(i, 1); }
  }

  // place each caption so the bottom of its letters sits at the brand kit's line (y 1248 of 1920), centred
  await document.fonts.ready.catch(() => {});
  const ys = chunks.map((c) => captionY({ ...defaultTextStyle(c.map((w) => w.text).join(' ')), ...style } as TextStyle, p.width, p.height));
  st.update((proj) => {
    const track = newTrack('text', 'Captions');
    chunks.forEach((c, i) => {
      const start = c[0].start;
      const nextStart = chunks[i + 1]?.[0].start ?? Infinity;
      // the screen never goes blank while someone is talking: when the next caption follows within a breath
      // (HOLD), this one stays until it starts. Only a real pause (or the end) takes it away, a little after its last word.
      const lastEnd = c[c.length - 1].end;
      const end = nextStart - lastEnd <= HOLD ? nextStart : Math.min(nextStart, Math.max(start + 0.2, lastEnd + 0.35));
      track.segments.push(newSegment('text', {
        name: 'Caption', start, duration: end - start,
        text: { ...defaultTextStyle(c.map((w) => w.text).join(' ')), ...style },
        words: c.map((w) => ({ text: w.text, start: w.start - start, end: w.end - start })),
        transform: { x: 0, y: ys[i], scale: 1, rotation: 0, opacity: 1 },
      }));
    });
    proj.tracks.unshift(track);
  });
  return chunks.length;
}

/** Brand kit: a caption's bottom edge is at y 1248 in a 1080x1920 frame. */
const CAPTION_BOTTOM = 1248 / 1920;
const probe = typeof document !== 'undefined' ? document.createElement('canvas') : null;

/** transform.y that puts the bottom of this caption's letters on the caption line (measured from the real drawing). */
export function captionY(t: TextStyle, pw: number, ph: number): number {
  if (!probe) return 0.25;
  const n = t.text.split(/\s+/).filter(Boolean).length;
  const anim = t.wordAnim && t.wordAnim !== 'none';
  drawText(probe, t, pw, 1, -1, 1, anim ? new Array(n).fill(1) : null);
  const { width: W, height: H } = probe;
  if (!W || !H) return 0.25;
  const d = probe.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, W, H).data;
  let b = H - 1;
  scan: for (; b > 0; b--) for (let x = 0; x < W; x++) if (d[(b * W + x) * 4 + 3] > 200) break scan;
  const cy = CAPTION_BOTTOM * ph - (b + 1) + H / 2; // centre of the drawing, in project pixels
  return +(cy / ph - 0.5).toFixed(4);
}
