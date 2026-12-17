import { bridge } from '../api';

/** A video track's sample table, from electron/mp4demux.cjs (in decode order). */
export interface Demuxed {
  codec: string; description: Uint8Array; codedWidth: number; codedHeight: number; rotation: number;
  time: Float64Array; offsets: Float64Array; sizes: Uint32Array; key: Uint8Array;
}

const demuxCache = new Map<string, Promise<Demuxed | null>>();
const configOk = new Map<string, Promise<VideoDecoderConfig | null>>();
/** Files whose decoding failed once during this session: they use FFmpeg from then on. */
export const wcBroken = new Set<string>();

async function supportedConfig(d: Demuxed): Promise<VideoDecoderConfig | null> {
  if (typeof VideoDecoder === 'undefined') return null;
  for (const hw of ['prefer-hardware', 'no-preference'] as const) {
    const cfg: VideoDecoderConfig = { codec: d.codec, description: d.description, codedWidth: d.codedWidth, codedHeight: d.codedHeight, hardwareAcceleration: hw };
    try { if ((await VideoDecoder.isConfigSupported(cfg)).supported) return cfg; } catch { /* try the next */ }
  }
  return null;
}

/**
 * Decodes one video file on the graphics card with WebCodecs, for export. Frames are asked for by source
 * time, moving forward; each answer is the frame on screen at that time (the last one starting at or before
 * it, as the preview's <video> shows), as a VideoFrame that stays valid until the next call or close().
 */
export class WcDecoder {
  private dec!: VideoDecoder;
  private out: VideoFrame[] = [];          // decoded frames waiting, in presentation order
  private feed = 0;                        // next sample to send (decode order)
  private flushed = false;
  private err: unknown = null;
  private wake: (() => void) | null = null;
  private eps = 1000;                      // timing tolerance, in microseconds
  rotation: number;

  private constructor(private path: string, private d: Demuxed) {
    this.rotation = d.rotation;
  }

  /** A decoder positioned at `srcStart`, or null if this file can't be decoded this way (use FFmpeg). */
  static async open(path: string, srcStart: number): Promise<WcDecoder | null> {
    if (!bridge?.demux || wcBroken.has(path)) return null;
    let dp = demuxCache.get(path);
    if (!dp) { dp = bridge.demux(path).catch(() => null); demuxCache.set(path, dp); }
    const d = await dp;
    if (!d || !d.time.length) return null;
    let cp = configOk.get(path);
    if (!cp) { cp = supportedConfig(d); configOk.set(path, cp); }
    const cfg = await cp;
    if (!cfg) return null;
    const w = new WcDecoder(path, d);
    w.dec = new VideoDecoder({
      output: (f) => { w.insert(f); w.poke(); },
      error: (e) => { w.err = e; w.poke(); },
    });
    w.dec.configure(cfg);
    w.dec.addEventListener('dequeue', () => w.poke());
    // start at the last keyframe (decode order) whose time is at or before the start
    const t = srcStart + w.eps / 1e6;
    let start = 0;
    for (let i = 0; i < d.time.length; i++) if (d.key[i] && d.time[i] <= t) start = i;
    w.feed = start;
    return w;
  }

  private insert(f: VideoFrame) {
    // decoders output in presentation order; keep it sorted anyway
    let i = this.out.length;
    while (i > 0 && this.out[i - 1].timestamp > f.timestamp) i--;
    this.out.splice(i, 0, f);
  }
  private poke() { const w = this.wake; this.wake = null; w?.(); }
  private wait() { return new Promise<void>((r) => { this.wake = r; }); }

  private async send() {
    const d = this.d, i = this.feed++;
    const data = await bridge!.readSample(this.path, d.offsets[i], d.sizes[i]);
    this.dec.decode(new EncodedVideoChunk({ type: d.key[i] ? 'key' : 'delta', timestamp: Math.round(d.time[i] * 1e6), data }));
  }

  /** The frame on screen at source time `t` (seconds). Times must not go backwards. */
  async frameAt(t: number): Promise<VideoFrame> {
    const tu = t * 1e6 + this.eps;
    const n = this.d.time.length;
    for (;;) {
      if (this.err) throw this.err;
      // drop frames that a later one (still at or before t) replaces
      while (this.out.length >= 2 && this.out[1].timestamp <= tu) this.out.shift()!.close();
      if (this.out.length >= 2) return this.out[0];
      if (this.flushed && this.dec.decodeQueueSize === 0) {
        if (this.out.length) return this.out[0];
        throw new Error('no frame decoded');
      }
      if (this.out.length === 1 && this.out[0].timestamp > tu) return this.out[0]; // before the first frame
      if (this.feed < n) {
        if (this.dec.decodeQueueSize < 3) { await this.send(); continue; }
        await this.wait();
      } else if (!this.flushed) {
        this.flushed = true;
        await this.dec.flush().catch((e) => { this.err = e; });
      } else await this.wait();
    }
  }

  close() {
    for (const f of this.out) f.close();
    this.out = [];
    try { if (this.dec.state !== 'closed') this.dec.close(); } catch { /* already closed */ }
    this.poke();
  }
}
