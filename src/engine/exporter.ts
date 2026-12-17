import { bridge } from '../api';
import type { Material, Project, Segment } from '../model/types';
import { useStore } from '../model/store';
import { material, projectDuration, srcLength, srcOffset, trackAudible } from '../model/ops';
import { MAX_VOLUME, segmentGain } from './animate';
import { Compositor, sourceTime, visibleAt } from './compositor';
import { pool, seekExact } from './mediaPool';
import { player } from './player';
import { WcDecoder, wcBroken } from './wcDecoder';

export interface ExportOptions {
  width: number; height: number; fps: number; crf: number; outPath?: string;
  codec?: 'h264' | 'hevc' | 'av1';            // video codec (default H.264)
  software?: boolean;                         // encode on the CPU instead of the graphics card
  bitrateKbps?: number;                       // fixed bit rate instead of constant quality
  audioFormat?: string;                       // sound format inside the video (.mov can carry WAV)
  range?: { start: number; end: number }; // only this part of the timeline (in/out points)
  project?: Project;                       // render this instead of the open project (compound clips)
}

interface AudioEntry { channels?: 'mix' | 'left' | 'right'; path: string; srcStart: number; srcDuration: number; tgtStart: number; tgtDuration: number; speed: number; volume: number; fadeIn: number; fadeOut: number }

/** Audio pieces for FFmpeg. Curve speed becomes short chunks, each at its own steady speed. */
export function audioEntries(p: Project, r0: number, r1: number): AudioEntry[] {
  const out: AudioEntry[] = [];
  for (const t of p.tracks) {
    if (!trackAudible(p, t) || (t.kind !== 'audio' && t.kind !== 'video') || t.hidden) continue;
    for (const s of t.segments) {
      const m = material(p, s.materialId);
      if (!m || !m.hasAudio || !m.path || s.muted || s.disabled || s.volume <= 0) continue;
      const a = Math.max(0, r0 - s.start), b = Math.min(s.duration, r1 - s.start); // local range to use
      if (b - a < 1e-3) continue;
      const curve = !!(s.speedCurve && s.speedCurve.length > 1);
      if (!curve) {
        out.push({ channels: s.channels, path: m.path, srcStart: s.srcStart + srcOffset(s, a), srcDuration: (b - a) * s.speed, tgtStart: s.start + a - r0, tgtDuration: b - a,
          speed: s.speed, volume: Math.min(MAX_VOLUME, s.volume), fadeIn: a < 1e-4 ? s.fadeIn : 0, fadeOut: b > s.duration - 1e-4 ? s.fadeOut : 0 });
        continue;
      }
      const step = 0.15;
      for (let x = a; x < b - 1e-4; x += step) {
        const y = Math.min(b, x + step);
        const sd = srcOffset(s, y) - srcOffset(s, x);
        if (sd <= 1e-4) continue;
        out.push({ channels: s.channels, path: m.path, srcStart: s.srcStart + srcOffset(s, x), srcDuration: sd, tgtStart: s.start + x - r0, tgtDuration: y - x,
          speed: sd / (y - x), volume: segmentGain(s, (x + y) / 2), fadeIn: 0, fadeOut: 0 });
      }
    }
  }
  return out;
}
/** The timeline's sound only, mixed by FFmpeg into one MP3 / WAV / AAC file. Fast: no picture is rendered. */
export async function exportAudioOnly(outPath: string, format: string, range?: { start: number; end: number }): Promise<string> {
  if (!bridge) throw new Error('Export needs the desktop app');
  const p = useStore.getState().project;
  const full = projectDuration(p);
  const r0 = Math.max(0, range?.start ?? 0), r1 = Math.min(full, range?.end ?? full);
  if (r1 - r0 <= 0) throw new Error('The timeline is empty');
  return bridge.exportAudio({ outPath, duration: r1 - r0, audio: audioEntries(p, r0, r1), format });
}

let cancelFlag = false;
export const cancelExport = () => { cancelFlag = true; };
/** What the last video export used, for the "Done" message. */
export let lastExportInfo: { encoder: string; label: string; fps: number; stages?: Record<string, number> } | null = null;

