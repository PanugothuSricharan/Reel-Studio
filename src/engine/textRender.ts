import type { TextStyle } from '../model/types';
import { FONT_FALLBACK } from '../model/defaults';

export interface TextDraw { canvas: HTMLCanvasElement; key: string }

function hexToRgba(hex: string, a: number) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((x) => x + x).join('') : h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

const expoOut = (t: number) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));
const backOut = (t: number) => { const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2); };

/** True when the text uses *emphasis* or a word animation, i.e. words differ from each other. */
export const hasEmphasis = (st: TextStyle) => st.text.includes('*');

/** Words of a text as shown (stars removed), with emphasis flags. Word indices match caption timing. */
export function parseWords(raw: string): { paras: { text: string; em: boolean }[][]; count: number } {
  let em = false;
  const paras = raw.split('\n').map((para) => para.split(/\s+/).filter(Boolean).map((tok) => {
    let t = tok, on = em;
    if (t.startsWith('*') && t.length > 1) { on = true; t = t.slice(1); em = true; }
    if (t.endsWith('*')) { t = t.slice(0, -1); em = false; }
    return { text: t, em: on };
  }).filter((w) => w.text.length));
  return { paras, count: paras.reduce((s, p) => s + p.length, 0) };
}

/** Plain text without the emphasis stars. */
export const plainText = (s: string) => s.replace(/\*/g, '');

/**
 * Draw a text layer into a canvas sized to its content.
 * `scale` = render px per project px. `active` = index of the spoken word (captions), -1 for none.
 * `reveal` = 0..1 share of characters shown (typewriter).
 * `wordP` = per-word appearance progress (0 = not yet, 1 = fully in), or null when every word is simply shown.
 */
