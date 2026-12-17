import type { Material, Project, Segment, SpeedPoint, Track, TrackKind } from './types';
import { newSegment, newTrack, uid } from './defaults';

export const EPS = 1e-4;
export const segEnd = (s: Segment) => s.start + s.duration;

// ---------- speed and curve speed ----------
export function curveAt(c: SpeedPoint[], u: number): number {
  if (u <= c[0].t) return c[0].v;
  for (let i = 0; i < c.length - 1; i++) {
    const a = c[i], b = c[i + 1];
    if (u <= b.t) return a.v + ((b.v - a.v) * (u - a.t)) / Math.max(1e-9, b.t - a.t);
  }
  return c[c.length - 1].v;
}

/** Integral of the curve from 0 to u (u may go past 0..1: the end values continue). */
export function curveIntegral(c: SpeedPoint[], u: number): number {
  if (u <= 0) return u * c[0].v;
  let sum = 0;
  for (let i = 0; i < c.length - 1; i++) {
    const a = c[i], b = c[i + 1];
    if (u <= a.t) break;
    const e = Math.min(u, b.t);
    sum += ((a.v + curveAt(c, e)) / 2) * (e - a.t);
  }
  if (u > 1) sum += (u - 1) * c[c.length - 1].v;
  return sum;
}

export const curveAvg = (c: SpeedPoint[]) => curveIntegral(c, 1);

/** Seconds of source used from the segment start to a local time. */
export function srcOffset(s: Segment, local: number): number {
  if (s.speedCurve && s.speedCurve.length > 1) return s.duration * curveIntegral(s.speedCurve, local / Math.max(1e-6, s.duration));
  return local * s.speed;
}
export const srcLength = (s: Segment) => srcOffset(s, s.duration);

/** Playback speed at a local time. */
export function rateAt(s: Segment, local: number): number {
  return s.speedCurve && s.speedCurve.length > 1 ? curveAt(s.speedCurve, local / Math.max(1e-6, s.duration)) : s.speed;
}

/** Cut a curve at u: the part before and after, each stretched back to 0..1. */
export function sliceCurve(c: SpeedPoint[], u: number): [SpeedPoint[], SpeedPoint[]] {
  const mid = curveAt(c, u);
  const left = [...c.filter((p) => p.t < u).map((p) => ({ t: p.t / u, v: p.v })), { t: 1, v: mid }];
  const right = [{ t: 0, v: mid }, ...c.filter((p) => p.t > u).map((p) => ({ t: (p.t - u) / (1 - u), v: p.v }))];
  return [left, right];
}

/** Audio tracks always sit below the visual (video / text) tracks; their own order is kept. */
export function orderTracks(p: Project) {
  const visual = p.tracks.filter((t) => t.kind !== 'audio');
  const audio = p.tracks.filter((t) => t.kind === 'audio');
  if (p.tracks.some((t, i) => t !== [...visual, ...audio][i])) p.tracks = [...visual, ...audio];
}

/** Is this track heard? Muted tracks are not; when any track is soloed, only soloed tracks are. */
export function trackAudible(p: Project, t: Track): boolean {
  if (t.muted) return false;
  return !p.tracks.some((x) => x.solo) || !!t.solo;
}

/** The main track: the bottom video track, which the magnet keeps gap-free. */
export function mainTrack(p: Project): Track | undefined {
  return [...p.tracks].reverse().find((t) => t.kind === 'video');
}

/** Close every gap on the main track. Linked audio (extracted sound / voice) moves with its clip so it stays in sync. */
export function compactMain(p: Project) {
  const t = mainTrack(p);
  if (!t) return;
  sortTrack(t);
  let x = 0;
  const moved = new Set<Track>();
  for (const s of t.segments) {
    const d = x - s.start;
    if (Math.abs(d) > 1e-6 && s.linkedAudioId) {
      const a = findSeg(p, s.linkedAudioId);
      if (a) { a.seg.start = Math.max(0, a.seg.start + d); moved.add(a.track); }
    }
    s.start = x;
    x += s.duration;
  }
  moved.forEach(sortTrack);
}

/** All clip edges, for jumping between cut points. */
export function cutPoints(p: Project): number[] {
  const set = new Set<number>([0]);
  for (const t of p.tracks) for (const s of t.segments) { set.add(+s.start.toFixed(4)); set.add(+segEnd(s).toFixed(4)); }
  return [...set].sort((a, b) => a - b);
}

export function findSeg(p: Project, id: string): { track: Track; seg: Segment; ti: number; si: number } | null {
  for (let ti = 0; ti < p.tracks.length; ti++) {
    const si = p.tracks[ti].segments.findIndex((s) => s.id === id);
    if (si >= 0) return { track: p.tracks[ti], seg: p.tracks[ti].segments[si], ti, si };
  }
  return null;
}

