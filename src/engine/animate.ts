import type { Ease, KeyProp, Segment, Transform } from '../model/types';

export const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
export const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);
export const easeIn = (t: number) => t * t * t;
/** Very soft start and end (quintic): camera-like moves. */
export const smooth = (t: number) => (t < 0.5 ? 16 * t ** 5 : 1 - Math.pow(-2 * t + 2, 5) / 2);
export const backOut = (t: number) => { const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2); };
/** Expo-style ease out: fast start, long settle (punchy entrances). */
export const expoOut = (t: number) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));

export function applyEase(e: Ease | undefined, u: number): number {
  switch (e) {
    case 'linear': return u;
    case 'easeIn': return easeIn(u);
    case 'easeOut': return easeOut(u);
    case 'smooth': return smooth(u);
    case 'back': return backOut(u);
    case 'hold': return u >= 1 ? 1 : 0;
    default: return easeInOut(u);
  }
}

const base = (seg: Segment, prop: KeyProp) => (prop === 'blur' ? seg.transform.blur ?? 0 : seg.transform[prop]);

/** Value of one property at a time inside the segment, from keyframes if it has any. */
export function keyValue(seg: Segment, prop: KeyProp, local: number): number {
  const kfs = seg.keyframes.filter((k) => k.prop === prop).sort((a, b) => a.t - b.t);
  if (!kfs.length) return base(seg, prop);
  if (local <= kfs[0].t) return kfs[0].v;
  const last = kfs[kfs.length - 1];
  if (local >= last.t) return last.v;
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i], b = kfs[i + 1];
    if (local >= a.t && local <= b.t) {
      const u = (local - a.t) / Math.max(1e-6, b.t - a.t);
      return lerp(a.v, b.v, applyEase(b.ease, u));
    }
  }
  return last.v;
}

export interface Animated extends Transform {
  blur: number;
  reveal: number;                  // typewriter: share of characters shown
  wipe: [number, number, number, number]; // visible part of the layer: left, top, right, bottom (0..1)
  draw: number;                    // shapes: share of the outline drawn
  words: number;                   // 'words' animation: progress through the words (0..1), 1 = all shown
}

/** Transform of a segment at a local time, with keyframes and in/out animations applied. */
export function animatedTransform(seg: Segment, local: number): Animated {
  const r: Animated = {
    x: keyValue(seg, 'x', local), y: keyValue(seg, 'y', local), scale: keyValue(seg, 'scale', local),
    rotation: keyValue(seg, 'rotation', local), opacity: keyValue(seg, 'opacity', local), blur: keyValue(seg, 'blur', local),
    reveal: 1, wipe: [0, 0, 1, 1], draw: 1, words: 1,
  };
  const apply = (type: string, p: number, entering: boolean) => {
    const e = easeOut(p);
    switch (type) {
      case 'fade': r.opacity *= p; break;
      case 'zoomIn': r.scale *= lerp(0.6, 1, e); r.opacity *= p; break;
      case 'zoomOut': r.scale *= lerp(1.4, 1, e); r.opacity *= p; break;
      case 'slideUp': r.y += (1 - e) * 0.25; r.opacity *= p; break;
      case 'slideDown': r.y -= (1 - e) * 0.25; r.opacity *= p; break;
      case 'slideLeft': r.x += (1 - e) * 0.5; r.opacity *= p; break;
      case 'slideRight': r.x -= (1 - e) * 0.5; r.opacity *= p; break;
      case 'pop': r.scale *= Math.max(0, backOut(p)); r.opacity *= clamp(p * 3); break;
      case 'spin': r.rotation += (1 - e) * 180; r.scale *= lerp(0.3, 1, e); r.opacity *= p; break;
      case 'typewriter': r.reveal = Math.min(r.reveal, p); break;
      // soft, cinematic entrances
      case 'blurIn': r.blur = Math.max(r.blur, (1 - e) * 0.6); r.opacity *= clamp(p * 1.6); r.scale *= lerp(1.06, 1, e); break;
      case 'rise': r.y += (1 - expoOut(p)) * 0.035; r.opacity *= clamp(p * 1.5); break;
      case 'settle': r.scale *= lerp(1.12, 1, expoOut(p)); r.opacity *= clamp(p * 1.8); r.blur = Math.max(r.blur, (1 - e) * 0.25); break;
      case 'wipeRight': if (entering) r.wipe[2] = Math.min(r.wipe[2], smooth(p)); else r.wipe[0] = Math.max(r.wipe[0], 1 - smooth(p)); break;
      case 'wipeLeft': if (entering) r.wipe[0] = Math.max(r.wipe[0], 1 - smooth(p)); else r.wipe[2] = Math.min(r.wipe[2], smooth(p)); break;
      case 'wipeDown': if (entering) r.wipe[3] = Math.min(r.wipe[3], smooth(p)); else r.wipe[1] = Math.max(r.wipe[1], 1 - smooth(p)); break;
      case 'wipeUp': if (entering) r.wipe[1] = Math.max(r.wipe[1], 1 - smooth(p)); else r.wipe[3] = Math.min(r.wipe[3], smooth(p)); break;
      case 'words': r.words = Math.min(r.words, p); break;
      case 'drawOn': r.draw = Math.min(r.draw, smooth(p)); break;
    }
  };
  if (seg.animIn.type !== 'none' && seg.animIn.duration > 0) apply(seg.animIn.type, clamp(local / seg.animIn.duration), true);
  if (seg.animOut.type !== 'none' && seg.animOut.duration > 0) apply(seg.animOut.type, clamp((seg.duration - local) / seg.animOut.duration), false);
  return r;
}

/** Loudest a clip can be set: +20 dB, as in CapCut. */
export const MAX_VOLUME = 10;

/** Audio gain of a segment at a local time, with fades. */
export function segmentGain(seg: Segment, local: number): number {
  let g = seg.muted ? 0 : Math.min(MAX_VOLUME, seg.volume);
  if (seg.fadeIn > 0) g *= clamp(local / seg.fadeIn);
  if (seg.fadeOut > 0) g *= clamp((seg.duration - local) / seg.fadeOut);
  return g;
}