export function drawText(target: HTMLCanvasElement, st: TextStyle, projectWidth: number, scale: number, active: number, reveal: number, wordP: number[] | null = null) {
  const ctx = target.getContext('2d')!;
  const px = st.size * scale;
  const raw = st.uppercase ? st.text.toUpperCase() : st.text;
  const weight = st.weight ?? (st.bold ? 800 : 400);
  const anyEm = st.emFont !== undefined || st.emWeight !== undefined || st.emColor !== undefined || st.emScale !== undefined || st.emItalic !== undefined;
  const fam = (f: string) => `"${f}", "${FONT_FALLBACK[f] ?? 'Segoe UI'}", "Segoe UI", sans-serif`;
  const fontOf = (em: boolean) => em
    ? `${(st.emItalic ?? st.italic) ? 'italic ' : ''}${st.emWeight ?? (anyEm ? weight : 800)} ${px * (st.emScale ?? 1)}px ${fam(st.emFont ?? st.font)}`
    : `${st.italic ? 'italic ' : ''}${weight} ${px}px ${fam(st.font)}`;
  const sizeOf = (em: boolean) => (em ? px * (st.emScale ?? 1) : px);
  const setSpacing = () => { (ctx as any).letterSpacing = `${st.letterSpacing * scale}px`; };
  setSpacing();
  const maxW = st.maxWidth * projectWidth * scale;

  // wrap by words, keep word indices so captions can highlight / reveal one
  type W = { text: string; index: number; width: number; em: boolean; size: number };
  type L = { words: W[]; width: number; size: number };
  const lines: L[] = [];
  ctx.font = fontOf(false);
  const space = ctx.measureText(' ').width;
  let wordIndex = 0;
  const { paras } = parseWords(raw);
  for (const para of paras) {
    let line: L = { words: [], width: 0, size: px };
    for (const word of para) {
      ctx.font = fontOf(word.em);
      const w = ctx.measureText(word.text).width;
      const add = line.words.length ? space + w : w;
      if (line.words.length && line.width + add > maxW) { lines.push(line); line = { words: [], width: 0, size: px }; }
      line.words.push({ text: word.text, index: wordIndex++, width: w, em: word.em, size: sizeOf(word.em) });
      line.width += line.words.length > 1 ? space + w : w;
      line.size = Math.max(line.size, sizeOf(word.em));
    }
    lines.push(line);
  }

  const maxPx = Math.max(px, ...lines.map((l) => l.size));
  const lhOf = (l: L) => l.size * st.lineHeight;
  const pad = st.bgOpacity > 0 ? st.bgPadding * scale : 0;
  const glow = st.shadow ? px * 0.35 : 0;
  const stroke = st.strokeWidth * scale;
  const motion = wordP && (st.wordAnim === 'rise' || st.wordAnim === 'pop' || st.wordAnim === 'settle') ? maxPx * 0.4 : 0;
  const extra = Math.ceil(pad + glow + stroke + maxPx * 0.15 + motion);
  const contentW = Math.max(1, ...lines.map((l) => l.width));
  const contentH = lines.reduce((s, l) => s + lhOf(l), 0);
  const W = Math.ceil(contentW + extra * 2), H = Math.ceil(contentH + extra * 2);
  if (target.width !== W || target.height !== H) { target.width = W; target.height = H; } else ctx.clearRect(0, 0, W, H);
  setSpacing();
  ctx.textBaseline = 'alphabetic';
  ctx.lineJoin = 'round';

  const lineTop: number[] = [];
  lines.reduce((y, l) => { lineTop.push(y); return y + lhOf(l); }, extra);
  const x0Of = (l: L) => (st.align === 'left' ? extra : st.align === 'right' ? W - extra - l.width : (W - l.width) / 2);

  if (st.bgOpacity > 0) {
    ctx.fillStyle = hexToRgba(st.bgColor, st.bgOpacity);
    const r = st.bgRadius * scale;
    lines.forEach((l, i) => {
      if (!l.words.length) return;
      // with a word reveal the box grows with the words that are in
      const shown = wordP ? l.words.filter((w) => (wordP[w.index] ?? 1) > 0) : l.words;
      if (!shown.length) return;
      const wdt = shown.reduce((s, w, k) => s + w.width + (k ? space : 0), 0);
      const x0 = st.align === 'left' ? extra : st.align === 'right' ? W - extra - l.width : (W - l.width) / 2;
      ctx.beginPath();
      (ctx as any).roundRect(x0 - pad, lineTop[i] - pad * 0.35, wdt + pad * 2, lhOf(l) + pad * 0.7, r);
      ctx.fill();
    });
  }

  const totalChars = plainText(raw).replace(/\s+/g, '').length;
  let budget = reveal >= 1 ? Infinity : Math.floor(totalChars * reveal);
  const upcoming = st.upcoming ?? 0;
  const anim = st.wordAnim ?? 'fade';

  lines.forEach((l, i) => {
    let x = x0Of(l);
    const lh = lhOf(l);
    const base = lineTop[i] + lh / 2 + l.size * 0.34; // optical middle of the line → baseline
    for (const w of l.words) {
      if (budget <= 0) return;
      const shown = budget === Infinity ? w.text : w.text.slice(0, budget);
      if (budget !== Infinity) budget -= w.text.length;
      const isActive = w.index === active && st.highlightMode !== 'none';
      const q = wordP ? Math.max(0, Math.min(1, wordP[w.index] ?? 1)) : 1;
      let alpha = 1, dy = 0, sc = 1, blur = 0;
      if (wordP) {
        const e = expoOut(q);
        alpha = q <= 0 ? upcoming : upcoming + (1 - upcoming) * Math.min(1, q * 1.6);
        if (anim === 'rise') dy = (1 - e) * w.size * 0.4;
        else if (anim === 'blur') blur = (1 - e) * w.size * 0.14;
        else if (anim === 'pop') sc = q <= 0 ? 0.6 : Math.max(0.01, backOut(q));
        else if (anim === 'settle') { sc = 1 + (1 - e) * 0.16; blur = (1 - e) * w.size * 0.05; }
      }
      if (alpha <= 0.001) { x += w.width + space; continue; }
      ctx.save();
      ctx.globalAlpha = alpha;
      if (blur > 0.3) ctx.filter = `blur(${blur.toFixed(1)}px)`;
      ctx.font = fontOf(w.em);
      const cx = x + w.width / 2, cy = base - w.size * 0.34;
      const s2 = sc * (isActive && st.highlightMode === 'scale' ? 1.18 : 1);
      if (s2 !== 1) { ctx.translate(cx, cy); ctx.scale(s2, s2); ctx.translate(-cx, -cy); }
      if (isActive && st.highlightMode === 'box') {
        ctx.fillStyle = st.highlightColor;
        ctx.beginPath();
        (ctx as any).roundRect(x - px * 0.12, base - w.size * 0.34 - lh * 0.45, w.width + px * 0.24, lh * 0.9, px * 0.16);
        ctx.fill();
      }
      if (st.shadow) { ctx.shadowColor = st.shadowColor; ctx.shadowBlur = glow; ctx.shadowOffsetY = px * 0.04; }
      if (stroke > 0) {
        ctx.strokeStyle = st.strokeColor;
        ctx.lineWidth = stroke * 2;
        ctx.strokeText(shown, x, base + dy);
        ctx.shadowColor = 'transparent';
      }
      ctx.fillStyle = isActive && st.highlightMode === 'color' ? st.highlightColor : w.em ? st.emColor ?? st.color : st.color;
      ctx.fillText(shown, x, base + dy);
      ctx.restore();
      x += w.width + space;
    }
  });
}

/** Which caption word is being spoken at a local time. */
export function activeWord(words: { start: number; end: number }[] | undefined, local: number): number {
  if (!words) return -1;
  for (let i = words.length - 1; i >= 0; i--) if (local >= words[i].start) return i;
  return -1;
}

/**
 * Appearance progress of each word at a local time, or null when all words are simply shown.
 * Captions use their word timing; other text uses the 'words' animation, spread over its length.
 */
export function wordProgress(st: TextStyle, words: { start: number }[] | undefined, local: number, wordsAnim: number, animInDur: number): number[] | null {
  const mode = st.wordAnim ?? 'none';
  const dur = Math.max(0.01, st.wordAnimDur ?? 0.25);
  if (words && words.length && mode !== 'none') return words.map((w) => (local - w.start) / dur);
  if (wordsAnim < 1) {
    const n = parseWords(st.text).count;
    if (!n) return null;
    // words start one after another over the animation; each takes `dur` to come in
    const span = Math.max(0.01, animInDur - dur);
    const t = wordsAnim * animInDur;
    return Array.from({ length: n }, (_, i) => (t - (n > 1 ? (span * i) / (n - 1) : 0)) / dur);
  }
  return null;
}
