/**
 * Word timing that follows the voice. Whisper says roughly WHEN each word is heard (one moment per word, near its
 * end) but not where it starts or stops. The sound itself (loudness every 10 ms) does: a word starts where the
 * voice comes back after the word before it (or at the quietest point between the two), and the last word
 * before a pause ends where the voice stops. Used for captions (each word appears as it is spoken).
 */
import type { Analysis, Word } from './roughcut';

/** Measured on speech with known word times: the next word starts this many 10 ms steps after Whisper's moment. */
const SHIFT = 3;
/** A dip has to be this much quieter (dB) than the default point to be used. */
const DIP = 3;

export function alignWords(a: Analysis): Word[] {
  const n = a.db.length;
  if (!n || !a.words.length) return a.words.map((w) => ({ ...w }));
  const idx = (t: number) => Math.max(0, Math.min(n - 1, Math.round((t - a.from) / a.step)));
  const at = (i: number) => a.from + i * a.step;
  // smoothed loudness (30 ms) and a speech threshold from this recording (room noise vs voice)
  const sm = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let e = 0, c = 0;
    for (let k = i - 1; k <= i + 1; k++) if (k >= 0 && k < n) { e += 10 ** (a.db[k] / 10); c++; }
    sm[i] = 10 * Math.log10(e / c);
  }
  const sorted = Array.from(sm).sort((x, y) => x - y);
  const pct = (q: number) => sorted[Math.min(n - 1, Math.floor(q * n))];
  const floor = pct(0.1), voice = pct(0.9);
  const thr = Math.max(floor + 8, Math.min(floor + 15, voice - 18));
  const quiet = (i: number) => sm[i] < thr;

  const ws = a.words.filter((w) => w.text.trim() && !/^[*[(♪]/.test(w.text.trim()));
  const anchor = ws.map((w) => idx(w.end)); // the moment Whisper heard the word
  const start: number[] = [], end: number[] = [];
  for (let k = 0; k < ws.length; k++) {
    const lo = k ? anchor[k - 1] + 1 : idx(a.from);
    const hi = Math.max(lo, anchor[k] - 4); // a word has at least ~40 ms of sound before its moment
    // a pause between this word and the one before: the word starts where the voice comes back
    let s = -1;
    for (let i = hi; i > lo; i--) {
      if (quiet(i - 1) && !quiet(i)) { // the voice comes back here; is it after a real pause (60 ms+)?
        let q = 0; for (let j = i - 1; j >= lo && quiet(j); j--) q++;
        if (q >= 6) { s = i; break; }
      }
    }
    if (s < 0) {
      // joined speech: Whisper's moment for the word before is just before this word begins (measured: about
      // 35 ms); take the dip in loudness right there, if there is one
      if (!k) s = Math.max(lo, hi - 30);
      else {
        const p = anchor[k - 1], from = Math.max(lo - 1, p - 2), to = Math.min(hi, p + SHIFT + 8);
        let best = Math.min(hi, p + SHIFT), bv = sm[best] - DIP;
        for (let i = from; i <= to; i++) if (sm[i] < bv) { bv = sm[i]; best = i; }
        s = best;
      }
    }
    start.push(s);
  }
  for (let k = 0; k < ws.length; k++) {
    const nextStart = k + 1 < ws.length ? start[k + 1] : idx(a.from + n * a.step);
    // the word ends where its sound stops (before the next word starts)
    let e = anchor[k];
    while (e + 1 < nextStart && !quiet(e + 1)) e++;
    end.push(Math.max(start[k] + 5, Math.min(nextStart, e + 2)));
  }
  return ws.map((w, k) => ({ text: w.text, start: +at(start[k]).toFixed(3), end: +at(end[k]).toFixed(3) }));
}
