/**
 * Rough cut planner: from a clip's loudness (per 10 ms) and its words, the parts to cut out:
 * long pauses (shortened to a short natural gap), retakes (an attempt the speaker started again: the LAST
 * take is kept), filler sounds (um, uh) and the quiet start / end of the recording.
 * Clips with almost no speech (B-roll) are left alone.
 */
export interface Word { text: string; start: number; end: number }
export interface Analysis { from: number; to: number; step: number; db: number[]; words: Word[] }
export interface RoughCutOptions {
  pauses: boolean; maxPause: number; keepPause: number;
  retakes: boolean; fillers: boolean; ends: boolean;
}
// pauses over 0.25 s trimmed to 0.12 s (the brand kit's reel pace)
export const DEFAULT_ROUGH_CUT: RoughCutOptions = { pauses: true, maxPause: 0.25, keepPause: 0.12, retakes: true, fillers: true, ends: true };
export type CutKind = 'pause' | 'retake' | 'filler' | 'ends';
/** A part to cut out, in file time (seconds). */
export interface Removal { from: number; to: number; kind: CutKind; text?: string }

const FILLER = /^(u+m+|u+h+m*|h+m+|a+h+|e+r+m*|mm+)$/;
// words a restart often begins with ("So the first mistake…" = "The first mistake…")
const LEAD = new Set(['so', 'and', 'but', 'like', 'basically', 'okay', 'ok', 'now', 'then', 'yeah', 'actually']);
const KEEP_DOUBLE = new Set(['very', 'really', 'so', 'bye', 'no', 'yes', 'ha', 'go', 'that', 'had']);
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