/**
 * Render every frame with the same GPU pipeline as the preview and hand it to FFmpeg, which mixes the audio.
 * Frames move as YUV 4:2:0 (converted on the GPU both ways), FFmpeg encodes with the fastest working encoder
 * (NVIDIA, Intel, AMD, else the CPU), and the next frame renders while the last one is being encoded.
 */
export async function exportVideo(opts: ExportOptions, onProgress: (done: number, total: number) => void): Promise<string | null> {
  if (!bridge) throw new Error('Export needs the desktop app');
  const st = useStore.getState();
  const p = structuredClone(opts.project ?? st.project);
  const full = projectDuration(p);
  const r0 = Math.max(0, opts.range?.start ?? 0), r1 = Math.min(full, opts.range?.end ?? full);
  const duration = r1 - r0;
  if (duration <= 0) throw new Error(full <= 0 ? 'The timeline is empty' : 'The in/out range is empty');
  const outPath = opts.outPath ?? (await bridge.exportPickPath(`${p.name || 'export'}.mp4`));
  if (!outPath) return null;
  const audio = audioEntries(p, r0, r1);

  const w = opts.width - (opts.width % 2), h = opts.height - (opts.height % 2);
  st.setPlaying(false);
  player.suspended = true;
  pool.pauseAll();
  cancelFlag = false;
  lastExportInfo = null;
  const canvas = document.createElement('canvas');
  const comp = new Compositor(canvas);
  const buf = new Uint8Array(comp.yuvBytes(w, h));
  const total = Math.ceil(duration * opts.fps);
  const b = bridge;
  // Decoders, shared: clips that show the same file at the same moment (copies of one clip stacked
  // for captions, masks or effects) use one decoder and one frame. A decoder is reused while its source time
  // keeps moving forward; jumps open a new one. FFmpeg decodes at normal speed and frames are picked by source
  // time, which also handles speed changes and curve speed.
  // H.264 / HEVC in MP4 / MOV decode on the graphics card with WebCodecs and stay there (no copies through the
  // CPU); anything else, or a file whose decoding fails, uses an FFmpeg decoder process instead.
  type Dec = { id: string; group: string; srcStart: number; fps: number; next: number; w: number; h: number; fmt: 'yuv' | 'rgba' | 'frame'; frame?: Uint8Array;
    wc?: WcDecoder; vframe?: VideoFrame; end: number; tgt: number; tgtFrame: number; busy?: Promise<void> };
  const forceFfmpeg = !!(window as any).__rsForceFfmpegDecode; // for benchmarks
  const closeDec = (d: Dec) => { if (d.wc) d.wc.close(); else void b.decoderClose(d.id); };
  const decs = new Map<string, Dec>(); // by decoder id
  let frameNo = 0;
  const openStats = { opens: 0, gpuOpens: 0, firstFrameMs: 0 };
  const frameFor = async (seg: Segment, m: Material, local: number) => {
    const src = sourceTime(seg, m, local);
    const c = seg.crop ?? { l: 0, t: 0, r: 0, b: 0 };
    const fx = Math.max(0.05, 1 - c.l - c.r), fy = Math.max(0.05, 1 - c.t - c.b);
    const fit = Math.min(w / (m.width * fx), h / (m.height * fy));
    const maxScale = Math.max(1, seg.transform.scale, ...seg.keyframes.filter((k) => k.prop === 'scale').map((k) => k.v));
    const k = Math.min(1, fit * maxScale * 1.05);
    const dw = Math.max(2, Math.round((m.width * k) / 2) * 2), dh = Math.max(2, Math.round((m.height * k) / 2) * 2);
    const maxRate = seg.speedCurve && seg.speedCurve.length > 1 ? Math.max(...seg.speedCurve.map((q) => q.v)) : seg.speed;
    const fps = Math.max(1, Math.min(m.fps || opts.fps, opts.fps * maxRate));
    const group = `${m.path}|${dw}x${dh}`;
    const want = (x: Dec) => Math.round((src - x.srcStart) * x.fps);
    // claim a decoder (synchronously, before any await, so clips decoded in parallel see each other's claims):
    // one already claimed this frame for the same source frame, or a free one that can get there by moving forward
    let d: Dec | undefined;
    for (const x of decs.values()) {
      if (x.group !== group) continue;
      const t = want(x);
      if (x.tgtFrame === frameNo) { if (t === x.tgt) { d = x; break; } continue; }
      // (an FFmpeg decoder only reads as far as `end`: past that it has no frames, so it can't be reused)
      if (t >= x.next - (x.frame || x.vframe ? 1 : 0) && t <= x.next + x.fps * 3 && src < x.end - 1 / x.fps) { d = x; x.tgt = t; x.tgtFrame = frameNo; break; }
    }
    if (!d) {
      const id = `${seg.id}-${Math.random().toString(36).slice(2, 7)}`;
      const path = m.path, srcDur = srcLength(seg) - srcOffset(seg, local) + 2.5;
      const nd: Dec = { id, group, srcStart: src, fps, next: 0, w: dw, h: dh, fmt: 'rgba', end: src + srcDur, tgt: 0, tgtFrame: frameNo };
      decs.set(id, nd);
      d = nd;
      openStats.opens++;
      const o0 = performance.now();
      nd.busy = (async () => {
        const wc = forceFfmpeg ? null : await WcDecoder.open(path, src).catch(() => null);
        if (wc) {
          try {
            nd.vframe = await wc.frameAt(src);
            nd.wc = wc; nd.fmt = 'frame'; nd.next = 1; nd.end = Infinity; openStats.gpuOpens++;
            openStats.firstFrameMs += performance.now() - o0;
            return;
          } catch (e) { console.warn('[export] graphics-card decoding failed, using FFmpeg:', path, e); wc.close(); wcBroken.add(path); }
        }
        const r = await b.decoderOpen({ id, path, srcStart: src, srcDuration: srcDur, speed: 1, fps, width: dw, height: dh });
        nd.fmt = r && typeof r === 'object' && r.fmt === 'yuv' ? 'yuv' : 'rgba';
        nd.frame = await b.decoderFrame(id, 0); nd.next = 1;
        openStats.firstFrameMs += performance.now() - o0;
      })();
    }
    // one fetch at a time per decoder; whoever comes first fetches, the others wait and share the frame
    while (d.busy) { const bz: Promise<void> = d.busy; await bz; if (d.busy === bz) d.busy = undefined; }
    if (d.next <= d.tgt) {
      const dd = d, skip = d.tgt - d.next;
      if (dd.wc) {
        const wc = dd.wc, at = dd.srcStart + dd.tgt / dd.fps;
        dd.busy = wc.frameAt(at).then((f) => { dd.vframe = f; dd.next = dd.tgt + 1; }, async (e) => {
          // decoding failed part-way: carry on from this frame with FFmpeg
          console.warn('[export] graphics-card decoding failed, using FFmpeg:', m.path, e);
          wc.close(); wcBroken.add(m.path); dd.wc = undefined;
          const sd = srcLength(seg) - srcOffset(seg, local) + 2.5;
          const r = await b.decoderOpen({ id: dd.id, path: m.path, srcStart: at, srcDuration: sd, speed: 1, fps: dd.fps, width: dd.w, height: dd.h });
          dd.fmt = r && typeof r === 'object' && r.fmt === 'yuv' ? 'yuv' : 'rgba';
          dd.frame = await b.decoderFrame(dd.id, 0);
          dd.srcStart = at; dd.end = at + sd; dd.tgt = 0; dd.next = 1;
        });
      } else dd.busy = b.decoderFrame(dd.id, skip).then((f) => { dd.frame = f; dd.next = dd.tgt + 1; });
      while (dd.busy) { const bz: Promise<void> = dd.busy; await bz; if (dd.busy === bz) dd.busy = undefined; }
    }
    if (d.wc) comp.rawFrames.set(seg.id, { frame: d.vframe!, rot: d.wc.rotation, w: d.w, h: d.h, fmt: 'frame' });
    else comp.rawFrames.set(seg.id, { data: d.frame!, w: d.w, h: d.h, fmt: d.fmt });
  };

  const encodeAll = async (): Promise<{ ok: boolean; path?: string; error?: string; retry?: boolean } | null> => {
    const started = await b.exportStart({ outPath, width: w, height: h, fps: opts.fps, duration, audio, crf: opts.crf, codec: opts.codec, bitrateKbps: opts.bitrateKbps, audioFormat: opts.audioFormat, input: 'yuv', software: !!opts.software });
    const t0 = performance.now();
    const inflight: Promise<unknown>[] = [];
    // time spent in each stage (ms), for the benchmark and for finding slow exports
    const stages: Record<string, number> = { decode: 0, render: 0, readback: 0, encodeWait: 0 };
    let ts = performance.now();
    const lap = (k: string) => { const n = performance.now(); stages[k] += n - ts; ts = n; };
    const sendFrame = async (slot: number) => {
      await comp.readYuvFinish(slot, buf);
      lap('readback');
      // the frame is copied when the call is made, so `buf` is free again at once; keep 2 frames in flight
      inflight.push(b.exportFrame(buf));
      if (inflight.length >= 2) await inflight.shift();
      lap('encodeWait');
    };
    try {
      for (let i = 0; i < total; i++) {
        if (cancelFlag) { await Promise.allSettled(inflight); await b.exportFinish(true); return null; }
        const t = r0 + i / opts.fps;
        const waits: Promise<void>[] = [];
        const live = new Set<string>();
        comp.rawFrames.clear();
        for (const item of visibleAt(p, t)) {
          for (const av of [item.a, item.b]) {
            if (!av || av.seg.kind === 'text' || av.seg.kind === 'shape') continue;
            const m = material(p, av.seg.materialId);
            if (!m) continue;
            live.add(av.seg.id);
            if (m.kind === 'video' && m.path) waits.push(frameFor(av.seg, m, av.local));
            else {
              const el = pool.get(av.seg, m);
              if (el instanceof HTMLImageElement) waits.push(el.decode().catch(() => {}));
              else waits.push(seekExact(el as HTMLMediaElement, sourceTime(av.seg, m, av.local)));
            }
          }
        }
        await Promise.all(waits);
        lap('decode');
        for (const [id, d] of decs) if (d.tgtFrame !== frameNo) { closeDec(d); decs.delete(id); }
        frameNo++;
        comp.render(p, t, w, h);
        lap('render');
        // read this frame back asynchronously and hand the previous one (ready by now) to the encoder
        comp.readYuvStart(i % 2);
        if (i > 0) await sendFrame((i - 1) % 2);
        if (i % 5 === 0) onProgress(i, total);
      }
      if (total > 0) await sendFrame((total - 1) % 2);
      await Promise.all(inflight);
      lap('encodeWait');
    } catch (e) {
      await Promise.allSettled(inflight);
      if (/FFmpeg stopped/.test(String((e as Error)?.message))) {
        const r = await b.exportFinish(false).catch(() => null);
        if (r && r.retry) return r; // the encoder died: try again with the next one
      }
      throw e;
    }
    const r = await b.exportFinish(false);
    if (r.ok) lastExportInfo = { encoder: started.encoder, label: started.label, fps: total / ((performance.now() - t0) / 1000), stages: { ...Object.fromEntries(Object.entries(stages).map(([k, v]) => [k, Math.round(v)])), opens: openStats.opens, gpuDecoders: openStats.gpuOpens, openMs: Math.round(openStats.firstFrameMs) } };
    if (r.ok) (window as any).__rsExportStats = lastExportInfo;
    return r;
  };

  try {
    let r = await encodeAll();
    for (let attempt = 0; r && !r.ok && r.retry && attempt < 3; attempt++) {
      for (const d of decs.values()) closeDec(d);
      decs.clear();
      onProgress(0, total);
      r = await encodeAll();
    }
    if (!r) return null;
    if (!r.ok) throw new Error(r.error || 'FFmpeg failed');
    onProgress(total, total);
    return r.path!;
  } catch (e) {
    await b.exportFinish(true).catch(() => {});
    throw e;
  } finally {
    for (const d of decs.values()) closeDec(d);
    void b.closeSampleFiles?.();
    (comp.gl.getExtension('WEBGL_lose_context') as any)?.loseContext();
    player.suspended = false;
    player.invalidate();
  }
}
