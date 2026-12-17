// Minimal MP4 / MOV demuxer for export decoding with WebCodecs.
// Reads the video track's sample table (where each compressed frame is in the file, its time, whether it is a
// keyframe), its decoder setup (avcC / hvcC) and its display rotation. Fragmented files and codecs other than
// H.264 / HEVC return null, and the exporter falls back to FFmpeg for them.
const fs = require('fs');

function readAt(fd, pos, len) {
  const b = Buffer.allocUnsafe(len);
  const n = fs.readSync(fd, b, 0, len, pos);
  return n === len ? b : b.subarray(0, n);
}

/** Child boxes of `buf` between `start` and `end`: [{type, start (payload), end}]. */
function boxes(buf, start, end) {
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    let hdr = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(p + 8)); hdr = 16; } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) break;
    out.push({ type, start: p + hdr, end: p + size });
    p += size;
  }
  return out;
}
const child = (buf, box, type) => box && boxes(buf, box.start, box.end).find((b) => b.type === type);
const path_ = (buf, box, ...types) => { let b = box; for (const t of types) { b = child(buf, b, t); if (!b) return null; } return b; };

function hevcCodec(c) {
  const space = c[1] >> 6, tier = (c[1] >> 5) & 1, idc = c[1] & 31;
  let compat = c.readUInt32BE(2), rev = 0;
  for (let i = 0; i < 32; i++) { rev = (rev << 1) | (compat & 1); compat >>>= 1; }
  const cons = [...c.subarray(6, 12)];
  while (cons.length && cons[cons.length - 1] === 0) cons.pop();
  return `hvc1.${['', 'A', 'B', 'C'][space]}${idc}.${(rev >>> 0).toString(16)}.${tier ? 'H' : 'L'}${c[12]}${cons.map((x) => '.' + x.toString(16)).join('')}`;
}