export function planRoughCut(a: Analysis, rangeFrom: number, rangeTo: number, o: RoughCutOptions = DEFAULT_ROUGH_CUT): Removal[] {
  const idx = (t: number) => Math.max(0, Math.min(a.db.length - 1, Math.round((t - a.from) / a.step)));
  const r0 = Math.max(rangeFrom, a.from), r1 = Math.min(rangeTo, a.from + a.db.length * a.step);
  if (r1 - r0 < 0.5) return [];

  // speech threshold from this recording: a bit above the room noise, well below the voice
  const vals = a.db.slice(idx(r0), idx(r1)).slice().sort((x, y) => x - y);
  const pct = (q: number) => vals[Math.min(vals.length - 1, Math.floor(q * vals.length))] ?? -60;
  const thr = Math.max(-50, Math.min(floorClamp(pct(0.1) + 12), pct(0.9) - 15));
  // 50 ms smoothing so a click doesn't break a pause
  const smooth = (i: number) => {
    let e = 0, n = 0;
    for (let k = i - 2; k <= i + 2; k++) if (k >= 0 && k < a.db.length) { e += 10 ** (a.db[k] / 10); n++; }
    return 10 * Math.log10(e / Math.max(1, n));
  };
  const loudest = (t0: number, t1: number) => { let m = -100; for (let i = idx(t0); i <= idx(t1); i++) m = Math.max(m, a.db[i]); return m; };
  const quietest = (t: number, span = 0.06) => { let best = t, bl = 99; for (let x = t - span; x <= t + span + 1e-9; x += a.step) { const v = smooth(idx(x)); if (v < bl) { bl = v; best = x; } } return best; };

  // real words only (Whisper sometimes "hears" words in silence)
  // (and not sound labels like "*music*" / "[noise]")
  const heard = a.words.filter((w) => w.end > r0 && w.start < r1 && !/^[*[(♪]/.test(w.text.trim()) && norm(w.text) && loudest(w.start, w.end) >= thr);
  // where each word really starts: the sound just before the moment Whisper heard it (in a noisy room the
  // analysis start of a word is often just the end of the word before, seconds earlier)
  const onset = (w: Word) => {
    let i = idx(w.end - 0.05);
    const lim = idx(Math.max(w.start, w.end - 0.7));
    while (i > lim && smooth(i - 1) >= thr) i--;
    return Math.max(w.start, Math.min(w.end - 0.12, a.from + i * a.step));
  };
  const words = heard.map((w) => ({ ...w, start: onset(w) }));
  // B-roll (no talking, or only a few words like a device's voice prompts): leave it alone
  const spoken = words.filter((w) => !FILLER.test(norm(w.text))).length;
  if (spoken < 6 || spoken / (r1 - r0) < 0.8) return [];

  const out: Removal[] = [];
  // where the talking starts and stops: Whisper's first and last word, widened to real voice next to them (its
  // times can drift by seconds, e.g. on WhatsApp voice notes: "So" heard at 4 s while said at 1.3 s)
  const loudRun = (i: number) => { for (let k = i; k < i + 15; k++) if (k >= a.db.length || smooth(k) < thr) return false; return true; };
  let speechFrom = words[0].start, speechTo = words[words.length - 1].end;
  for (let i = idx(r0); i < idx(words[0].end); i++) if (loudRun(i)) { speechFrom = Math.min(speechFrom, a.from + i * a.step); break; }
  { // the last word's sound may go on after Whisper's moment: follow it while it stays loud (up to 1.5 s)
    const lastEnd = speechTo;
    for (let i = idx(lastEnd); i < Math.min(idx(r1), idx(lastEnd + 1.5)); i++) { if (smooth(i) < thr) break; speechTo = a.from + (i + 1) * a.step; }
  }

  // quiet start and end of the recording
  if (o.ends) {
    if (speechFrom - 0.15 - r0 > 0.25) out.push({ from: r0, to: speechFrom - 0.15, kind: 'ends' });
    if (r1 - (speechTo + 0.25) > 0.25) out.push({ from: speechTo + 0.25, to: r1, kind: 'ends' });
  }

  // long pauses: anything quiet for longer than maxPause becomes a keepPause gap. A pause cut never takes a
  // word: Whisper marks the moment it hears each word (the word's end), and that moment, with the sound just
  // before it, is protected even when the word is spoken softly (word starts are not reliable in a noisy room).
  if (o.pauses) {
    const half = o.keepPause / 2;
    const guard = a.words.filter((w) => w.end > r0 && w.start < r1 && !/^[*[(♪]/.test(w.text.trim()) && norm(w.text))
      .map((w) => [Math.max(w.start, w.end - 0.22), w.end + 0.08] as const);
    const addPause = (t0: number, t1: number) => {
      let cur = t0;
      for (const [g0, g1] of guard) {
        if (g1 <= cur || g0 >= t1) continue;
        if (g0 - cur > o.maxPause) out.push({ from: cur + half, to: g0 - half, kind: 'pause' });
        cur = Math.max(cur, g1);
      }
      if (t1 - cur > o.maxPause) out.push({ from: cur + half, to: t1 - half, kind: 'pause' });
    };
    let q0 = -1;
    for (let i = idx(speechFrom); i <= idx(speechTo) + 1; i++) {
      const quiet = i <= idx(speechTo) && smooth(i) < thr;
      if (quiet) { if (q0 < 0) q0 = i; continue; }
      if (q0 >= 0) { addPause(a.from + q0 * a.step, a.from + i * a.step); q0 = -1; }
    }
    // long gaps between words that aren't quiet (a breath, moving the camera, room noise) go too
    // ...but only when the gap really has no voice in it: Whisper's word times can drift by seconds, and a "gap"
    // between drifted words is often the middle of a sentence
    const voiceLevel = (thr + pct(0.9)) / 2;
    const voiced = (t0: number, t1: number) => { let v = 0, n = 0; for (let i = idx(t0); i <= idx(t1); i++, n++) if (smooth(i) >= voiceLevel) v++; return v / Math.max(1, n); };
    for (let k = 0; k + 1 < words.length; k++) {
      const g0 = words[k].end + 0.08, g1 = words[k + 1].start - 0.04;
      if (g1 - g0 > o.maxPause && voiced(g0, g1) < 0.15) addPause(g0, g1);
    }
  }

  // ---- takes: the recording split into sentences; when the speaker starts a sentence (or a whole section)
  // again, everything from the earlier attempt up to the new start goes, however long ago it was (within a few
  // minutes). Only the LAST take of each part stays, so a long recording with many attempts becomes one run.
  type Sentence = { w: Word[]; n: string[]; start: number; end: number; abandoned: boolean };
  const sents: Sentence[] = [];
  for (const w of words) {
    const last = sents.at(-1), lw = last?.w.at(-1);
    if (!last || !lw || w.start - lw.end >= 0.7 || /([.?!…]|\.\.\.|-)["']?$/.test(lw.text)) sents.push({ w: [w], n: [], start: w.start, end: w.end, abandoned: false });
    else { last.w.push(w); last.end = w.end; }
  }
  for (const x of sents) {
    x.n = x.w.map((w) => norm(w.text)).filter((t) => t && !FILLER.test(t));
    x.abandoned = /(\.\.\.|…|-)["']?$/.test(x.w.at(-1)!.text);
  }
  const body = (n: string[]) => { let k = 0; while (k < n.length - 2 && LEAD.has(n[k])) k++; return n.slice(k); };
  /** B says A again: nearly the same sentence, or the same start (a restart). */
  const again = (A: Sentence, B: Sentence) => {
    const a = body(A.n), b = body(B.n);
    if (a.length < 2 || b.length < 2) return false;
    let pre = 0;
    while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
    const l = lcs(a, b), lo = Math.min(a.length, b.length), hi = Math.max(a.length, b.length);
    if (lo >= 3 && l / lo >= 0.75 && l / hi >= 0.5) return true;          // the same sentence, said again
    if (pre >= 4 || (pre >= 3 && (A.abandoned || a.length <= 4))) return true; // started the same way again
    if (A.abandoned && a.length <= 3 && pre >= 2) return true;               // "So the second..." then a restart
    return false;
  };
  const keep = sents.map(() => true);
  if (o.retakes) {
    for (let j = 1; j < sents.length; j++) {
      const B = sents[j];
      if (B.n.length < 2) continue;
      // the EARLIEST kept attempt in reach that B says again (so a chain of tries all goes at once)
      let first = -1;
      for (let i = j - 1; i >= 0 && B.start - sents[i].start <= 240; i--) if (keep[i] && again(sents[i], B)) first = i;
      for (let i = first; i >= 0; i = -1) {
        // an unfinished try at a sentence that was already said in full only counts as a new take if the speaker
        // says it in full again later; otherwise the try itself goes (below) and the full one stays
        if (B.abandoned && !sents[i].abandoned) {
          let later = false;
          for (let k = j + 1; k < sents.length && sents[k].start - B.start <= 240 && !later; k++) later = !sents[k].abandoned && again(sents[i], sents[k]);
          if (!later) break;
        }
        for (let k = i; k < j; k++) keep[k] = false;
        out.push({ from: quietest(sents[i].start - 0.05), to: quietest(B.start - 0.05), kind: 'retake', text: sents.slice(i, j).map((x) => x.w.map((w) => w.text).join(' ')).join(' ') });
        break;
      }
    }
    // sentences left hanging ("So this almost cost around...") that were never finished
    for (let j = 0; j < sents.length; j++) {
      const A = sents[j];
      if (!keep[j] || !A.abandoned) continue;
      const lastOne = j === sents.length - 1; // the recording ends on an unfinished sentence: the take was over
      if (lastOne || body(A.n).length <= 5) {
        keep[j] = false;
        out.push({ from: quietest(A.start - 0.05), to: lastOne ? r1 : quietest(sents[j + 1].start - 0.05), kind: 'retake', text: A.w.map((w) => w.text).join(' ') });
      }
    }
  }

  // restarts inside the flow of speech (no pause needed): the same words started again within a few seconds,
  // e.g. "now we need to follow each... now we need to... now we need to follow each and every instruction".
  // 4+ matching words (or 3 after a short hesitation), and the restart repeats most of what the earlier attempt
  // said. Everything from the earlier attempt to the restart goes.
  if (o.retakes) {
    const W = words.map((w) => ({ w, n: norm(w.text) })).filter((x) => x.n && !FILLER.test(x.n));
    // for each place where speech may restart, the NEAREST earlier attempt that starts the same way
    for (let j = 1; j < W.length; j++) {
      const pauseBefore = W[j].w.start - W[j - 1].w.end;
      for (let i = j - 1; i >= Math.max(0, j - 30); i--) {
        if (W[j].w.start - W[i].w.start > 20) break;
        if (i > 0 && W[i - 1].n === W[j - 1].n) continue; // the same match one word later: not where it starts
        let m = 0;
        while (i + m < j && j + m < W.length && W[i + m].n === W[j + m].n) m++;
        if (!(m >= 4 || (m >= 3 && pauseBefore >= 0.2))) continue;
        // and the restart says most of the earlier attempt again (not just a sentence that starts the same way)
        const attempt = W.slice(i, j).map((x) => x.n), again = W.slice(j, j + attempt.length + 2).map((x) => x.n);
        if (lcs(attempt, again) / attempt.length >= 0.6)
          out.push({ from: quietest(W[i].w.start - 0.05), to: quietest(W[j].w.start - 0.05), kind: 'retake', text: W.slice(i, j).map((x) => x.w.text).join(' ') });
        break;
      }
    }
  }

  // stutters: the same word (or two) said twice in a row: "I I was", "it was it was"
  if (o.retakes) {
    const W = words.map((w) => ({ w, n: norm(w.text) })).filter((x) => x.n && !FILLER.test(x.n));
    for (let k = 0; k + 1 < W.length; k++) {
      for (const len of [2, 1]) {
        if (k + 2 * len > W.length) continue;
        let same = true;
        for (let q = 0; q < len; q++) if (W[k + q].n !== W[k + len + q].n) same = false;
        if (!same || W[k + len].w.start - W[k + len - 1].w.end > 0.8 || /[.?!]$/.test(W[k + len - 1].w.text)) continue;
        if (len === 1 && KEEP_DOUBLE.has(W[k].n)) continue; // "very very", "that that" can be meant
        out.push({ from: quietest(W[k].w.start - 0.04, 0.04), to: quietest(W[k + len].w.start - 0.04, 0.04), kind: 'retake', text: W.slice(k, k + len).map((x) => x.w.text).join(' ') });
        k += len - 1;
        break;
      }
    }
  }

  // filler sounds standing between short pauses
  if (o.fillers) {
    for (let k = 0; k < words.length; k++) {
      const w = words[k];
      if (!FILLER.test(norm(w.text))) continue;
      const before = k ? w.start - words[k - 1].end : 1, after = k < words.length - 1 ? words[k + 1].start - w.end : 1;
      if (before >= 0.08 && after >= 0.08) out.push({ from: quietest(w.start - 0.04, 0.04), to: quietest(w.end + 0.04, 0.04), kind: 'filler', text: w.text });
    }
  }

  // a cut that reaches the end (or start) of the analysed sound takes the rest of the clip with it
  return merge(merge(out, r0, r1, words), r0, r1, words).map((x) => ({ ...x, from: x.from <= r0 + 0.05 ? Math.min(rangeFrom, x.from) : x.from, to: x.to >= r1 - 0.05 ? Math.max(rangeTo, x.to) : x.to }));
}

function floorClamp(x: number) { return Math.min(-30, x); }

/** Longest common subsequence length of two word lists. */
function lcs(a: string[], b: string[]) {
  const d = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = a[i - 1] === b[j - 1] ? d[i - 1][j - 1] + 1 : Math.max(d[i - 1][j], d[i][j - 1]);
  return d[a.length][b.length];
}

/** Sorted, clipped to the range, overlapping parts joined, and no slivers under 0.2 s left between cuts (unless a word is in it). */
function merge(list: Removal[], r0: number, r1: number, words: Word[]): Removal[] {
  const wordIn = (t0: number, t1: number) => words.some((w) => w.end > t0 + 0.02 && w.start < t1 - 0.02);
  const rank: Record<CutKind, number> = { retake: 3, filler: 2, ends: 1, pause: 0 };
  const xs = list.map((x) => ({ ...x, from: Math.max(r0, x.from), to: Math.min(r1, x.to) })).filter((x) => x.to - x.from >= 0.05).sort((x, y) => x.from - y.from);
  const out: Removal[] = [];
  for (const x of xs) {
    const last = out.at(-1);
    // join overlapping parts, and close slivers between cuts: under 0.2 s with no word in it, or under 0.4 s next
    // to a retake (a scrap of a take that was cut)
    const take = (k: CutKind) => k === 'retake' || k === 'ends';
    if (last && (x.from <= last.to || (x.from <= last.to + 0.2 && !wordIn(last.to, x.from)) || (x.from <= last.to + 0.4 && (take(last.kind) || take(x.kind))))) {
      if (x.to > last.to) last.to = x.to;
      if (rank[x.kind] > rank[last.kind]) { last.kind = x.kind; last.text = x.text; }
    } else out.push({ ...x });
  }
  return out;
}
