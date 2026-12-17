// One media element per segment (so the same file can play twice, e.g. during a transition).
import type { Material, Segment } from '../model/types';
import { useStore } from '../model/store';
import { bridge, fileUrl, rebuildAssets } from '../api';

/**
 * What the preview plays: in "Smooth playback" the light proxy when one is ready, else the file itself; in
 * "Best quality" a sharp full-HD copy of videos bigger than that (once it is ready), else the file. '' while the disk cache is still being asked whether a proxy exists.
 */
export const source = { originals: false }; // a saved frame is always taken from the original files
export const previewUrl = (mat: Material) => {
  const st = useStore.getState(), a = st.assets[mat.id];
  if (st.filesMoving) return '';
  const orig = a?.playable ?? mat.url; // a repaired copy when the file's own sound can't be decoded
  if (source.originals || mat.kind !== 'video') return orig;
  if (st.previewQuality === 'best') return a?.sharp ?? orig;
  if (a?.proxyState === 'checking') return '';
  return a?.proxy ?? orig;
};

const gone = new Set<string>(); // app-made copies that failed to load once
type El = HTMLVideoElement | HTMLAudioElement | HTMLImageElement;

class MediaPool {
  private els = new Map<string, { el: El; url: string }>();
  onFrame: (() => void) | null = null;

  get(seg: Segment, mat: Material): El {
    const url = previewUrl(mat);
    const hit = this.els.get(seg.id);
    if (hit && hit.url === url) return hit.el;
    if (hit) this.dispose(seg.id);
    let el: El;
    if (mat.kind === 'image') {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => this.onFrame?.();
      img.src = url;
      el = img;
    } else {
      const m = document.createElement(mat.kind === 'video' ? 'video' : 'audio') as HTMLMediaElement;
      m.crossOrigin = 'anonymous';
      m.preload = 'auto';
      (m as HTMLVideoElement).playsInline = true;
      if (url) m.src = url;
      if (mat.kind === 'video' && 'requestVideoFrameCallback' in m) {
        // count the frames the video really shows, so the preview only redraws when there is a new one
        const v = m as HTMLVideoElement & { _rsFrame?: number };
        v._rsFrame = 0;
        const onFrame = () => { v._rsFrame!++; this.onFrame?.(); if (v.getAttribute('src')) v.requestVideoFrameCallback(onFrame); };
        v.requestVideoFrameCallback(onFrame);
      }
      m.addEventListener('error', () => {
        if (!m.getAttribute('src')) return;
        const a = useStore.getState().assets[mat.id];
        // a copy made by the app could not be read (moved, deleted): go back to the file itself and look again
        if (url && (url === a?.playable || url === a?.proxy || url === a?.sharp) && !gone.has(url)) {
          gone.add(url);
          useStore.getState().setAssets(mat.id, { proxy: undefined, sharp: undefined, sharpState: undefined, playable: undefined, proxyState: undefined, repairState: undefined });
          void rebuildAssets([mat]);
        } else if (m.error?.code === MediaError.MEDIA_ERR_DECODE) void repairMedia(mat);
      });
      m.addEventListener('seeked', () => this.onFrame?.());
      m.addEventListener('loadeddata', () => this.onFrame?.());
      el = m as El;
    }
    this.els.set(seg.id, { el, url });
    return el;
  }

  peek(id: string): El | undefined { return this.els.get(id)?.el; }

  ids() { return [...this.els.keys()]; }

  dispose(id: string) {
    const hit = this.els.get(id);
    if (!hit) return;
    if (hit.el instanceof HTMLMediaElement) { unmix(hit.el); hit.el.pause(); hit.el.removeAttribute('src'); hit.el.load(); }
    this.els.delete(id);
  }

  pauseAll(except: Set<string> = new Set()) {
    for (const [id, { el }] of this.els) if (!except.has(id) && el instanceof HTMLMediaElement && !el.paused) el.pause();
  }

  /** Free elements that are not needed now or soon (keeps memory low with many clips). */
  keepOnly(keep: Set<string>, max = 8) {
    const extra = this.ids().filter((id) => !keep.has(id));
    for (const id of extra.slice(0, Math.max(0, this.els.size - max))) this.dispose(id);
  }

  /** Remove elements whose segments no longer exist. */
  prune(alive: Set<string>) { for (const id of this.ids()) if (!alive.has(id)) this.dispose(id); }
}

export const pool = new MediaPool();

/** Seek a media element exactly and wait until the frame is ready (used by export). */
export function seekExact(el: HTMLMediaElement, t: number, tolerance = 0.0005): Promise<void> {
  return new Promise((resolve) => {
    const ready = () => {
      if (Math.abs(el.currentTime - t) <= tolerance && !el.seeking && el.readyState >= 2) return resolve();
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      // Chromium has the new frame decoded when 'seeked' fires.
      const onSeeked = () => { el.removeEventListener('seeked', onSeeked); finish(); };
      el.addEventListener('seeked', onSeeked);
      el.currentTime = t;
      setTimeout(finish, 3000);
    };
    if (el.readyState >= 1) ready();
    else el.addEventListener('loadedmetadata', ready, { once: true });
  });
}

/** The preview couldn't decode this file (usually a damaged sound packet, e.g. WhatsApp Web downloads): make a
 * clean copy for playback, once. Export still uses the original (FFmpeg reads it fine). */