export const material = (p: Project, id?: string): Material | undefined => (id ? p.materials.find((m) => m.id === id) : undefined);

export function projectDuration(p: Project): number {
  let d = 0;
  for (const t of p.tracks) for (const s of t.segments) d = Math.max(d, segEnd(s));
  return d;
}

export const trackKindFor = (k: Segment['kind']): TrackKind => (k === 'image' || k === 'shape' ? 'video' : k);

export function sortTrack(t: Track) { t.segments.sort((a, b) => a.start - b.start); }

/** Longest timeline duration a segment may have, from its source media. */
export function maxDuration(p: Project, s: Segment): number {
  const m = material(p, s.materialId);
  if (!m || m.kind === 'image' || s.kind === 'text' || s.kind === 'shape') return Infinity;
  const avg = s.speedCurve && s.speedCurve.length > 1 ? curveAvg(s.speedCurve) : s.speed;
  return Math.max(0, (m.duration - s.srcStart) / avg);
}

export function isFree(t: Track, start: number, end: number, ignore?: string): boolean {
  return t.segments.every((s) => s.id === ignore || segEnd(s) <= start + EPS || s.start >= end - EPS);
}

/** Put a segment on a track; if it overlaps, use another free track of the same kind or make one. */
export function placeSegment(p: Project, seg: Segment, preferredTrackId?: string): Track {
  const kind = trackKindFor(seg.kind);
  const end = seg.start + seg.duration;
  const candidates = p.tracks.filter((t) => t.kind === kind && !t.locked);
  const preferred = candidates.find((t) => t.id === preferredTrackId);
  let target = preferred && isFree(preferred, seg.start, end, seg.id) ? preferred : undefined;
  if (!target && !preferredTrackId) target = candidates.find((t) => isFree(t, seg.start, end, seg.id));
  if (!target) {
    target = newTrack(kind, `${kind[0].toUpperCase() + kind.slice(1)} ${candidates.length + 1}`);
    // new visual tracks go above the existing ones of that kind, audio tracks below
    const idx = preferred ? p.tracks.indexOf(preferred) : p.tracks.findIndex((t) => t.kind === kind);
    if (kind === 'audio') p.tracks.splice((idx < 0 ? p.tracks.length : p.tracks.lastIndexOf(candidates.at(-1)!) + 1), 0, target);
    else p.tracks.splice(Math.max(0, idx), 0, target);
  }
  target.segments.push(seg);
  sortTrack(target);
  return target;
}

/**
 * Cut the timeline between t0 and t1 on every unlocked track and close the gap (ripple): clips across the
 * range are split at its edges, the parts inside are removed, everything after moves left (markers too).
 */
export function rippleDeleteRange(p: Project, t0: number, t1: number) {
  const d = t1 - t0, eps = 1e-4;
  if (d <= eps) return;
  // split first, on all tracks at once, so a video and its linked sound stay linked on both sides of the cut
  for (const t of [t0, t1]) splitLinked(p, p.tracks.flatMap((tr) => tr.segments).filter((s) => s.start < t - eps && segEnd(s) > t + eps).map((s) => s.id), t);
  for (const tr of p.tracks) {
    if (tr.locked) continue;
    tr.segments = tr.segments.filter((s) => !(s.start >= t0 - eps && segEnd(s) <= t1 + eps));
    for (const s of tr.segments) if (s.start >= t1 - eps) s.start = Math.max(0, s.start - d);
    sortTrack(tr);
  }
  if (p.markers) { p.markers = p.markers.filter((m) => !(m.t > t0 && m.t < t1)); for (const m of p.markers) if (m.t >= t1) m.t -= d; }
}

export function removeSegment(p: Project, id: string, ripple = false) {
  const f = findSeg(p, id);
  if (!f) return;
  f.track.segments.splice(f.si, 1);
  if (ripple) for (const s of f.track.segments) if (s.start >= f.seg.start) s.start = Math.max(0, s.start - f.seg.duration);
}

/** Split one segment at a timeline time. Returns the id of the right half. */
export function splitSegment(p: Project, id: string, time: number): string | null {
  const f = findSeg(p, id);
  if (!f) return null;
  const s = f.seg;
  if (time <= s.start + 0.02 || time >= segEnd(s) - 0.02) return null;
  const leftDur = time - s.start;
  const right: Segment = structuredClone(s);
  right.id = uid();
  right.start = time;
  right.duration = s.duration - leftDur;
  right.srcStart = s.srcStart + srcOffset(s, leftDur);
  if (s.speedCurve && s.speedCurve.length > 1) {
    const [l, r] = sliceCurve(s.speedCurve, leftDur / s.duration);
    s.speedCurve = l; right.speedCurve = r;
  }
  right.linkedAudioId = undefined; right.linkedVideoId = undefined; right.compound = undefined;
  right.transitionIn = { type: 'none', duration: s.transitionIn.duration };
  right.animIn = { ...right.animIn, type: 'none' };
  right.fadeIn = 0;
  right.keyframes = s.keyframes.filter((k) => k.t >= leftDur).map((k) => ({ ...k, t: k.t - leftDur }));
  if (s.words) {
    right.words = s.words.filter((w) => w.start >= leftDur).map((w) => ({ ...w, start: w.start - leftDur, end: w.end - leftDur }));
    s.words = s.words.filter((w) => w.start < leftDur);
  }
  s.duration = leftDur;
  s.animOut = { ...s.animOut, type: 'none' };
  s.fadeOut = 0;
  s.keyframes = s.keyframes.filter((k) => k.t <= leftDur);
  f.track.segments.splice(f.si + 1, 0, right);
  return right.id;
}

