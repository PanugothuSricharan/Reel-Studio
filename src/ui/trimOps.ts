// Pro trim tools: ripple, roll, slip and slide (as in Premiere Pro / CapCut).
// Each works on a fresh copy of the project taken when the drag started, so dragging back and forth is exact.
// Linked partners (a video and its own sound) get the same edit, so audio and video stay in sync.
import type { Project, Segment, Track } from '../model/types';
import { findSeg, material, segEnd, sortTrack } from '../model/ops';
import { shiftAfter, trimFront } from './actions';

const MIN = 0.1; // shortest clip a trim may leave (s)
const EPS = 1e-3;
const curved = (s: Segment) => !!(s.speedCurve && s.speedCurve.length > 1);
const hasMedia = (s: Segment) => s.kind === 'video' || s.kind === 'audio';
/** Seconds of source left before / after the used part, in timeline seconds. */
function headroom(p: Project, s: Segment) {
  const m = material(p, s.materialId);
  if (!m || !hasMedia(s)) return { before: Infinity, after: Infinity };
  return { before: s.srcStart / s.speed, after: (m.duration - s.srcStart - s.duration * s.speed) / s.speed };
}
const neighbours = (t: Track, s: Segment) => ({
  prev: t.segments.find((x) => x.id !== s.id && Math.abs(segEnd(x) - s.start) < EPS),
  next: t.segments.find((x) => x.id !== s.id && Math.abs(x.start - segEnd(s)) < EPS),
});
/** The linked partner that lines up with this clip (same start and end), if linkage is on. */
function partnerOf(p: Project, s: Segment, linkage: boolean) {
  if (!linkage) return null;
  const id = s.linkedAudioId ?? s.linkedVideoId;
  const f = id ? findSeg(p, id) : null;
  return f && Math.abs(f.seg.start - s.start) < EPS && Math.abs(segEnd(f.seg) - segEnd(s)) < EPS ? f : null;
}

/** Plain trim of one edge. d > 0 moves the edge right. Returns the d that was allowed. */
export function limitTrim(p: Project, s: Segment, side: 'left' | 'right', d: number, ripple = false): number {
  const h = headroom(p, s);
  // a ripple keeps the clip's start where it is, so a clip at 0 s can still show more of its beginning
  if (side === 'left') return Math.min(Math.max(d, curved(s) ? 0 : -h.before, ripple ? -Infinity : -s.start), s.duration - MIN);
  return Math.max(Math.min(d, curved(s) ? 0 : h.after), MIN - s.duration);
}
/** The linked partner that shares this edge (its other edge may differ), if linkage is on. */
function partnerAt(p: Project, s: Segment, side: 'left' | 'right', linkage: boolean) {
  if (!linkage) return null;
  const id = s.linkedAudioId ?? s.linkedVideoId;
  const f = id ? findSeg(p, id) : null;
  return f && !f.track.locked && Math.abs(side === 'left' ? f.seg.start - s.start : segEnd(f.seg) - segEnd(s)) < EPS ? f : null;
}
/** The free room beside an edge on its own track: the clip next to it is a wall. */
function roomFor(t: Track, s: Segment, side: 'left' | 'right', d: number): number {
  const others = t.segments.filter((x) => x.id !== s.id);
  if (side === 'right') return Math.min(d, others.filter((x) => x.start >= segEnd(s) - EPS).reduce((m, x) => Math.min(m, x.start), Infinity) - segEnd(s));
  return Math.max(d, others.filter((x) => segEnd(x) <= s.start + EPS).reduce((m, x) => Math.max(m, segEnd(x)), 0) - s.start);
}
/**
 * Trim one edge and nothing else: the other edge and every other clip stay exactly where they are. It stops at the
 * end of the source and at the clip next to it. Linked sound that shares the edge is trimmed with it.
 */
export function trimEdge(p: Project, id: string, side: 'left' | 'right', d: number, linkage: boolean): number {
  const f = findSeg(p, id);
  if (!f) return 0;
  const all = [f, partnerAt(p, f.seg, side, linkage)].filter((g): g is NonNullable<typeof g> => !!g);
  for (const g of all) d = roomFor(g.track, g.seg, side, limitTrim(p, g.seg, side, d));
  if (Math.abs(d) < 1e-9) return 0;
  for (const g of all) {
    applyTrim(g.seg, side, d);
    if (g.seg.curveName && side === 'left') { g.seg.speedCurve = undefined; g.seg.curveName = undefined; } // a trimmed curve no longer matches
  }
  return d;
}
export function applyTrim(s: Segment, side: 'left' | 'right', d: number) {
  if (side === 'left') { trimFront(s, d); s.start += d; s.duration -= d; }
  else s.duration += d;
}