/** Read a file's video track. Returns null if it can't be handled here. */
function demux(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    let moov = null;
    for (let p = 0; p + 8 <= size;) {
      const h = readAt(fd, p, 16);
      let bs = h.readUInt32BE(0);
      const type = h.toString('latin1', 4, 8);
      if (bs === 1) bs = Number(h.readBigUInt64BE(8)); else if (bs === 0) bs = size - p;
      if (bs < 8) return null;
      if (type === 'moof') return null; // fragmented
      if (type === 'moov') moov = readAt(fd, p, bs);
      p += bs;
    }
    if (!moov) return null;
    const root = { start: 8, end: moov.length };
    const mvhd = child(moov, root, 'mvhd');
    const movieTs = mvhd ? moov.readUInt32BE(mvhd.start + (moov[mvhd.start] === 1 ? 20 : 12)) : 1000;
    for (const trak of boxes(moov, root.start, root.end).filter((b) => b.type === 'trak')) {
      const hdlr = path_(moov, trak, 'mdia', 'hdlr');
      if (!hdlr || moov.toString('latin1', hdlr.start + 8, hdlr.start + 12) !== 'vide') continue;
      const stbl = path_(moov, trak, 'mdia', 'minf', 'stbl');
      const mdhd = path_(moov, trak, 'mdia', 'mdhd');
      const tkhd = child(moov, trak, 'tkhd');
      if (!stbl || !mdhd || !tkhd) return null;
      const ts = moov.readUInt32BE(mdhd.start + (moov[mdhd.start] === 1 ? 20 : 12));
      // display matrix -> clockwise rotation to apply for display
      const m0 = tkhd.start + (moov[tkhd.start] === 1 ? 52 : 40);
      const a = moov.readInt32BE(m0), b = moov.readInt32BE(m0 + 4), c = moov.readInt32BE(m0 + 12), d = moov.readInt32BE(m0 + 16);
      let rotation = 0;
      if (a === 0 && b > 0 && c < 0 && d === 0) rotation = 90;
      else if (a < 0 && b === 0 && c === 0 && d < 0) rotation = 180;
      else if (a === 0 && b < 0 && c > 0 && d === 0) rotation = 270;
      else if (!(a > 0 && b === 0 && c === 0 && d > 0)) return null; // mirrored or skewed

      // sample description
      const stsd = child(moov, stbl, 'stsd');
      const entry = stsd && boxes(moov, stsd.start + 8, stsd.end)[0];
      if (!entry) return null;
      const fourcc = entry.type;
      const codedWidth = moov.readUInt16BE(entry.start + 24), codedHeight = moov.readUInt16BE(entry.start + 26);
      const kids = boxes(moov, entry.start + 78, entry.end);
      let codec, description;
      if (fourcc === 'avc1' || fourcc === 'avc3') {
        const cfg = kids.find((k) => k.type === 'avcC');
        if (!cfg) return null;
        description = moov.subarray(cfg.start, cfg.end);
        codec = 'avc1.' + [...description.subarray(1, 4)].map((x) => x.toString(16).padStart(2, '0')).join('');
      } else if (fourcc === 'hvc1' || fourcc === 'hev1') {
        const cfg = kids.find((k) => k.type === 'hvcC');
        if (!cfg) return null;
        description = moov.subarray(cfg.start, cfg.end);
        codec = hevcCodec(description);
      } else return null;

      // sample table
      const get = (t) => child(moov, stbl, t);
      const stsz = get('stsz'), stsc = get('stsc'), stts = get('stts');
      const stco = get('stco'), co64 = get('co64'), stss = get('stss'), ctts = get('ctts');
      if (!stsz || !stsc || !stts || !(stco || co64)) return null;
      const n = moov.readUInt32BE(stsz.start + 8);
      const fixed = moov.readUInt32BE(stsz.start + 4);
      const sizes = new Uint32Array(n);
      for (let i = 0; i < n; i++) sizes[i] = fixed || moov.readUInt32BE(stsz.start + 12 + i * 4);
      const chunks = [];
      if (co64) { const cn = moov.readUInt32BE(co64.start + 4); for (let i = 0; i < cn; i++) chunks.push(Number(moov.readBigUInt64BE(co64.start + 8 + i * 8))); }
      else { const cn = moov.readUInt32BE(stco.start + 4); for (let i = 0; i < cn; i++) chunks.push(moov.readUInt32BE(stco.start + 8 + i * 4)); }
      const offsets = new Float64Array(n);
      const sc = moov.readUInt32BE(stsc.start + 4);
      for (let e = 0, s = 0; e < sc; e++) {
        const q = stsc.start + 8 + e * 12;
        const first = moov.readUInt32BE(q) - 1, per = moov.readUInt32BE(q + 4);
        const last = e + 1 < sc ? moov.readUInt32BE(q + 12) - 1 : chunks.length;
        for (let ch = first; ch < last && s < n; ch++) {
          let off = chunks[ch];
          for (let k = 0; k < per && s < n; k++) { offsets[s] = off; off += sizes[s]; s++; }
        }
      }
      const dts = new Float64Array(n);
      const tc = moov.readUInt32BE(stts.start + 4);
      for (let e = 0, s = 0, t = 0; e < tc; e++) {
        const cnt = moov.readUInt32BE(stts.start + 8 + e * 8), delta = moov.readUInt32BE(stts.start + 12 + e * 8);
        for (let k = 0; k < cnt && s < n; k++) { dts[s++] = t; t += delta; }
      }
      const pts = new Float64Array(n);
      for (let i = 0; i < n; i++) pts[i] = dts[i];
      if (ctts) {
        const v1 = moov[ctts.start] === 1, cc = moov.readUInt32BE(ctts.start + 4);
        for (let e = 0, s = 0; e < cc; e++) {
          const cnt = moov.readUInt32BE(ctts.start + 8 + e * 8);
          const off = v1 ? moov.readInt32BE(ctts.start + 12 + e * 8) : moov.readUInt32BE(ctts.start + 12 + e * 8);
          for (let k = 0; k < cnt && s < n; k++) pts[s++] += off;
        }
      }
      const key = new Uint8Array(n);
      if (stss) { const kc = moov.readUInt32BE(stss.start + 4); for (let i = 0; i < kc; i++) { const k = moov.readUInt32BE(stss.start + 8 + i * 4) - 1; if (k < n) key[k] = 1; } }
      else key.fill(1);
      // edit list: an empty first edit delays the track, a media time skips its start (as FFmpeg does)
      let shift = 0, delay = 0;
      const elst = path_(moov, trak, 'edts', 'elst');
      if (elst) {
        const v1 = moov[elst.start] === 1, ec = moov.readUInt32BE(elst.start + 4), es = v1 ? 20 : 12;
        for (let e = 0; e < ec; e++) {
          const q = elst.start + 8 + e * es;
          const dur = v1 ? Number(moov.readBigUInt64BE(q)) : moov.readUInt32BE(q);
          const mt = v1 ? Number(moov.readBigInt64BE(q + 8)) : moov.readInt32BE(q + 4);
          if (mt === -1) { delay += dur / movieTs; continue; }
          shift = mt; break;
        }
      }
      const time = new Float64Array(n); // presentation time in seconds
      for (let i = 0; i < n; i++) time[i] = (pts[i] - shift) / ts + delay;
      return { codec, description: new Uint8Array(description), codedWidth, codedHeight, rotation, time, offsets, sizes, key };
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { demux };