/**
 * Split clips at a time together with their linked partners (a video and its sound clip), and link the two right
 * halves to each other. Splitting only the video would leave one long sound clip tied to its first half. Clips on
 * locked tracks stay whole. Returns the ids of the right halves.
 */
export function splitLinked(p: Project, ids: string[], time: number, linkage = true): string[] {
  const all = new Set(ids);
  if (linkage) for (const id of ids) {
    const s = findSeg(p, id)?.seg;
    for (const pid of [s?.linkedAudioId, s?.linkedVideoId]) if (pid && findSeg(p, pid)) all.add(pid);
  }
  const right = new Map<string, string>();
  for (const id of all) { const f = findSeg(p, id); if (!f || f.track.locked) continue; const r = splitSegment(p, id, time); if (r) right.set(id, r); }
  for (const [id, r] of right) {
    const a = findSeg(p, id)!.seg.linkedAudioId, ra = a && right.get(a);
    if (!ra) continue;
    findSeg(p, r)!.seg.linkedAudioId = ra;
    findSeg(p, ra)!.seg.linkedVideoId = r;
  }
  return [...right.values()];
}

/**
 * Clips that were just put down (moved, copied) must not sit on top of others. If any of them collides on a track,
 * ALL the new clips of that track go together to one track that has room: picture and text to a track above, sound to
 * one below, or a new track there. So an arrangement is never torn apart and nobody else's clip is moved.
 */
export function settleClips(p: Project, ids: Set<string>, skipTrack?: Track) {
  for (const t of [...p.tracks]) {
    if (t === skipTrack) continue;
    const mine = t.segments.filter((s) => ids.has(s.id));
    const fits = (x: Track) => mine.every((m) => x.segments.every((s) => mine.includes(s) || segEnd(s) <= m.start + EPS || s.start >= segEnd(m) - EPS));
    if (!mine.length || fits(t)) continue;
    const lanes = p.tracks.filter((x) => x.kind === t.kind);
    const i = lanes.indexOf(t);
    let to = (t.kind === 'audio' ? lanes.slice(i + 1) : lanes.slice(0, i).reverse()).find((x) => !x.locked && fits(x));
    if (!to) {
      to = newTrack(t.kind, `${t.kind[0].toUpperCase() + t.kind.slice(1)} ${lanes.length + 1}`);
      p.tracks.splice(p.tracks.indexOf(t) + (t.kind === 'audio' ? 1 : 0), 0, to);
    }
    t.segments = t.segments.filter((s) => !mine.includes(s));
    to.segments.push(...mine);
    sortTrack(to);
  }
}

export function segmentFromMaterial(m: Material, start: number): Segment {
  const kind = m.kind === 'audio' ? 'audio' : m.kind === 'image' ? 'image' : 'video';
  return newSegment(kind, { materialId: m.id, start, duration: m.kind === 'image' ? 5 : m.duration, name: m.name });
}

/** Segment that is visible on a track at time t (with transition overlap handled by the renderer). */
export function segmentAt(t: Track, time: number, includeDisabled = false): Segment | undefined {
  return t.segments.find((s) => (includeDisabled || !s.disabled) && time >= s.start - EPS && time < segEnd(s) - EPS);
}

export function previousOnTrack(t: Track, s: Segment): Segment | undefined {
  const i = t.segments.indexOf(s);
  const prev = i > 0 ? t.segments[i - 1] : undefined;
  return prev && !prev.disabled && Math.abs(segEnd(prev) - s.start) < 0.05 ? prev : undefined;
}

export function removeEmptyTracks(p: Project) {
  const keep = new Set<string>();
  for (const kind of ['video', 'audio', 'text'] as const) {
    const ofKind = p.tracks.filter((t) => t.kind === kind);
    const nonEmpty = ofKind.filter((t) => t.segments.length);
    (nonEmpty.length ? nonEmpty : ofKind.slice(0, 1)).forEach((t) => keep.add(t.id));
  }
  p.tracks = p.tracks.filter((t) => keep.has(t.id));
}