export async function repairMedia(mat: Material) {
  const st = useStore.getState(), a = st.assets[mat.id];
  if (!bridge || !mat.path || a?.repairState) return;
  st.setAssets(mat.id, { repairState: 'making' });
  st.notify(`Fixing the sound of ${mat.name} for the preview…`);
  try {
    const out = await bridge.mediaRepair(mat.path, mat.kind);
    useStore.getState().setAssets(mat.id, { playable: fileUrl(out), repairState: 'ready' });
    useStore.getState().notify(`${mat.name}: sound fixed, it plays now`);
  } catch {
    useStore.getState().setAssets(mat.id, { repairState: 'failed' });
    useStore.getState().notify(`Couldn't fix the sound of ${mat.name} for the preview (export still uses the original)`);
  }
}

// ---- the preview's sound mixer: every clip's sound goes through its own left/right and volume stage into one mix,
// which is limited like the export's and feeds the volume bar
type Mix = { ll: GainNode; lr: GainNode; rl: GainNode; rr: GainNode; mode: string; merge: ChannelMergerNode; src: MediaElementAudioSourceNode };
let bus: { in: GainNode; taps: AnalyserNode[]; buf: Float32Array } | null = null;
function mixBus(ctx: AudioContext) {
  if (bus) return bus;
  const input = ctx.createGain();
  // peaks are held back like in the export, so loud or overlapping clips never crackle
  const limit = ctx.createDynamicsCompressor();
  limit.threshold.value = -1; limit.knee.value = 0; limit.ratio.value = 20; limit.attack.value = 0.002; limit.release.value = 0.08;
  const trim = ctx.createGain(); trim.gain.value = Math.pow(10, -0.57 / 20); // the compressor adds 0.57 dB by itself
  input.connect(limit); limit.connect(trim); trim.connect(ctx.destination);
  const split = ctx.createChannelSplitter(2);
  input.connect(split);
  const taps = [0, 1].map((c) => { const a = ctx.createAnalyser(); a.fftSize = 2048; split.connect(a, c); return a; });
  return (bus = { in: input, taps, buf: new Float32Array(2048) });
}
/** Peak level of the mix right now, left and right, in dB (before the limiter). */
export function readLevels(): [number, number] {
  const b = bus;
  if (!b) return [-100, -100];
  return b.taps.map((t) => { t.getFloatTimeDomainData(b.buf); let m = 0; for (const v of b.buf) m = Math.max(m, Math.abs(v)); return 20 * Math.log10(m + 1e-6); }) as [number, number];
}
function unmix(el: HTMLMediaElement) { const m = mixers.get(el); if (m) { m.src.disconnect(); m.merge.disconnect(); mixers.delete(el); } }
let actx: AudioContext | null = null;
const mixers = new WeakMap<HTMLMediaElement, Mix>();
/** in -> out gains for each mode: [left->left, left->right, right->left, right->right] */
const ROUTE: Record<string, [number, number, number, number]> = {
  off: [1, 0, 0, 1], mix: [0.5, 0.5, 0.5, 0.5], left: [1, 1, 0, 0], right: [0, 0, 1, 1],
};
export function setChannels(el: HTMLMediaElement, mode: 'mix' | 'left' | 'right' | undefined, boost = 1) {
  const route = mode ?? 'off', want = `${route}|${boost.toFixed(3)}`;
  let m = mixers.get(el);
  if (!m) {
    try {
      actx ??= new AudioContext();
      const src = actx.createMediaElementSource(el);
      const split = actx.createChannelSplitter(2);
      // made stereo first, so a mono file feeds both sides (the splitter itself can't up-mix)
      const up = actx.createGain();
      up.channelCount = 2; up.channelCountMode = 'explicit'; up.channelInterpretation = 'speakers';
      const merge = actx.createChannelMerger(2);
      const g = () => actx!.createGain();
      m = { ll: g(), lr: g(), rl: g(), rr: g(), mode: '', merge, src };
      src.connect(up); up.connect(split);
      split.connect(m.ll, 0); split.connect(m.lr, 0); split.connect(m.rl, 1); split.connect(m.rr, 1);
      m.ll.connect(merge, 0, 0); m.rl.connect(merge, 0, 0); m.lr.connect(merge, 0, 1); m.rr.connect(merge, 0, 1);
      merge.connect(mixBus(actx).in);
      mixers.set(el, m);
    } catch { return; }
  }
  if (actx?.state === 'suspended') void actx.resume();
  if (m.mode === want) return;
  const [a, b, c, d] = ROUTE[route];
  m.ll.gain.value = a * boost; m.lr.gain.value = b * boost; m.rl.gain.value = c * boost; m.rr.gain.value = d * boost; m.mode = want;
}

/** For checks: taps on the left and right output of an element's mixer; call read() a moment later for dB. */
export function mixerTap(el: HTMLMediaElement) {
  const m = mixers.get(el);
  if (!m || !actx) return null;
  const sp = actx.createChannelSplitter(2);
  m.merge.connect(sp);
  const an = [0, 1].map((c) => { const x = actx!.createAnalyser(); x.fftSize = 2048; sp.connect(x, c); return x; });
  return {
    read: () => an.map((x) => { const b = new Float32Array(x.fftSize); x.getFloatTimeDomainData(b); let e = 0; for (const v of b) e += v * v; return +(10 * Math.log10(e / b.length + 1e-12)).toFixed(1); }),
    stop: () => { try { m.merge.disconnect(sp); } catch {} },
  };
}
