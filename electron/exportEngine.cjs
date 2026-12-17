// Export engine (main process): picks the fastest working video encoder, decodes clips for export,
// and feeds the renderer's frames to FFmpeg.
//
// Frames travel as planar YUV 4:2:0 (12 bits a pixel), each in its own exact-size buffer, so Electron's IPC
// copies only that frame (a view on a bigger buffer would make it copy the whole buffer).
// Encoders are tried fastest first (NVIDIA NVENC, Intel Quick Sync, AMD AMF, then the CPU) with a 2-frame
// test encode at the real size. The result is remembered for the session, and a failing encoder is skipped.
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Runs in the editor window's preload (Node, same process as the renderer), so frames reach the compositor
// with one in-process copy instead of a trip through Electron's IPC (about 40 ms for a 4K frame each way).
module.exports = function exportEngine({ log = () => {} } = {}) {
  let ff = null; // FFmpeg paths and the audio graph, looked up on first use (keeps window start-up fast)
  const tools = () => ff || (ff = require('./ffshared.cjs'));
  const FFMPEG_ = () => tools().FFMPEG;

  // ---------- encoder detection ----------
  // q = { crf } or { kbps }. Every entry returns the codec args; quality is mapped to each encoder's own scale.
  const rate = (q, cqArgs) => (q.kbps ? ['-b:v', `${q.kbps}k`, '-maxrate', `${Math.round(q.kbps * 1.5)}k`, '-bufsize', `${q.kbps * 2}k`] : cqArgs);
  const ENCODERS = {
    h264: [
      // cq = crf + 3 with B-frames and look-ahead matched x264 medium's VMAF at the same CRF (4K test, 2026-12-06)
      { id: 'h264_nvenc', label: 'NVIDIA GPU', args: (q) => ['-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', ...rate(q, ['-cq', String(q.crf + 3), '-b:v', '0']), '-bf', '3', '-rc-lookahead', '20', '-spatial-aq', '1', '-profile:v', 'high', '-pix_fmt', 'yuv420p'] },
      { id: 'h264_qsv', label: 'Intel GPU', args: (q) => ['-c:v', 'h264_qsv', '-preset', 'medium', ...rate(q, ['-global_quality', String(q.crf)]), '-profile:v', 'high', '-pix_fmt', 'nv12'] },
      { id: 'h264_amf', label: 'AMD GPU', args: (q) => ['-c:v', 'h264_amf', '-quality', 'quality', ...rate(q, ['-rc', 'cqp', '-qp_i', String(q.crf), '-qp_p', String(q.crf + 2)]), '-pix_fmt', 'nv12'] },
      { id: 'libx264', label: 'CPU', args: (q) => ['-c:v', 'libx264', '-preset', 'medium', ...rate(q, ['-crf', String(q.crf)]), '-pix_fmt', 'yuv420p', '-profile:v', 'high'] },
    ],
    hevc: [
      { id: 'hevc_nvenc', label: 'NVIDIA GPU', args: (q) => ['-c:v', 'hevc_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', ...rate(q, ['-cq', String(q.crf + 4), '-b:v', '0']), '-spatial-aq', '1', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1'] },
      { id: 'hevc_qsv', label: 'Intel GPU', args: (q) => ['-c:v', 'hevc_qsv', '-low_power', '0', ...rate(q, ['-global_quality', String(q.crf + 4)]), '-pix_fmt', 'nv12', '-tag:v', 'hvc1'] },
      { id: 'hevc_amf', label: 'AMD GPU', args: (q) => ['-c:v', 'hevc_amf', '-quality', 'quality', ...rate(q, ['-rc', 'cqp', '-qp_i', String(q.crf + 4), '-qp_p', String(q.crf + 6)]), '-pix_fmt', 'nv12', '-tag:v', 'hvc1'] },
      { id: 'libx265', label: 'CPU', args: (q) => ['-c:v', 'libx265', '-preset', 'medium', ...rate(q, ['-crf', String(q.crf + 4)]), '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-x265-params', 'log-level=error'] },
    ],
    av1: [
      { id: 'av1_nvenc', label: 'NVIDIA GPU', args: (q) => ['-c:v', 'av1_nvenc', '-preset', 'p5', '-rc', 'vbr', ...rate(q, ['-cq', String(Math.round(q.crf * 1.4)), '-b:v', '0']), '-pix_fmt', 'yuv420p'] },
      { id: 'av1_qsv', label: 'Intel GPU', args: (q) => ['-c:v', 'av1_qsv', ...rate(q, ['-global_quality', String(Math.round(q.crf * 1.4))]), '-pix_fmt', 'nv12'] },
      { id: 'libsvtav1', label: 'CPU', args: (q) => ['-c:v', 'libsvtav1', '-preset', '8', ...rate(q, ['-crf', String(Math.round(q.crf * 1.4))]), '-pix_fmt', 'yuv420p'] },
    ],
  };
  const tested = new Map(); // `${id}|${w}x${h}` -> true/false
  const broken = new Set(); // encoders that failed during an export this session

  // 2 frames of test pattern at the real size: catches missing drivers, size limits and busy sessions
  function works(enc, w, h) {
    const key = `${enc.id}|${w}x${h}`;
    if (tested.has(key)) return tested.get(key);
    const r = spawnSync(FFMPEG_(), ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${w}x${h}:rate=30`, '-frames:v', '2', ...enc.args({ crf: 20 }), '-f', 'null', '-'],
      { windowsHide: true, timeout: 20000 });
    const ok = r.status === 0;
    if (!ok) log(`encoder ${enc.id} unavailable at ${w}x${h}: ${String(r.stderr || r.error || '').slice(-300)}`);
    tested.set(key, ok);
    return ok;
  }
  function pickEncoder(codec, w, h, software) {
    const list = ENCODERS[codec] || ENCODERS.h264;
    for (const enc of list) {
      if (broken.has(enc.id)) continue;
      if (software && enc.label !== 'CPU') continue;
      if (enc.label === 'CPU' || works(enc, w, h)) return enc;
    }
    return list[list.length - 1];
  }

  // hardware decoding for the export decoders: NVIDIA (NVDEC) when it works, else the CPU
  let hwdec;
  function hwDecoder() {
    if (hwdec !== undefined) return hwdec;
    hwdec = null;
    const tmp = path.join(os.tmpdir(), `reelstudio-hwtest-${process.pid}.mp4`);
    try {
      const mk = spawnSync(FFMPEG_(), ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30', '-frames:v', '10', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', tmp], { windowsHide: true, timeout: 20000 });
      if (mk.status === 0) {
        const r = spawnSync(FFMPEG_(), ['-v', 'error', '-hwaccel', 'cuda', '-i', tmp, '-f', 'null', '-'], { windowsHide: true, timeout: 20000 });
        if (r.status === 0 && !String(r.stderr).trim()) hwdec = 'cuda';
      }
    } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    log(`export decoding: ${hwdec || 'cpu'}`);
    return hwdec;
  }

  // ---------- decoders: FFmpeg decodes each clip at the export frame rate ----------
  // what the source frames look like: alpha (decode to RGBA), and whether they are already plain BT.709
  // 4:2:0 at some size (then nothing but the format change is needed when no resize is asked for)
  const infoCache = new Map();
  function sourceInfo(file) {
    if (infoCache.has(file)) return infoCache.get(file);
    const info = { alpha: false, w: 0, h: 0, plain709: false };
    try {
      const r = spawnSync(tools().FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=pix_fmt,width,height,color_space,color_range:stream_side_data=rotation', '-of', 'json', file], { windowsHide: true, timeout: 10000 });
      const st = JSON.parse(String(r.stdout)).streams[0] || {};
      const rot = Math.abs(Number((st.side_data_list || []).find((x) => 'rotation' in x)?.rotation || 0)) % 180 === 90;
      info.alpha = /^(yuva|rgba|bgra|argb|abgr|gbrap|ya)/.test(st.pix_fmt || '');
      info.w = rot ? st.height : st.width; info.h = rot ? st.width : st.height;
      info.plain709 = /^(yuv420p|yuvj420p|nv12)$/.test(st.pix_fmt || '') && st.pix_fmt !== 'yuvj420p'
        && (!st.color_space || st.color_space === 'bt709') && (!st.color_range || st.color_range === 'tv');
    } catch {}
    infoCache.set(file, info);
    return info;
  }

  const decoders = new Map();
  function spawnDecoder(d) {
    const { file, srcStart, srcDuration, speed, fps, width, height, yuv, hw, sameSize } = d.o;
    const conv = yuv
      ? (sameSize ? 'format=yuv420p' : `scale=${width}:${height}:flags=bicubic:out_color_matrix=bt709:out_range=tv,format=yuv420p`)
      : `scale=${width}:${height}:flags=bicubic,format=rgba`;
    const vf = `setpts=(PTS-STARTPTS)/${speed},fps=${fps},${conv}`;
    const args = ['-v', 'error', ...(hw ? ['-hwaccel', hw] : []), '-ss', srcStart.toFixed(6), '-i', file, '-t', srcDuration.toFixed(6), '-an', '-vf', vf, '-f', 'rawvideo', 'pipe:1'];
    const proc = spawn(FFMPEG_(), args, { windowsHide: true });
    d.proc = proc; d.cur = null; d.curLen = 0; d.ended = false; d.got = 0; d.err = '';
    const wake = () => { const w = d.waiters.splice(0); w.forEach((f) => f()); };
    proc.stdout.on('data', (c) => {
      if (d.proc !== proc) return;
      let off = 0;
      while (off < c.length) {
        if (!d.cur) { d.cur = Buffer.allocUnsafeSlow(d.size); d.curLen = 0; } // own ArrayBuffer of exactly one frame
        const n = Math.min(d.size - d.curLen, c.length - off);
        c.copy(d.cur, d.curLen, off, off + n);
        d.curLen += n; off += n;
        if (d.curLen === d.size) { d.queue.push(d.cur); d.cur = null; d.got++; }
      }
      if (d.queue.length >= 4) proc.stdout.pause();
      wake();
    });
    proc.stdout.on('end', () => { if (d.proc !== proc) return; d.ended = true; wake(); });
    proc.stderr.on('data', (c) => (d.err += c));
    proc.on('error', (e) => { d.err += String(e); d.ended = true; wake(); });
  }

  function decoderOpen(o) {
    const { id, path: file, width, height } = o;
    const info = sourceInfo(file);
    const yuv = !info.alpha;
    const sameSize = info.plain709 && info.w === width && info.h === height;
    const d = { o: { ...o, file, yuv, sameSize, hw: yuv ? hwDecoder() : null }, size: yuv ? (width * height * 3) / 2 : width * height * 4, queue: [], waiters: [], last: null };
    spawnDecoder(d);
    decoders.set(id, d);
    return { fmt: yuv ? 'yuv' : 'rgba' };
  }

  /** The next frame, skipping `skip` frames first without sending them. Past the end: the last frame again. */
  async function decoderFrame(id, skip = 0) {
    const d = decoders.get(id);
    if (!d) throw new Error('decoder not open');
    for (let k = 0; k <= skip; k++) {
      if (!d.queue.length && d.proc) d.proc.stdout.resume(); // paused while the queue was full: let FFmpeg continue
      while (!d.queue.length && !d.ended) await new Promise((r) => d.waiters.push(r));
      // hardware decoding failed before the first frame: decode this clip on the CPU instead
      if (!d.queue.length && d.ended && !d.got && d.o.hw) {
        log(`hardware decode failed, using the CPU: ${d.err.slice(-300)}`);
        d.o.hw = null; spawnDecoder(d); k--; continue;
      }
      if (d.queue.length) d.last = d.queue.shift();
      else break;
    }
    if (d.queue.length < 2 && d.proc) d.proc.stdout.resume();
    if (!d.last) throw new Error(`Could not decode video: ${d.err.slice(-500)}`);
    return d.last;
  }

  function decoderClose(id) {
    const d = decoders.get(id);
    if (d) { try { d.proc.kill(); } catch {} decoders.delete(id); }
    return true;
  }

  // ---------- encoder: renderer sends finished frames, FFmpeg encodes them and mixes the audio ----------
  let job = null;

  async function exportStart(opts) {
    if (job) throw new Error('An export is already running');
    const { outPath, width, height, fps, duration, audio, crf, codec = 'h264', bitrateKbps, audioFormat, input = 'rgba', software = false } = opts;
    const enc = pickEncoder(codec, width, height, software);
    const yuv = input === 'yuv';
    const frameBytes = yuv ? (width * height * 3) / 2 : width * height * 4;
    const args = ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', yuv ? 'yuv420p' : 'rgba', '-s', `${width}x${height}`, '-r', String(fps),
      ...(yuv ? ['-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'] : []), '-i', 'pipe:0'];
    const { audioGraph, AUDIO_CODEC } = tools();
    const g = audio && audio.length ? audioGraph(audio, 1) : null;
    const script = g ? g.script : null;
    if (g) {
      const mov = /\.mov$/i.test(outPath);
      const ac = mov && audioFormat === 'wav' ? AUDIO_CODEC.wav : ['-c:a', 'aac', '-b:a', '256k'];
      args.push(...g.inputs, ...g.args, '-map', '0:v', '-map', '[aout]', ...ac);
    } else {
      args.push('-map', '0:v');
    }
    if (!yuv) args.push('-vf', 'vflip');
    args.push(...enc.args(bitrateKbps ? { kbps: bitrateKbps } : { crf: crf || 18 }),
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
      '-r', String(fps), '-t', duration.toFixed(4), '-movflags', '+faststart', outPath);
    log(`export ${width}x${height}@${fps} with ${enc.id}`);

    const proc = spawn(FFMPEG_(), args, { windowsHide: true });
    let err = '';
    proc.stderr.on('data', (d) => (err += d));
    const done = new Promise((resolve) => proc.on('close', (code) => { if (script) try { fs.unlinkSync(script); } catch {} resolve({ code, err }); }));
    proc.stdin.on('error', () => {});
    job = { proc, done, outPath, exited: false, err: () => err, frameBytes, enc };
    const thisJob = job;
    done.then(() => { thisJob.exited = true; });
    return { encoder: enc.id, label: enc.label };
  }

  async function exportFrame(buf) {
    if (!job) throw new Error('No export running');
    const j = job;
    if (j.exited) throw new Error(`FFmpeg stopped: ${j.err().slice(-1500)}`);
    // the renderer's buffer may be padded: send exactly one frame
    const b = Buffer.from(buf.buffer, buf.byteOffset, Math.min(buf.byteLength, j.frameBytes));
    const ok = j.proc.stdin.write(b);
    // if FFmpeg dies, 'drain' never comes: stop waiting when the process closes
    if (!ok) await new Promise((r) => { j.proc.stdin.once('drain', r); j.done.then(r); });
    if (j.exited) throw new Error(`FFmpeg stopped: ${j.err().slice(-1500)}`);
    return true;
  }

  async function exportFinish(cancel) {
    if (!job) return { ok: false, error: 'No export running' };
    const j = job; job = null;
    if (cancel) { j.proc.kill(); await j.done; try { fs.unlinkSync(j.outPath); } catch {} return { ok: false, error: 'cancelled' }; }
    j.proc.stdin.end();
    const { code, err } = await j.done;
    if (code === 0) return { ok: true, path: j.outPath, encoder: j.enc.id };
    // a GPU encoder that fails mid-export is not used again this session; the renderer retries with the next one
    const retry = j.enc.label !== 'CPU';
    if (retry) broken.add(j.enc.id);
    try { fs.unlinkSync(j.outPath); } catch {}
    return { ok: false, error: err.slice(-2000), retry };
  }

  /** A reload abandons any export or decoders the old page started. */
  function reset() {
    if (job) { try { job.proc.kill(); } catch {} job = null; }
    for (const [id, d] of decoders) { try { d.proc.kill(); } catch {} decoders.delete(id); }
  }

  return { decoderOpen, decoderFrame, decoderClose, exportStart, exportFrame, exportFinish, reset };
};
