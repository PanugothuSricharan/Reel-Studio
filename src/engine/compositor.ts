import type { Material, Project, Segment } from '../model/types';
import { MASK_TYPES, BLEND_MODES } from '../model/types';
import { material, previousOnTrack, segmentAt, srcOffset } from '../model/ops';
import { animatedTransform, clamp } from './animate';
import { pool } from './mediaPool';
import { COMPOSITE_FRAG, COPY_FRAG, LAYER_FRAG, PACK_YUV_FRAG, ROTATE_FRAG, TRANSITION_FRAG, TRANSITION_IDS, VERT, YUV2RGB_FRAG } from './shaders';
import { activeWord, drawText, wordProgress } from './textRender';
import { drawShape } from './shapeRender';
import { fontVersion } from './fonts';

const hex3 = (h: string | undefined, d: [number, number, number]): [number, number, number] => {
  if (!h) return d;
  const n = parseInt(h.replace('#', ''), 16);
  return Number.isNaN(n) ? d : [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

type Prog = { p: WebGLProgram; u: Record<string, WebGLUniformLocation | null> };
type Target = { fb: WebGLFramebuffer; tex: WebGLTexture };

/** A segment that is visible at a time, and the local time inside it. */
export interface ActiveVisual { seg: Segment; local: number }

/** Everything visible at `time`, bottom layer first, with transition pairs. */
export function visibleAt(p: Project, time: number): { a: ActiveVisual; b?: ActiveVisual; progress: number; type: string }[] {
  const out: { a: ActiveVisual; b?: ActiveVisual; progress: number; type: string }[] = [];
  for (let i = p.tracks.length - 1; i >= 0; i--) {
    const t = p.tracks[i];
    if (t.kind === 'audio' || t.hidden) continue;
    const seg = segmentAt(t, time);
    if (!seg) continue;
    const local = time - seg.start;
    const tr = seg.transitionIn;
    const prev = tr.type !== 'none' ? previousOnTrack(t, seg) : undefined;
    if (prev && local < tr.duration) {
      out.push({ a: { seg: prev, local: time - prev.start }, b: { seg, local }, progress: local / tr.duration, type: tr.type });
    } else out.push({ a: { seg, local }, progress: 0, type: 'none' });
  }
  return out;
}

/** Source time inside the media file for a segment at a local time. */
export function sourceTime(seg: Segment, mat: Material | undefined, local: number) {
  const t = seg.srcStart + srcOffset(seg, local);
  return mat ? clamp(t, 0, Math.max(0, mat.duration - 0.001)) : t;
}

/** Playback work saving (switchable for measuring): skip copying video frames that haven't changed. */
export const FRAME_SKIP = { on: true, uploads: 0 };

export class Compositor {
  gl: WebGL2RenderingContext;
  private layer!: Prog; private comp!: Prog; private trans!: Prog; private copy!: Prog;
  private quad: WebGLBuffer;
  private accum: Target[] = []; private la!: Target; private lb!: Target; private lt!: Target;
  private w = 0; private h = 0;
  private texes = new Map<string, WebGLTexture>();
  private textCanvases = new Map<string, { canvas: HTMLCanvasElement; key: string }>();
  /** Where each layer was drawn in the last frame (fractions of the canvas), bottom first. */
  rects: { id: string; cx: number; cy: number; w: number; h: number; rot: number }[] = [];
  /** Decoded frames supplied by the exporter, used instead of the <video> element. */
  rawFrames = new Map<string, { data?: Uint8Array; frame?: VideoFrame; rot?: number; w: number; h: number; fmt?: 'yuv' | 'rgba' | 'frame' }>();
  // export only: YUV upload and YUV readback (created on first use)
  private yuvProg?: Prog; private packProg?: Prog; private planes?: WebGLTexture[]; private scratchFb?: WebGLFramebuffer;
  private pack?: { fb: WebGLFramebuffer; tex: WebGLTexture; tw: number; th: number };
  private yuvShared = new Map<object, WebGLTexture>(); // this frame: decoded frame -> its RGBA texture
  private rotProg?: Prog; private frameTex?: WebGLTexture; // export: WebCodecs frames (upload, then rotate / scale)
  private lastTex?: WebGLTexture; private lastBg: [number, number, number] = [0, 0, 0];

  constructor(public canvas: HTMLCanvasElement | OffscreenCanvas) {
    const gl = canvas.getContext('webgl2', { premultipliedAlpha: true, alpha: false, antialias: false, preserveDrawingBuffer: true }) as WebGL2RenderingContext;
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = gl;
    this.layer = this.program(LAYER_FRAG);
    this.comp = this.program(COMPOSITE_FRAG);
    this.trans = this.program(TRANSITION_FRAG);
    this.copy = this.program(COPY_FRAG);
    this.quad = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  }

  private program(frag: string): Prog {
    const gl = this.gl;
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader error');
      return s;
    };
    const p = gl.createProgram()!;
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, frag));
    gl.bindAttribLocation(p, 0, 'aPos');
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || 'link error');
    const u: Record<string, WebGLUniformLocation | null> = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const info = gl.getActiveUniform(p, i)!; u[info.name] = gl.getUniformLocation(p, info.name); }
    return { p, u };
  }

  private target(): Target {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, this.w, this.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    this.texParams();
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { fb, tex };
  }

  private texParams() {
    const gl = this.gl;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  private resize(w: number, h: number) {
    if (w === this.w && h === this.h) return;
    const gl = this.gl;
    for (const t of [...this.accum, this.la, this.lb, this.lt].filter(Boolean)) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); }
    this.w = w; this.h = h;
    this.canvas.width = w; this.canvas.height = h;
    this.accum = [this.target(), this.target()];
    this.la = this.target(); this.lb = this.target(); this.lt = this.target();
  }

  private draw(prog: Prog, target: WebGLFramebuffer | null) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.viewport(0, 0, this.w, this.h);
    gl.useProgram(prog.p);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private bindTex(unit: number, tex: WebGLTexture, loc: WebGLUniformLocation | null) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(loc, unit);
  }

  /** Upload the current picture of a segment. Returns its size, or null if nothing to show yet. */
  private upload(p: Project, seg: Segment, local: number, scale: number): { w: number; h: number; tex: WebGLTexture } | null {
    const gl = this.gl;
    let tex = this.texes.get(seg.id);
    const fresh = !tex;
    if (!tex) { tex = gl.createTexture()!; gl.bindTexture(gl.TEXTURE_2D, tex); this.texParams(); this.texes.set(seg.id, tex); }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);

    if (seg.kind === 'text' && seg.text) {
      const tr = animatedTransform(seg, local);
      const active = activeWord(seg.words, local);
      const wp = wordProgress(seg.text, seg.words, local, tr.words, seg.animIn.duration);
      // only words still coming in change the picture: round so a settled caption is not redrawn every frame
      const wkey = wp ? wp.map((v) => (v <= 0 ? 0 : v >= 1 ? 1 : Math.round(v * 60) / 60)).join(',') : '';
      const key = JSON.stringify([seg.text, scale, active, Math.round(tr.reveal * 200), wkey, fontVersion]);
      let tc = this.textCanvases.get(seg.id);
      if (!tc) { tc = { canvas: document.createElement('canvas'), key: '' }; this.textCanvases.set(seg.id, tc); }
      if (tc.key !== key || fresh) {
        drawText(tc.canvas, seg.text, p.width, scale, active, tr.reveal, wp);
        tc.key = key;
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, tc.canvas);
        (tex as any)._mip = false;
      }
      return { w: tc.canvas.width, h: tc.canvas.height, tex };
    }
    if (seg.kind === 'shape' && seg.shape) {
      const tr = animatedTransform(seg, local);
      const key = JSON.stringify([seg.shape, scale, p.width, p.height, Math.round(tr.draw * 240)]);
      let tc = this.textCanvases.get(seg.id);
      if (!tc) { tc = { canvas: document.createElement('canvas'), key: '' }; this.textCanvases.set(seg.id, tc); }
      if (tc.key !== key || fresh) {
        drawShape(tc.canvas, seg.shape, p.width, p.height, scale, tr.draw);
        tc.key = key;
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, tc.canvas);
        (tex as any)._mip = false;
      }
      return { w: tc.canvas.width, h: tc.canvas.height, tex };
    }
    const raw = this.rawFrames.get(seg.id);
    if (raw && raw.fmt === 'frame' && raw.frame) {
      const shared = this.yuvShared.get(raw.frame);
      if (shared) return { w: raw.w, h: raw.h, tex: shared };
      this.frameToTex(raw.frame, raw.rot ?? 0, raw.w, raw.h, tex);
      this.yuvShared.set(raw.frame, tex);
      (tex as any)._mip = false;
      return { w: raw.w, h: raw.h, tex };
    }
    if (raw && raw.fmt === 'yuv') {
      // copies of one clip at the same moment share the frame: convert it once
      const shared = this.yuvShared.get(raw.data!);
      if (shared) return { w: raw.w, h: raw.h, tex: shared };
      this.yuvToTex(raw.data!, raw.w, raw.h, tex);
      this.yuvShared.set(raw.data!, tex);
      (tex as any)._mip = false;
      return { w: raw.w, h: raw.h, tex };
    }
    if (raw) {
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, raw.w, raw.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, raw.data ?? null);
      (tex as any)._mip = false;
      return { w: raw.w, h: raw.h, tex };
    }
    const mat = material(p, seg.materialId);
    if (!mat) return null;
    const el = pool.get(seg, mat);
    if (el instanceof HTMLImageElement) {
      if (!el.complete || !el.naturalWidth) return fresh ? null : { w: mat.width, h: mat.height, tex };
      if (fresh || (tex as any)._src !== el.src) { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, el); (tex as any)._src = el.src; (tex as any)._mip = false; }
      return { w: el.naturalWidth, h: el.naturalHeight, tex };
    }
    const v = el as HTMLVideoElement & { _rsFrame?: number };
    if (v.readyState < 2 || !v.videoWidth) return (tex as any)._ok ? { w: (tex as any)._w, h: (tex as any)._h, tex } : null;
    // the video shows the same frame as last time (30 fps video, 60 Hz screen): no need to copy it again
    const t = tex as any;
    if (FRAME_SKIP.on && v._rsFrame !== undefined && t._ok && t._frame === v._rsFrame && t._el === v && t._w === v.videoWidth) return { w: t._w, h: t._h, tex };
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v);
    FRAME_SKIP.uploads++;
    Object.assign(tex, { _ok: true, _w: v.videoWidth, _h: v.videoHeight, _mip: false, _frame: v._rsFrame, _el: v });
    return { w: v.videoWidth, h: v.videoHeight, tex };
  }

  private drawLayer(p: Project, av: ActiveVisual, into: Target, time: number): boolean {
    const gl = this.gl;
    const scale = this.w / p.width;
    const src = this.upload(p, av.seg, av.local, scale);
    gl.bindFramebuffer(gl.FRAMEBUFFER, into.fb);
    gl.viewport(0, 0, this.w, this.h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!src) return false;
    const s = av.seg;
    const tr = animatedTransform(s, av.local);
    const drawn = s.kind === 'text' || s.kind === 'shape'; // already drawn at render size
    const cr = !drawn && s.crop ? s.crop : { l: 0, t: 0, r: 0, b: 0 };
    const cw = src.w * Math.max(0.02, 1 - cr.l - cr.r), chh = src.h * Math.max(0.02, 1 - cr.t - cr.b);
    const fit = drawn ? 1 : Math.min(this.w / cw, this.h / chh);
    const sw = cw * fit * tr.scale, sh = chh * fit * tr.scale;
    this.rects.push({ id: s.id, cx: 0.5 + tr.x, cy: 0.5 + tr.y, w: sw / this.w, h: sh / this.h, rot: tr.rotation });
    const u = this.layer.u;
    gl.useProgram(this.layer.p);
    this.bindTex(0, src.tex, u.uSrc);
    // mipmaps only when something needs a soft (blurred) read of the picture
    const fillOn = !drawn && s.bgFill === 'blur';
    const needMip = tr.blur > 0.001 || fillOn;
    if (needMip && !(src.tex as any)._mip) { gl.generateMipmap(gl.TEXTURE_2D); (src.tex as any)._mip = true; }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, needMip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    gl.uniform1f(u.uMip, needMip ? 1 : 0);
    gl.uniform1f(u.uBlur, clamp(tr.blur));
    gl.uniform4f(u.uCrop, cr.l, cr.t, cr.r, cr.b);
    const wp = tr.wipe;
    gl.uniform1f(u.uWipeOn, wp[0] > 0 || wp[1] > 0 || wp[2] < 1 || wp[3] < 1 ? 1 : 0);
    gl.uniform4f(u.uWipe, wp[0], wp[1], wp[2], wp[3]);
    const fr = s.frame;
    const m = Math.min(sw, sh);
    const masked = !!fr && (fr.shape === 'ellipse' || fr.radius > 0 || fr.feather > 0 || fr.border > 0);
    gl.uniform1f(u.uMasked, masked ? 1 : 0);
    gl.uniform1f(u.uShape, fr?.shape === 'ellipse' ? 1 : 0);
    gl.uniform1f(u.uRadius, (fr?.radius ?? 0) * m);
    gl.uniform1f(u.uFeather, (fr?.feather ?? 0) * m);
    gl.uniform1f(u.uBorder, (fr?.border ?? 0) * (this.w / p.width));
    gl.uniform1f(u.uShadow, fr?.shadow ?? 0);
    gl.uniform3f(u.uBorderColor, ...hex3(fr?.borderColor, [1, 1, 1]));
    gl.uniform1f(u.uBgFill, fillOn ? 1 : 0);
    const cover = Math.max(this.w / cw, this.h / chh);
    gl.uniform2f(u.uFillSize, cw * cover, chh * cover);
    const mk = s.kind !== 'text' ? s.mask : undefined;
    gl.uniform1i(u.uMaskType, mk ? Math.max(0, MASK_TYPES.indexOf(mk.type)) : 0);
    if (mk) {
      const mr = (mk.rotation * Math.PI) / 180;
      gl.uniform4f(u.uMaskBox, mk.x * sw, mk.y * sh, (mk.w * m) / 2, (mk.h * m) / 2);
      gl.uniform4f(u.uMaskRot, Math.cos(mr), Math.sin(mr), mk.feather * m * 0.35, (mk.radius * Math.min(mk.w, mk.h) * m) / 2);
      gl.uniform1f(u.uMaskInv, mk.invert ? 1 : 0);
    }
    const rad = (tr.rotation * Math.PI) / 180;
    gl.uniform2f(u.uCanvas, this.w, this.h);
    gl.uniform2f(u.uSrcSize, src.w, src.h);
    gl.uniform2f(u.uCenter, this.w / 2 + tr.x * this.w, this.h / 2 + tr.y * this.h);
    gl.uniform2f(u.uSize, sw, sh);
    gl.uniform2f(u.uRot, Math.cos(rad), Math.sin(rad));
    gl.uniform2f(u.uFlip, s.flipH ? 1 : 0, s.flipV ? 1 : 0);
    gl.uniform1f(u.uOpacity, clamp(tr.opacity));
    gl.uniform1f(u.uTime, time);
    const a = s.adjust;
    const set = (n: string, v: number) => gl.uniform1f(u[n], v);
    set('uExposure', a.exposure); set('uBrightness', a.brightness); set('uContrast', a.contrast); set('uSaturation', a.saturation);
    set('uVibrance', a.vibrance); set('uTemperature', a.temperature); set('uTint', a.tint); set('uHighlights', a.highlights);
    set('uShadows', a.shadows); set('uWhites', a.whites); set('uBlacks', a.blacks); set('uFade', a.fade); set('uSharpen', a.sharpen);
    set('uVignette', a.vignette); set('uGrain', a.grain);
    set('uChromaOn', s.chroma.enabled ? 1 : 0); set('uChromaIntensity', s.chroma.intensity); set('uChromaShadow', s.chroma.shadow); set('uChromaSpill', s.chroma.spill);
    gl.uniform3f(u.uChromaColor, ...s.chroma.color);
    this.draw(this.layer, into.fb);
    return true;
  }

  /** Render the frame at `time` at the given size. */
  render(p: Project, time: number, width: number, height: number) {
    const gl = this.gl;
    this.resize(Math.round(width), Math.round(height));
    gl.disable(gl.BLEND);
    this.rects = [];
    this.yuvShared.clear();
    let cur = 0;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.accum[0].fb);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    for (const item of visibleAt(p, time)) {
      let layerTarget = this.la;
      let blendSeg = item.a.seg;
      if (item.b) {
        const okA = this.drawLayer(p, item.a, this.la, time);
        const okB = this.drawLayer(p, item.b, this.lb, time);
        if (!okA && !okB) continue;
        const u = this.trans.u;
        gl.useProgram(this.trans.p);
        this.bindTex(0, this.la.tex, u.uA);
        this.bindTex(1, this.lb.tex, u.uB);
        gl.uniform2f(u.uCanvas, this.w, this.h);
        gl.uniform1f(u.uP, item.progress);
        gl.uniform1i(u.uType, TRANSITION_IDS[item.type] ?? 1);
        gl.uniform3f(u.uColor, ...hex3(item.b.seg.transitionIn.color, [0.98, 0.83, 0.12]));
        this.draw(this.trans, this.lt.fb);
        layerTarget = this.lt;
        blendSeg = item.b.seg;
      } else if (!this.drawLayer(p, item.a, this.la, time)) continue;

      const u = this.comp.u;
      gl.useProgram(this.comp.p);
      this.bindTex(0, this.accum[cur].tex, u.uDst);
      this.bindTex(1, layerTarget.tex, u.uLayer);
      gl.uniform2f(u.uCanvas, this.w, this.h);
      gl.uniform1i(u.uMode, Math.max(0, BLEND_MODES.indexOf(blendSeg.blend)));
      this.draw(this.comp, this.accum[1 - cur].fb);
      cur = 1 - cur;
    }

    const u = this.copy.u;
    gl.useProgram(this.copy.p);
    this.bindTex(0, this.accum[cur].tex, u.uTex);
    gl.uniform2f(u.uCanvas, this.w, this.h);
    const bg = parseInt(p.background.replace('#', ''), 16) || 0;
    gl.uniform3f(u.uBg, ((bg >> 16) & 255) / 255, ((bg >> 8) & 255) / 255, (bg & 255) / 255);
    this.draw(this.copy, null);
    this.lastTex = this.accum[cur].tex;
    this.lastBg = [((bg >> 16) & 255) / 255, ((bg >> 8) & 255) / 255, (bg & 255) / 255];
  }

  /** Bytes readYuv() fills (one yuv420p frame plus padding to whole texels). */
  yuvBytes(w = this.w, h = this.h) { const tw = w / 2, th = Math.ceil((w * h * 1.5) / (4 * tw)); return tw * th * 4; }

  /** Export: the last rendered frame as yuv420p (BT.709, limited range), converted on the GPU. */
  readYuv(buf: Uint8Array) {
    const gl = this.gl;
    const { tw, th } = this.packPass();
    gl.readPixels(0, 0, tw, th, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  // asynchronous readback: the copy into a GPU-side buffer runs while the next frame is decoded and drawn
  // (no fence polling: Chromium reports fences late, ~150 ms; reading one frame later is ~5 ms and the GPU is done by then)
  private pbos: { buf: WebGLBuffer; size: number; started: boolean }[] = [];
  /** Export: start reading the last rendered frame (yuv420p) into readback slot `slot`; finish with readYuvFinish. */
  readYuvStart(slot: number) {
    const gl = this.gl;
    const { tw, th } = this.packPass();
    const size = tw * th * 4;
    let pb = this.pbos[slot];
    if (!pb) { pb = this.pbos[slot] = { buf: gl.createBuffer()!, size: 0, started: false }; }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pb.buf);
    if (pb.size !== size) { gl.bufferData(gl.PIXEL_PACK_BUFFER, size, gl.STREAM_READ); pb.size = size; }
    gl.readPixels(0, 0, tw, th, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    pb.started = true;
    gl.flush();
  }
  /** Export: copy readback slot `slot` into `out` (call it after the next frame's readYuvStart). */
  async readYuvFinish(slot: number, out: Uint8Array) {
    const gl = this.gl, pb = this.pbos[slot];
    if (!pb || !pb.started) throw new Error('no readback started');
    pb.started = false;
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pb.buf);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  }

  /** Draws the last frame packed as yuv420p into the pack framebuffer (left bound). */
  private packPass() {
    const gl = this.gl;
    if (!this.lastTex) throw new Error('nothing rendered yet');
    const tw = this.w / 2, th = Math.ceil((this.w * this.h * 1.5) / (4 * tw));
    if (!this.packProg) this.packProg = this.program(PACK_YUV_FRAG);
    if (!this.pack || this.pack.tw !== tw || this.pack.th !== th) {
      if (this.pack) { gl.deleteTexture(this.pack.tex); gl.deleteFramebuffer(this.pack.fb); }
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, tw, th, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      const fb = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      this.pack = { fb, tex, tw, th };
    }
    const { p, u } = this.packProg;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.pack.fb);
    gl.viewport(0, 0, tw, th);
    gl.useProgram(p);
    this.bindTex(0, this.lastTex, u.uTex);
    gl.uniform3f(u.uBg, ...this.lastBg);
    gl.uniform1i(u.uW, this.w); gl.uniform1i(u.uH, this.h); gl.uniform1i(u.uTW, tw);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return { tw, th };
  }

  /** Export: upload a yuv420p frame as three planes and convert it to RGBA in `tex` on the GPU. */
  private yuvToTex(data: Uint8Array, w: number, h: number, tex: WebGLTexture) {
    const gl = this.gl;
    if (!this.yuvProg) this.yuvProg = this.program(YUV2RGB_FRAG);
    if (!this.planes) {
      this.planes = [0, 1, 2].map(() => { const t = gl.createTexture()!; gl.bindTexture(gl.TEXTURE_2D, t); this.texParams(); return t; });
      this.scratchFb = gl.createFramebuffer()!;
    }
    const cw = w / 2, ch = h / 2;
    const planes: [number, number, number, number][] = [[0, w, h, 0], [1, cw, ch, w * h], [2, cw, ch, w * h + cw * ch]];
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    for (const [i, pw, ph, off] of planes) {
      gl.bindTexture(gl.TEXTURE_2D, this.planes[i]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, pw, ph, 0, gl.RED, gl.UNSIGNED_BYTE, data.subarray(off, off + pw * ph));
    }
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if ((tex as any)._yw !== w || (tex as any)._yh !== h) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      Object.assign(tex, { _yw: w, _yh: h });
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.scratchFb!);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.viewport(0, 0, w, h);
    const { p, u } = this.yuvProg;
    gl.useProgram(p);
    this.bindTex(0, this.planes[0], u.uY); this.bindTex(1, this.planes[1], u.uU); this.bindTex(2, this.planes[2], u.uV);
    gl.uniform2f(u.uSize, w, h);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
  }

  /**
   * Export: a decoded VideoFrame (still on the graphics card) into `tex` at w x h, turned upright by its
   * rotation (degrees clockwise) and scaled down with a 4-sample filter when it shrinks by 2x or more.
   */
  private frameToTex(frame: VideoFrame, rot: number, w: number, h: number, tex: WebGLTexture) {
    const gl = this.gl;
    if (!this.rotProg) this.rotProg = this.program(ROTATE_FRAG);
    if (!this.frameTex) { this.frameTex = gl.createTexture()!; gl.bindTexture(gl.TEXTURE_2D, this.frameTex); this.texParams(); }
    if (!this.scratchFb) this.scratchFb = gl.createFramebuffer()!;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if ((tex as any)._yw !== w || (tex as any)._yh !== h) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      Object.assign(tex, { _yw: w, _yh: h });
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.scratchFb!);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.viewport(0, 0, w, h);
    const { p, u } = this.rotProg;
    gl.useProgram(p);
    this.bindTex(0, this.frameTex, u.uTex);
    const sideways = rot === 90 || rot === 270;
    const dispW = sideways ? frame.displayHeight : frame.displayWidth, dispH = sideways ? frame.displayWidth : frame.displayHeight;
    gl.uniform2f(u.uSize, w, h);
    gl.uniform1i(u.uRot, rot);
    gl.uniform1i(u.uTaps, w * 2 <= dispW + 1 || h * 2 <= dispH + 1 ? 1 : 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
  }

  readPixels(buf: Uint8Array) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(0, 0, this.w, this.h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
  }

  prune(alive: Set<string>) {
    for (const [id, t] of this.texes) if (!alive.has(id)) { this.gl.deleteTexture(t); this.texes.delete(id); this.textCanvases.delete(id); }
  }
}