/** Ripple trim: the edge moves, the clip's start stays where it is and everything after closes up / opens up. */
export function rippleTrim(p: Project, id: string, side: 'left' | 'right', d: number, linkage: boolean): number {
  const f = findSeg(p, id);
  if (!f) return 0;
  const pf = partnerOf(p, f.seg, linkage);
  let dd = limitTrim(p, f.seg, side, d, true);
  if (pf) { const d2 = limitTrim(p, pf.seg, side, dd, true); if (Math.abs(d2) < Math.abs(dd)) dd = d2; } // the tighter of the two
  if (Math.abs(dd) < 1e-6) return 0;
  const change = side === 'left' ? -dd : dd;          // how much longer the clip gets
  const oldEnd = segEnd(f.seg);
  for (const g of [f, pf]) {
    if (!g) continue;
    if (side === 'left') { trimFront(g.seg, dd); g.seg.duration -= dd; } // start stays put
    else g.seg.duration += dd;
  }
  shiftAfter(p, f.track, oldEnd - EPS, change, new Set([f.seg.id, pf?.seg.id ?? '']));
  return dd;
}

/** Roll: the cut between two touching clips moves; the total length stays the same. d > 0 moves the cut right. */
export function rollEdit(p: Project, leftId: string, rightId: string, d: number, linkage: boolean): number {
  const a = findSeg(p, leftId), b = findSeg(p, rightId);
  if (!a || !b || curved(a.seg) || curved(b.seg)) return 0;
  const pa = partnerOf(p, a.seg, linkage), pb = partnerOf(p, b.seg, linkage);
  const pairs = [[a.seg, b.seg], ...(pa && pb && Math.abs(segEnd(pa.seg) - pb.seg.start) < EPS ? [[pa.seg, pb.seg]] : [])] as [Segment, Segment][];
  let dd = d;
  for (const [x, y] of pairs) {
    dd = Math.min(dd, headroom(p, x).after, y.duration - MIN);
    dd = Math.max(dd, MIN - x.duration, -headroom(p, y).before);
  }
  for (const [x, y] of pairs) { x.duration += dd; trimFront(y, dd); y.start += dd; y.duration -= dd; }
  return dd;
}

/** Slip: the clip stays in place and shows an earlier / later part of its source. d > 0 = content moves right. */
export function slipEdit(p: Project, id: string, d: number, linkage: boolean): number {
  const f = findSeg(p, id);
  if (!f || !hasMedia(f.seg) || curved(f.seg)) return 0;
  const pf = partnerOf(p, f.seg, linkage);
  let dd = d;
  for (const g of [f, pf]) { if (!g || !hasMedia(g.seg)) continue; const h = headroom(p, g.seg); dd = Math.max(Math.min(dd, h.before), -h.after); }
  for (const g of [f, pf]) {
    if (!g || !hasMedia(g.seg)) continue;
    g.seg.srcStart -= dd * g.seg.speed;
    if (g.seg.words) g.seg.words = g.seg.words.map((w) => ({ ...w, start: w.start + dd, end: w.end + dd }));
  }
  return dd;
}

/** Slide: the clip moves along the track; the clip before gets longer / shorter and the one after the opposite. */
export function slideEdit(p: Project, id: string, d: number, linkage: boolean): number {
  const f = findSeg(p, id);
  if (!f) return 0;
  const pf = partnerOf(p, f.seg, linkage);
  const sets = [f, pf].filter(Boolean).map((g) => ({ g: g!, ...neighbours(g!.track, g!.seg) }));
  let dd = d;
  for (const { g, prev, next } of sets) {
    dd = Math.max(dd, -g.seg.start);
    if (prev) { if (curved(prev)) return 0; dd = Math.min(Math.max(dd, MIN - prev.duration), dd > 0 ? headroom(p, prev).after : Infinity); }
    else { const before = g.track.segments.filter((x) => segEnd(x) <= g.seg.start + EPS && x.id !== g.seg.id).reduce((m, x) => Math.max(m, segEnd(x)), 0); dd = Math.max(dd, before - g.seg.start); }
    if (next) { if (curved(next)) return 0; dd = Math.min(dd, next.duration - MIN); if (dd < 0) dd = Math.max(dd, -headroom(p, next).before); }
    else { const after = g.track.segments.filter((x) => x.start >= segEnd(g.seg) - EPS && x.id !== g.seg.id).reduce((m, x) => Math.min(m, x.start), Infinity); dd = Math.min(dd, after - segEnd(g.seg)); }
  }
  if (Math.abs(dd) < 1e-6) return 0;
  for (const { g, prev, next } of sets) {
    if (prev) prev.duration += dd;
    g.seg.start += dd;
    if (next) { trimFront(next, dd); next.start += dd; next.duration -= dd; }
    sortTrack(g.track);
  }
  return dd;
}

/** The clip that touches this edge on the same track (for roll). */
export function edgeNeighbour(p: Project, id: string, side: 'left' | 'right'): string | null {
  const f = findSeg(p, id);
  if (!f) return null;
  const n = neighbours(f.track, f.seg);
  return (side === 'left' ? n.prev : n.next)?.id ?? null;
}
export { partnerOf, partnerAt };
