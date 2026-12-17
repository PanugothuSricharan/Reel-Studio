import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MIN_PPS, useStore } from '../model/store';
import type { Material, Project, Segment, Track } from '../model/types';
import { materialFromFile, registerMaterials } from '../api';
import { RenderBar } from './RenderBar';
import { VolumeBar } from './VolumeBar';
import { findSeg, isFree, mainTrack, material, placeSegment, projectDuration, segEnd, segmentFromMaterial, settleClips, sortTrack, srcOffset, trackKindFor } from '../model/ops';
import { KEY_PROPS } from '../model/types';
import { keyValue } from '../engine/animate';
import { fmtLong, fmtTime } from './controls';
import { Icon } from './Icon';
import { RoughCutButton, RoughCutLayer } from './RoughCut';
import { newTrack } from '../model/defaults';
import { mediaDrag } from './dragMedia';
import { edgeNeighbour, partnerAt, partnerOf, rippleTrim, rollEdit, slideEdit, slipEdit, trimEdge } from './trimOps';
import { dragSession, type DragPoint } from './dragSession';
import { addMarker, addTrack, closeGap, companions, copyClips, copySelected, cutSelected, deleteSelected, deleteTrack, duplicateSelected, groupSelected, LABEL_COLORS, moveTrack, pasteClips, renameClip, setClipColor, setTrack, splitAt, splitSelected, toggleDisabled, toggleExtractAudio, toggleLink, toggleMuteSelected, muteState, cleanVoiceClips, restoreAudio, updateMarker, withGroups } from './actions';

const HEAD = 196;
const RULER = 26;
const baseHeight = (t: Track) => (t.kind === 'video' ? 64 : t.kind === 'audio' ? 44 : 30);
/** Row height: compact mode uses fixed low rows; otherwise the track's own height (drag its bottom edge), else the default. */
const rowHeight = (t: Track, compact = false) => (compact ? (t.kind === 'video' ? 28 : t.kind === 'audio' ? 24 : 20) : (t.height ?? baseHeight(t)));
type MenuItem = { label: string; key?: string; run?: () => void; off?: boolean; colors?: boolean } | '-';
type Menu = { x: number; y: number; items: MenuItem[] };
/** A small text box at a spot (rename track / clip / marker). */
type Ask = { x: number; y: number; title: string; value: string; done: (v: string) => void; marker?: string };
/** Where a new track of this kind goes: visual tracks above the top track of their kind (text above all), audio at the bottom. */
function insertTrack(p: Project, kind: Track['kind'], where: 'top' | 'bottom'): Track {
  const t = newTrack(kind, `${kind[0].toUpperCase() + kind.slice(1)} ${p.tracks.filter((x) => x.kind === kind).length + 1}`);
  if (kind === 'text') p.tracks.splice(0, 0, t);
  else if (kind === 'video') { const i = p.tracks.findIndex((x) => x.kind === 'video'); p.tracks.splice(i < 0 ? p.tracks.findIndex((x) => x.kind === 'audio') : i, 0, t); }
  else if (where === 'top') { const i = p.tracks.findIndex((x) => x.kind === 'audio'); p.tracks.splice(i < 0 ? p.tracks.length : i, 0, t); }
  else p.tracks.push(t);
  if (p.tracks.indexOf(t) < 0) p.tracks.push(t);
  return t;
}

function rulerStep(pps: number) {
  for (const s of [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800]) if (s * pps >= 70) return s;
  return 3600;
}

/** How close (in screen pixels) an edge must come before it snaps. */
const SNAP_PX = 10;
/** Everything a dragged edge can snap to: the start, the playhead, markers, in/out points and every other clip's start and end. */
function snapTimes(p: Project, exclude: Set<string>, time: number | null): number[] {
  const { inPoint, outPoint } = useStore.getState();
  const out = [0, ...(time !== null ? [time] : []), ...(p.markers ?? []).map((m) => m.t)];
  if (inPoint !== null) out.push(inPoint);
  if (outPoint !== null) out.push(outPoint);
  for (const t of p.tracks) for (const s of t.segments) if (!exclude.has(s.id)) out.push(s.start, segEnd(s));
  return out;
}

function snap(v: number, points: number[], thr: number, on: boolean): number {
  if (!on) return v;
  let best = v, dist = thr;
  for (const q of points) if (Math.abs(q - v) < dist) { dist = Math.abs(q - v); best = q; }
  return best;
}

export function Timeline() {
  const project = useStore((s) => s.project);
  const pps = useStore((s) => s.pps);
  const selection = useStore((s) => s.selection);
  const assets = useStore((s) => s.assets);
  const setPps = useStore((s) => s.setPps);
  const tool = useStore((s) => s.tool);
  const snapOn = useStore((s) => s.snap);
  const magnet = useStore((s) => s.magnet);
  const linkage = useStore((s) => s.linkage);
  const inPoint = useStore((s) => s.inPoint);
  const outPoint = useStore((s) => s.outPoint);
  const kfPanel = useStore((s) => s.kfPanel);
  const compact = useStore((s) => s.compactTl);
  const showThumbs = useStore((s) => s.showThumbs);
  const [guide, setGuide] = useState<number | null>(null);   // snap guide line (time)
  // a clip dragged in from the Media panel, drawn on the track under the pointer until it is dropped (CapCut)
  const [ghost, setGhost] = useState<{ track: string; t: number; d: number; name: string; kind: string; busy: boolean } | null>(null);
  useEffect(() => { const clear = () => setGhost(null); window.addEventListener('dragend', clear); window.addEventListener('drop', clear); return () => { window.removeEventListener('dragend', clear); window.removeEventListener('drop', clear); }; }, []);
  const [box, setBox] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null); // marquee
  const [menu, setMenu] = useState<Menu | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [kfSel, setKfSel] = useState<{ seg: string; t: number } | null>(null); // the keyframe diamond picked on a clip
  const kfSelRef = useRef(kfSel); kfSelRef.current = kfSel;
  // Delete / Backspace removes the picked keyframe (and not the clip) while one is picked
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const k = kfSelRef.current;
      if (!k) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); e.stopImmediatePropagation(); deleteKfAt(k.seg, k.t); setKfSel(null); }
      else if (e.key === 'Escape') setKfSel(null);
    };
    window.addEventListener('keydown', h, true);
    return () => window.removeEventListener('keydown', h, true);
  }, []);
  // a picked keyframe stops being picked when its clip is no longer selected
  useEffect(() => { if (kfSel && !selection.includes(kfSel.seg)) setKfSel(null); }, [selection, kfSel]);
  const setFlag = useStore((s) => s.set);
  const canUndo = useStore((s) => s.past.length > 0);
  const canRedo = useStore((s) => s.future.length > 0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const main = mainTrack(project);

  const duration = projectDuration(project);
  const width = HEAD + Math.max(duration + 20, 60) * pps;

  const timeAt = (clientX: number) => {
    const r = contentRef.current!.getBoundingClientRect();
    return Math.max(0, (clientX - r.left - HEAD) / pps);
  };

  const fit = () => { const w = scrollRef.current?.clientWidth ?? 800; useStore.getState().setPps((w - HEAD - 40) / Math.max(5, projectDuration(useStore.getState().project))); if (scrollRef.current) scrollRef.current.scrollLeft = 0; };
  useEffect(() => { window.addEventListener('rs-fit', fit); return () => window.removeEventListener('rs-fit', fit); }, []);

  // Ctrl+scroll zooms, Alt+scroll scrolls sideways (native listener so preventDefault works).
  // The zoom follows how far the wheel / touchpad moved (a touchpad pinch sends many tiny steps),
  // and the time under the mouse stays under the mouse. `zoomAnchor` holds that point until React
  // has drawn the new width, so quick steps in a row never fight each other.
  const zoomAnchor = useRef<{ t: number; mx: number } | null>(null);
  useEffect(() => {
    const el = scrollRef.current!;
    const h = (e: WheelEvent) => {
      if (e.ctrlKey) {
        e.preventDefault();
        const st = useStore.getState();
        const mx = Math.max(HEAD, e.clientX - el.getBoundingClientRect().left);
        const t = zoomAnchor.current && Math.abs(zoomAnchor.current.mx - mx) < 2 ? zoomAnchor.current.t : Math.max(0, (el.scrollLeft + mx - HEAD) / st.pps);
        const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
        const f = Math.min(1.25, Math.max(0.8, Math.exp(-dy * 0.0015))); // one mouse notch (100) ≈ 16 %
        if (Math.abs(f - 1) < 1e-4) return;
        zoomAnchor.current = { t, mx };
        st.setPps(st.pps * f);
      } else if (e.altKey || e.shiftKey) { e.preventDefault(); el.scrollLeft += e.deltaY || e.deltaX; }
    };
    el.addEventListener('wheel', h, { passive: false });
    return () => el.removeEventListener('wheel', h);
  }, []);
  // after a zoom has been drawn, scroll so the anchored time is back under the mouse
  useLayoutEffect(() => {
    const a = zoomAnchor.current, el = scrollRef.current;
    if (!a || !el) return;
    el.scrollLeft = Math.max(0, a.t * pps + HEAD - a.mx);
    const id = requestAnimationFrame(() => { zoomAnchor.current = null; });
    return () => cancelAnimationFrame(id);
  }, [pps]);

  // keep the rough cut's scan line in view
  useEffect(() => useStore.subscribe((s) => {
    if (!s.roughCut || !scrollRef.current) return;
    const el = scrollRef.current;
    const x = HEAD + s.roughCut.scan * s.pps;
    if (x > el.scrollLeft + el.clientWidth - 120) el.scrollLeft = x - el.clientWidth * 0.4;
    else if (x < el.scrollLeft + HEAD + 20) el.scrollLeft = Math.max(0, x - HEAD - el.clientWidth * 0.3);
  }), []);
  const rcPhase = useStore((s) => s.roughCut?.phase);

  // keep the playhead in view while playing
  useEffect(() => useStore.subscribe((s) => {
    if (!s.playing || !scrollRef.current) return;
    const el = scrollRef.current;
    const x = HEAD + s.time * s.pps;
    if (x > el.scrollLeft + el.clientWidth - 40) el.scrollLeft = x - HEAD - 40;
  }), []);

  const scrub = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const st = useStore.getState();
    // with snapping on, the playhead catches clip edges, markers and in/out points while it is dragged
    const pts = st.snap ? snapTimes(st.project, new Set(), null) : [];
    const at = (x: number) => snap(timeAt(x), pts, SNAP_PX / useStore.getState().pps, pts.length > 0);
    st.setTime(at(e.clientX));
    const move = (ev: PointerEvent) => useStore.getState().setTime(at(ev.clientX));
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const startDrag = (e: React.PointerEvent, seg: Segment, track: Track, mode: 'move' | 'left' | 'right') => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const st = useStore.getState();
    if (st.tx) return; // another drag is still open
    if (st.tool === 'blade') {
      // split mode: cut where clicked, on the body or on an edge (snaps to the playhead when close)
      let t = timeAt(e.clientX);
      if (Math.abs(t - st.time) < 6 / st.pps) t = st.time;
      splitAt(seg.id, t);
      return;
    }
    const picked = withGroups(st.project, [seg.id]);
    const mod = e.shiftKey || e.ctrlKey;
    const wasSelected = st.selection.includes(seg.id);
    if (mod && mode === 'move') {
      st.select(wasSelected ? st.selection.filter((x) => !picked.includes(x)) : [...new Set([...st.selection, ...picked])]);
      if (wasSelected) return; // Shift/Ctrl+click on a selected clip only takes it out of the selection
    } else if (!wasSelected) st.select(picked);
    const clickTime = timeAt(e.clientX);
    if (track.locked) { if (mode === 'move') st.setTime(clickTime); return; }
    const fps = st.project.fps, frame = 1 / fps, thr = SNAP_PX / pps;
    const snapPts = (exclude: Set<string>) => snapTimes(st.project, exclude, st.time);
    /** An edge lands on the nearest snap point (guide shown), else on a whole frame. With snapping off it still meets
     *  another edge less than a frame away, so no invisible gap is left. */
    const land = (v: number, pts: number[]) => {
      const on = useStore.getState().snap;
      const r = snap(v, pts, on ? thr : frame * 0.6, true);
      const hit = r !== v || pts.some((q) => Math.abs(q - v) < 1e-9);
      setGuide(hit && on ? r : null);
      return hit ? r : Math.round(v * fps) / fps;
    };
    const session = (move: (p: DragPoint) => void, end?: () => void, onClick?: () => void, onCancel?: () => void) => dragSession(e, {
      scroller: scrollRef.current, head: HEAD, move,
      start: () => { if (mode === 'move') document.body.classList.add('dragging-clip'); else document.body.classList.add('trimming-clip'); },
      end: ({ moved, cancelled }) => {
        document.body.classList.remove('dragging-clip', 'trimming-clip');
        setGuide(null);
        if (!moved || cancelled) { useStore.getState().cancel(); (cancelled ? onCancel : onClick)?.(); return; }
        end?.();
        useStore.getState().end();
      },
    });

    // ---- ripple / roll trims on an edge, slip / slide on the body: redone from the drag-start state each move ----
    const tool = st.tool;
    const pro = (mode !== 'move' && (tool === 'ripple' || tool === 'roll')) || (mode === 'move' && (tool === 'slip' || tool === 'slide'));
    if (pro) {
      st.begin();
      const linkage = st.linkage;
      const pts = snapPts(new Set([seg.id, partnerOf(st.project, seg, linkage)?.seg.id ?? '']));
      const other = tool === 'roll' ? edgeNeighbour(st.project, seg.id, mode === 'left' ? 'left' : 'right') : null;
      session(({ dx }) => {
        let d = dx / pps;
        useStore.getState().liveFrom((p) => {
          if (tool === 'ripple') {
            const edge = mode === 'left' ? seg.start : seg.start + seg.duration;
            d = land(edge + d, pts) - edge;
            rippleTrim(p, seg.id, mode as 'left' | 'right', d, linkage);
          } else if (tool === 'roll') {
            const edge = mode === 'left' ? seg.start : seg.start + seg.duration;
            d = land(edge + d, pts) - edge;
            if (!other) trimEdge(p, seg.id, mode as 'left' | 'right', d, linkage);
            else if (mode === 'left') rollEdit(p, other, seg.id, d, linkage);
            else rollEdit(p, seg.id, other, d, linkage);
          } else if (tool === 'slip') slipEdit(p, seg.id, d, linkage);
          else {
            const a1 = land(seg.start + d, pts) - seg.start;
            const b1 = land(seg.start + seg.duration + d, pts) - seg.start - seg.duration;
            slideEdit(p, seg.id, Math.abs(a1 - d) <= Math.abs(b1 - d) ? a1 : b1, linkage);
          }
        });
        if (tool === 'slip') useStore.getState().notify(`Slip: ${d >= 0 ? '+' : ''}${d.toFixed(2)} s of source`);
      }, undefined, () => { if (mode === 'move') useStore.getState().setTime(clickTime); });
      return;
    }

    // ---- plain trim of one edge (select tool) ----
    // Only that edge moves. The other edge, the clips around it and the gaps stay as they are; growing into a gap stops
    // at the next clip. Later clips make room in two cases only: the clip already touches its neighbour there (a cut),
    // where it could not be made longer otherwise, and the main track with the magnet on, which has no gaps.
    // (The Ripple tool, R, moves the later clips always.)
    if (mode !== 'move') {
      st.begin();
      const linkage = st.linkage;
      const pts = snapPts(new Set([seg.id, partnerAt(st.project, seg, mode, linkage)?.seg.id ?? '']));
      const edge0 = mode === 'left' ? seg.start : segEnd(seg);
      const magnetic = st.magnet && track === mainTrack(st.project);
      const atCut = track.segments.some((s) => s.id !== seg.id && Math.abs((mode === 'left' ? segEnd(s) : s.start) - edge0) < 1e-3) || (mode === 'left' && seg.start < 1e-3);
      session(({ dx }) => {
        const d = land(edge0 + dx / pps, pts) - edge0;
        useStore.getState().liveFrom((p) => {
          const grows = mode === 'right' ? d > 0 : d < 0;
          if ((grows && (atCut || magnetic)) || (magnetic && mode === 'right')) rippleTrim(p, seg.id, mode, d, linkage);
          else trimEdge(p, seg.id, mode, d, linkage);
        });
      });
      return;
    }

    // ---- move (and Alt+drag to copy) ----
    const sel = useStore.getState().selection;
    const chosen = sel.includes(seg.id) ? sel : picked;
    const movable = (id: string) => { const g = findSeg(st.project, id); return !!g && !g.track.locked; };
    // what moves in time: the whole selection, groups, linked sound and (linkage) clips on top of a moved main-track clip
    // (Alt+drag copies just the picked clips with their linked sound)
    let movers = [...companions(st.project, chosen, st.linkage, !e.altKey)].filter(movable);
    // what also changes track when dragged up or down: only what was picked, all by the same number of rows
    let climbers = chosen.filter(movable);
    st.begin();
    const dup = e.altKey;
    let primary = seg.id;
    if (dup) {
      st.live((p) => {
        const ids = copyClips(p, movers, 0);
        const to = new Map(movers.map((id, i) => [id, ids[i]]));
        climbers = climbers.map((id) => to.get(id)!);
        primary = to.get(seg.id)!;
        movers = ids;
      });
      useStore.getState().select(climbers);
    }
    // every step is worked out again from this state, so dragging back and forth is exact and leaves nothing behind
    const base = useStore.getState().project;
    const prim = findSeg(base, primary)!;
    const kind = prim.track.kind;
    const lanes = base.tracks.filter((t) => t.kind === kind);
    climbers = climbers.filter((id) => findSeg(base, id)?.track.kind === kind);
    const rows = climbers.map((id) => lanes.indexOf(findSeg(base, id)!.track));
    const row0 = lanes.indexOf(prim.track), rowMin = Math.min(...rows), rowMax = Math.max(...rows);
    const starts = movers.map((id) => findSeg(base, id)!.seg);
    const minStart = Math.min(...starts.map((s) => s.start));
    const points = snapPts(new Set(dup ? [] : movers));
    const edges = starts.flatMap((s) => [s.start, segEnd(s)]);
    const moverSet = new Set(movers);
    const fresh: Track[] = []; // new rows this drag may need (kept, so their ids stay the same while dragging)
    const freshTrack = (i: number) => (fresh[i] ??= newTrack(kind, `${kind[0].toUpperCase() + kind.slice(1)} ${lanes.length + i + 1}`));
    session(({ dx, x, y }) => {
      const raw = Math.max(dx / pps, -minStart);
      let delta = Math.round((prim.seg.start + raw) * fps) / fps - prim.seg.start, caught: number | null = null;
      // magnetic snap: the start or end of ANY clip being moved catches the nearest snap point within SNAP_PX
      let best = useStore.getState().snap ? thr : frame * 0.6;
      for (const edge of edges) for (const q of points) { const d = Math.abs(q - edge - raw); if (d < best && q - edge >= -minStart - 1e-9) { best = d; delta = q - edge; caught = q; } }
      delta = Math.max(delta, -minStart);
      setGuide(useStore.getState().snap ? caught : null);

      // rows: the picked clips keep their distance from each other; if one of them has no row to go to, none changes row
      const hit = document.elementFromPoint(x, y) as HTMLElement | null;
      const zone = hit?.closest('[data-newtrack]')?.getAttribute('data-newtrack');
      const over = lanes.findIndex((t) => t.id === hit?.closest('[data-track]')?.getAttribute('data-track'));
      let shift = 0, above = 0, below = 0;
      if (zone === 'top') { shift = -1 - row0; above = Math.max(0, -(rowMin + shift)); }
      else if (zone === 'bottom' && kind === 'audio') { shift = lanes.length - row0; below = Math.max(0, rowMax + shift - lanes.length + 1); }
      else if (over >= 0) shift = Math.max(-rowMin, Math.min(lanes.length - 1 - rowMax, over - row0));
      if (shift && rows.some((r) => lanes[r + shift]?.locked)) { shift = 0; above = below = 0; }

      const next = structuredClone(base);
      for (const t of next.tracks) for (const s of t.segments) if (moverSet.has(s.id)) s.start = Math.max(0, s.start + delta);
      if (shift) {
        const mine = next.tracks.filter((t) => t.kind === kind);
        for (let i = 0; i < above; i++) { const t = structuredClone(freshTrack(i)); next.tracks.splice(next.tracks.indexOf(mine[0]), 0, t); mine.unshift(t); }
        for (let i = 0; i < below; i++) { const t = structuredClone(freshTrack(i)); next.tracks.splice(next.tracks.indexOf(mine[mine.length - 1]) + 1, 0, t); mine.push(t); }
        const going = climbers.map((id, i) => ({ from: mine[rows[i] + above], to: mine[rows[i] + shift + above], id }))
          .map((g) => ({ ...g, seg: g.from.segments.find((s) => s.id === g.id)! }));
        for (const g of going) g.from.segments = g.from.segments.filter((s) => s.id !== g.id);
        for (const g of going) g.to.segments.push(g.seg);
      }
      useStore.setState({ project: next });
    }, () => {
      useStore.getState().live((p) => {
        // the magnet re-orders the main track instead; copies never push the originals around
        settleClips(p, moverSet, st.magnet && !dup ? mainTrack(p) : undefined);
        // rows the clips left empty go away (never the main track, never the last track of a kind)
        const left = new Set(starts.map((s) => findSeg(base, s.id)!.track.id));
        const mainNow = mainTrack(p);
        for (const t of [...p.tracks]) if (!t.segments.length && left.has(t.id) && t !== mainNow && p.tracks.filter((q) => q.kind === t.kind).length > 1) p.tracks.splice(p.tracks.indexOf(t), 1);
        p.tracks.forEach(sortTrack);
      });
    }, () => {
      // a plain click: brings the playhead here (CapCut) and, inside a multi-selection, picks just this clip
      useStore.getState().setTime(clickTime);
      if (dup) useStore.getState().select(sel); else if (!mod) useStore.getState().select(picked);
    }, () => { if (dup) useStore.getState().select(sel); });
  };


  /** Empty space: a click moves the playhead and clears the selection; a drag draws a box that selects every clip it touches (Shift/Ctrl adds). */
  const lanePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || useStore.getState().tx) return;
    e.stopPropagation();
    const st = useStore.getState();
    const add = e.shiftKey || e.ctrlKey;
    const base = add ? st.selection : [];
    const at = timeAt(e.clientX);
    dragSession(e, {
      scroller: scrollRef.current, head: HEAD, threshold: 5,
      move: ({ x, y, dx, dy }) => {
        const r = contentRef.current!.getBoundingClientRect();
        // the corner where the drag began moves with the content when the timeline scrolls
        const ax = x - dx, ay = y - dy;
        const L = Math.min(ax, x), R = Math.max(ax, x), T = Math.min(ay, y), B = Math.max(ay, y);
        setBox({ x0: L - r.left, y0: T - r.top, x1: R - r.left, y1: B - r.top });
        const hit: string[] = [];
        contentRef.current!.querySelectorAll<HTMLElement>('.seg[data-id]:not(.locked)').forEach((el) => {
          const b = el.getBoundingClientRect();
          if (b.right > L && b.left < R && b.bottom > T && b.top < B) hit.push(el.dataset.id!);
        });
        const s2 = useStore.getState();
        const ids = [...new Set([...base, ...withGroups(s2.project, hit)])];
        if (ids.length !== s2.selection.length || ids.some((id) => !s2.selection.includes(id))) s2.select(ids);
      },
      end: ({ moved, cancelled }) => {
        setBox(null);
        if (cancelled) useStore.getState().select(st.selection);
        else if (!moved) { if (!add) useStore.getState().select([]); useStore.getState().setTime(at); }
      },
    });
  };
  /** The space under and between the tracks works like an empty lane, so a box can start anywhere. */
  const areaPointerDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest('.tl-head, .tl-ruler-row, .tl-lane, .tl-overlay')) return;
    // not on the scroll bars
    const r = scrollRef.current!.getBoundingClientRect();
    if (e.clientX > r.left + scrollRef.current!.clientWidth || e.clientY > r.top + scrollRef.current!.clientHeight || e.clientX < r.left + HEAD) return;
    lanePointerDown(e);
  };
  /** Right-click between clips: close the gap. */
  const laneMenu = (e: React.MouseEvent, track: Track) => {
    e.preventDefault(); e.stopPropagation();
    const t = timeAt(e.clientX);
    const gap = !track.locked && track.segments.some((s) => s.start > t);
    setMenu({ x: e.clientX, y: e.clientY, items: [
      { label: 'Close this gap', run: () => closeGap(track.id, t), off: !gap },
      { label: 'Paste at playhead', key: 'Ctrl+V', run: pasteClips },
    ] });
  };

  /** Drag a track's bottom edge to make that one track taller or lower (one undo step). */
  const startResize = (e: React.PointerEvent, track: Track) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const st = useStore.getState();
    st.begin();
    const y0 = e.clientY, h0 = rowHeight(track);
    let moved = false;
    const move = (ev: PointerEvent) => {
      moved = true;
      const h = Math.round(Math.max(22, Math.min(180, h0 + ev.clientY - y0)));
      useStore.getState().live((p) => { const t = p.tracks.find((x) => x.id === track.id); if (t) t.height = h; });
    };
    const up = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
      if (moved) useStore.getState().end(); else useStore.getState().cancel();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  /** Markers on the ruler: click jumps there, drag moves it (snaps to clip edges), double-click edits it. */
  const markerDrag = (e: React.PointerEvent, id: string, t0: number) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const st = useStore.getState();
    st.begin();
    const x0 = e.clientX;
    const pts = snapTimes(st.project, new Set(), st.time).filter((x) => Math.abs(x - t0) > 1e-6);
    let moved = false;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - x0) < 4) return;
      moved = true;
      let t = Math.max(0, t0 + (ev.clientX - x0) / pps);
      if (useStore.getState().snap) { const r = snap(t, pts, SNAP_PX / pps, true); setGuide(r !== t ? r : null); t = r; }
      useStore.getState().live((p) => { const m = p.markers?.find((x) => x.id === id); if (m) m.t = t; });
    };
    const up = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
      setGuide(null);
      if (!moved) { useStore.getState().cancel(); useStore.getState().setTime(t0); return; }
      useStore.getState().live((p) => { p.markers?.sort((a, b) => a.t - b.t); });
      useStore.getState().end();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const clipMenu = (e: React.MouseEvent, s: Segment) => {
    e.preventDefault(); e.stopPropagation();
    const st = useStore.getState();
    if (!st.selection.includes(s.id)) st.select(withGroups(st.project, [s.id]));
    const n = useStore.getState().selection.length;
    const linked = !!(s.linkedAudioId || s.linkedVideoId);
    const x = e.clientX, y = e.clientY;
    // sound: mute / unmute, and extract it onto its own audio clip (or put it back)
    const ms = muteState(s);
    const pj = useStore.getState().project;
    // "extracted" = the linked audio clip is this video's own sound (a linked separate voice-over is not)
    const partner = s.linkedAudioId ?? s.linkedVideoId;
    const pseg = partner ? findSeg(pj, partner)?.seg : undefined;
    const ownSound = !!pseg && pseg.materialId === s.materialId;
    const extracted = ownSound && (s.kind === 'video' || s.kind === 'audio');
    const canExtract = s.kind === 'video' && !s.linkedAudioId && !!material(pj, s.materialId)?.hasAudio;
    setMenu({ x, y, items: [
      { label: 'Split at playhead', key: 'Ctrl+B', run: splitSelected },
      '-',
      { label: ms.muted ? 'Unmute audio' : 'Mute audio', key: 'Ctrl+M', run: toggleMuteSelected, off: !ms.has },
      { label: extracted ? 'Restore audio to clip' : 'Extract audio', key: 'Ctrl+Shift+S', run: toggleExtractAudio, off: !extracted && !canExtract },
      ...(s.kind === 'audio' ? [
        { label: 'Restore audio', run: () => restoreAudio() },
        ...(s.cleaned ? [] : [{ label: 'Clean voice (Cleanvoice AI)', run: () => void cleanVoiceClips() }]),
      ] : []),
      '-',
      { label: 'Copy', key: 'Ctrl+C', run: () => { copySelected(); } },
      { label: 'Cut', key: 'Ctrl+X', run: cutSelected },
      { label: 'Paste at playhead', key: 'Ctrl+V', run: pasteClips },
      { label: 'Duplicate', key: 'Ctrl+D', run: duplicateSelected },
      '-',
      { label: 'Delete', key: 'Del', run: () => deleteSelected(false) },
      { label: 'Ripple delete', key: 'Shift+Del', run: () => deleteSelected(true) },
      '-',
      s.groupId ? { label: 'Ungroup', key: 'Ctrl+Shift+G', run: () => groupSelected(false) } : { label: 'Group', key: 'Ctrl+G', run: () => groupSelected(true), off: n < 2 },
      { label: linked || canExtract && !s.muted ? 'Unlink audio and video' : 'Link audio and video', key: 'Ctrl+L', run: toggleLink },
      { label: 'Rename…', run: () => setAsk({ x, y, title: 'Clip name', value: s.name ?? material(useStore.getState().project, s.materialId)?.name ?? '', done: (v) => renameClip(s.id, v) }) },
      { label: s.disabled ? 'Turn clip on' : 'Turn clip off', key: 'V', run: toggleDisabled },
      { label: 'Label colour', colors: true },
    ] });
  };

  const trackMenu = (e: React.MouseEvent, track: Track) => {
    e.preventDefault(); e.stopPropagation();
    const x = e.clientX, y = e.clientY;
    setMenu({ x, y, items: [
      { label: 'Rename track…', run: () => setAsk({ x, y, title: 'Track name', value: track.name, done: (v) => setTrack(track.id, { name: v.trim() || track.name }) }) },
      '-',
      ...(track.kind === 'audio' ? [{ label: 'Clean voice on this track (Cleanvoice AI)', run: () => void cleanVoiceClips(track.segments.map((x) => x.id)), off: !track.segments.length }, '-' as const] : []),
      { label: 'Add video track', run: () => addTrack('video', track.id) },
      { label: 'Add audio track', run: () => addTrack('audio', track.id) },
      { label: 'Add text track', run: () => addTrack('text', track.id) },
      '-',
      { label: 'Move track up', run: () => moveTrack(track.id, -1) },
      { label: 'Move track down', run: () => moveTrack(track.id, 1) },
      { label: 'Reset height', run: () => setTrack(track.id, { height: undefined }), off: track.height === undefined },
      '-',
      { label: 'Delete track', run: () => deleteTrack(track.id) },
    ] });
  };
  const renameTrack = (e: React.MouseEvent, track: Track) => {
    e.stopPropagation();
    setAsk({ x: e.clientX, y: e.clientY, title: 'Track name', value: track.name, done: (v) => setTrack(track.id, { name: v.trim() || track.name }) });
  };


  /** Keyframe diamonds on a clip: click picks it (playhead jumps there), drag moves it, double-click or Delete removes it. */
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-4;
  const deleteKfAt = (segId: string, t: number) =>
    useStore.getState().update((p) => { const f = findSeg(p, segId); if (f) f.seg.keyframes = f.seg.keyframes.filter((k) => !near(k.t, t)); });
  const kfDrag = (e: React.PointerEvent, seg: Segment, t0: number) => {
    if (e.button !== 0) return;
    e.stopPropagation(); e.preventDefault();
    const st = useStore.getState();
    if (!st.selection.includes(seg.id)) st.select([seg.id]);
    st.setTime(seg.start + t0);
    setKfSel({ seg: seg.id, t: t0 });
    st.begin();
    const x0 = e.clientX;
    const fps = st.project.fps;
    let moved = false, cur = t0;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - x0) < 3) return;
      moved = true;
      // whole frames, inside the clip, never on top of another keyframe time
      let t = Math.round((t0 + (ev.clientX - x0) / pps) * fps) / fps;
      t = Math.max(0, Math.min(seg.duration, t));
      const others = seg.keyframes.filter((k) => !near(k.t, t0)).map((k) => k.t);
      if (others.some((o) => near(o, t))) return;
      cur = t;
      useStore.getState().liveFrom((p) => { const f = findSeg(p, seg.id); if (f) for (const k of f.seg.keyframes) if (near(k.t, t0)) k.t = t; });
      useStore.getState().setTime(seg.start + t);
      setKfSel({ seg: seg.id, t });
    };
    const up = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
      if (!moved || near(cur, t0)) { useStore.getState().cancel(); return; }
      useStore.getState().live((p) => { const f = findSeg(p, seg.id); if (f) f.seg.keyframes.sort((a, b) => a.t - b.t); });
      useStore.getState().end();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  /** Keyframe panel: Shift+click a lane to add a keyframe for that property; double-click a diamond to remove it. */
  const kfAdd = (e: React.PointerEvent, segId: string, prop: (typeof KEY_PROPS)[number]) => {
    const t = timeAt(e.clientX);
    useStore.getState().setTime(t);
    if (!e.shiftKey) return;
    useStore.getState().update((p) => {
      const f = findSeg(p, segId);
      if (!f) return;
      const local = Math.max(0, Math.min(f.seg.duration, t - f.seg.start));
      f.seg.keyframes = f.seg.keyframes.filter((k) => !(k.prop === prop && Math.abs(k.t - local) < 0.5 / p.fps));
      f.seg.keyframes.push({ t: local, prop, v: keyValue(f.seg, prop, local), ease: 'ease' });
    });
  };
  const kfSeg = kfPanel && selection.length === 1 ? findSeg(project, selection[0]) : null;

  /** Where a clip dragged in from the media panel would start: snapped to clip edges, the playhead and markers (guide shown). */
  const dropTime = (clientX: number, dur = 0) => {
    const st = useStore.getState();
    const t = timeAt(clientX);
    if (!st.snap) { setGuide(null); return t; }
    // the start or the end of the clip catches, whichever is nearer
    const pts = snapTimes(st.project, new Set(), st.time), thr = SNAP_PX / st.pps;
    const a = snap(t, pts, thr, true), b = dur ? snap(t + dur, pts, thr, true) - dur : t;
    const r = a !== t && (b === t || Math.abs(a - t) <= Math.abs(b - t)) ? a : b;
    setGuide(r === t ? null : r === a ? a : r + dur);
    return Math.max(0, r);
  };
  const onDragOver = (e: React.DragEvent, track: Track) => {
    if (!e.dataTransfer.types.includes('text/x-material') && !e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    const m = mediaDrag.id ? useStore.getState().project.materials.find((x) => x.id === mediaDrag.id) : null;
    if (!m) { dropTime(e.clientX); setGhost(null); return; }
    const kind = m.kind === 'audio' ? 'audio' : 'video';
    const fits = trackKindFor(m.kind === 'audio' ? 'audio' : m.kind) === track.kind;
    const d = m.kind === 'image' ? 5 : m.duration;
    const t = dropTime(e.clientX, d);
    const busy = !isFree(track, t, t + d, '');
    setGhost((g) => (g && g.track === track.id && Math.abs(g.t - t) < 1e-4 ? g : { track: fits ? track.id : '', t, d, name: m.name, kind, busy }));
  };
  const onDrop = (e: React.DragEvent, track: Track) => {
    const id = e.dataTransfer.getData('text/x-material');
    setGuide(null); setGhost(null); mediaDrag.id = null;
    if (!id && e.dataTransfer.files.length) {
      // files dragged in from Explorer: import them and put them on the timeline where they were dropped
      e.preventDefault();
      const t = dropTime(e.clientX);
      setGuide(null);
      void dropFiles([...e.dataTransfer.files], t, track);
      return;
    }
    if (!id) return;
    e.preventDefault();
    const dm = useStore.getState().project.materials.find((x) => x.id === id);
    const t = dropTime(e.clientX, !dm ? 0 : dm.kind === 'image' ? 5 : dm.duration);
    setGuide(null);
    useStore.getState().update((p) => {
      const m = p.materials.find((x) => x.id === id);
      if (!m) return;
      const seg = segmentFromMaterial(m, t);
      placeSegment(p, seg, track.kind === trackKindFor(seg.kind) ? track.id : undefined);
      useStore.getState().select([seg.id]);
    });
  };

  /**
   * Drops anywhere else on the timeline (the "Drop here for a new track" strips, the space under the tracks,
   * the ruler): files from Explorer and clips from the media panel go on the timeline too, never only into Media.
   * The new-track strips make a new track; elsewhere the clip goes on the first free track of its kind.
   */
  const onAreaDragOver = (e: React.DragEvent) => {
    if (e.defaultPrevented || (!e.dataTransfer.types.includes('text/x-material') && !e.dataTransfer.types.includes('Files'))) return;
    e.preventDefault();
    dropTime(e.clientX);
    setGhost(null);
  };
  const onAreaDrop = (e: React.DragEvent) => {
    if (e.defaultPrevented) return; // a track row took it
    const id = e.dataTransfer.getData('text/x-material');
    const files = [...e.dataTransfer.files];
    if (!id && !files.length) return;
    e.preventDefault();
    const zone = (e.target as HTMLElement).closest('[data-newtrack]')?.getAttribute('data-newtrack') as 'top' | 'bottom' | null;
    const t = dropTime(e.clientX);
    setGuide(null);
    if (files.length && !id) { void dropFiles(files, t, null, zone); return; }
    const m = useStore.getState().project.materials.find((x) => x.id === id);
    if (m) placeMaterials([m], t, null, zone);
  };

  const toggleTrack = (id: string, key: 'muted' | 'hidden' | 'locked') =>
    useStore.getState().update((p) => { const t = p.tracks.find((x) => x.id === id); if (t) t[key] = !t[key]; });

  const step = rulerStep(pps);
  const ticks: number[] = [];
  for (let t = 0; t * pps < width && ticks.length < 3000; t += step) ticks.push(t);

  return (
    <section className={`panel timeline${compact ? ' compact' : ''}${rcPhase ? ` rc-on rc-${rcPhase}` : ''}`} onDragOver={onAreaDragOver} onDrop={onAreaDrop}>
      <div className="tl-toolbar">
        <span className="tool-pick">
          <button className={`ghost icon${tool === 'select' ? ' on' : ''}`} onClick={() => setFlag({ tool: 'select' })} title="Select (A)"><Icon name="select" /></button>
          <button className={`ghost icon${tool === 'blade' ? ' on' : ''}`} onClick={() => setFlag({ tool: 'blade' })} title="Split mode (B): click a clip to cut it"><Icon name="blade" /></button>
          <button className={`ghost icon${tool === 'ripple' ? ' on' : ''}`} onClick={() => setFlag({ tool: 'ripple' })} title="Ripple trim (R): drag a clip edge, later clips follow"><Icon name="ripple" /></button>
          <button className={`ghost icon${tool === 'roll' ? ' on' : ''}`} onClick={() => setFlag({ tool: 'roll' })} title="Roll (E): drag a cut between two clips, total length stays"><Icon name="roll" /></button>
          <button className={`ghost icon${tool === 'slip' ? ' on' : ''}`} onClick={() => setFlag({ tool: 'slip' })} title="Slip (Y): drag a clip to show an earlier / later part of it"><Icon name="slip" /></button>
          <button className={`ghost icon${tool === 'slide' ? ' on' : ''}`} onClick={() => setFlag({ tool: 'slide' })} title="Slide (U): move a clip, its neighbours get shorter / longer"><Icon name="slide" /></button>
        </span>
        <span className="vsep" />
        <button className="ghost icon" disabled={!canUndo} onClick={() => useStore.getState().undo()} title="Undo (Ctrl+Z)"><Icon name="undo" /></button>
        <button className="ghost icon" disabled={!canRedo} onClick={() => useStore.getState().redo()} title="Redo (Ctrl+Y)"><Icon name="redo" /></button>
        <span className="vsep" />
        <button className="ghost icon" onClick={splitSelected} title="Split (Ctrl+B)"><Icon name="split" /></button>
        <button className="ghost icon" disabled={!selection.length} onClick={() => deleteSelected(false)} title="Delete (Del)"><Icon name="delete" /></button>
        <button className="ghost icon" disabled={!selection.length} onClick={duplicateSelected} title="Duplicate (Ctrl+D)"><Icon name="duplicate" /></button>
        <button className="ghost icon" disabled={!selection.length} onClick={() => useStore.getState().update((p) => { for (const t of p.tracks) for (const g of t.segments) if (selection.includes(g.id)) g.flipH = !g.flipH; })} title="Mirror"><Icon name="flip" /></button>
        <button className="ghost icon" disabled={!selection.length} onClick={() => useStore.getState().update((p) => { for (const t of p.tracks) for (const g of t.segments) if (selection.includes(g.id) && g.kind !== 'audio') g.transform.rotation = ((g.transform.rotation + 90 + 180) % 360) - 180; })} title="Rotate 90°"><Icon name="rotate" /></button>
        <button className="ghost icon" disabled={!selection.length} onClick={toggleExtractAudio} title="Extract / restore audio (Ctrl+Shift+S)"><Icon name="extract" /></button>
        <button className="ghost icon" disabled={!selection.length} onClick={toggleDisabled} title="Turn clip off / on (V)"><Icon name="disable" /></button>
        <span className="vsep" />
        <RoughCutButton />
        <span className="grow" />
        <button className={`ghost icon tg${magnet ? ' on' : ''}`} onClick={() => useStore.getState().toggleMagnet()} title="Main track magnet (P)"><Icon name="magnet" /></button>
        <button className={`ghost icon tg${snapOn ? ' on' : ''}`} onClick={() => setFlag({ snap: !snapOn })} title="Auto snapping (N)"><Icon name="snap" /></button>
        <button className={`ghost icon tg${linkage ? ' on' : ''}`} onClick={() => setFlag({ linkage: !linkage })} title="Linkage (~)"><Icon name="link" /></button>
        <button className={`ghost icon tg${compact ? ' on' : ''}`} onClick={() => { const v = !compact; localStorage.setItem('rs-compact-tl', v ? '1' : '0'); setFlag({ compactTl: v }); }} title={compact ? 'Normal timeline (show thumbnails)' : 'Compact timeline (low rows, no thumbnails)'}><Icon name="compact" /></button>
        <button className={`ghost icon tg${showThumbs ? ' on' : ''}`} disabled={compact} onClick={() => { const v = !showThumbs; localStorage.setItem('rs-thumbs', v ? '1' : '0'); setFlag({ showThumbs: v }); }} title={showThumbs ? 'Hide video thumbnails' : 'Show video thumbnails'}><Icon name="thumbs" /></button>
        <button className="ghost icon" onClick={() => addMarker()} title="Add marker at playhead (M)"><Icon name="marker" /></button>
        <button className={`ghost icon tg${kfPanel ? ' on' : ''}`} onClick={() => setFlag({ kfPanel: !kfPanel })} title="Keyframe panel (Alt+K)"><Icon name="diamond" size={14} /></button>
        <span className="vsep" />
        <button className="ghost icon" onClick={fit} title="Zoom to fit (Shift+Z)"><Icon name="fit" /></button>
        <button className="ghost icon" onClick={() => setPps(pps / 1.4)} title="Zoom out (Ctrl+−)"><Icon name="zoomOut" /></button>
        <input className="zoom" type="range" min={0} max={1} step={0.001} value={Math.log(pps / MIN_PPS) / Math.log(600 / MIN_PPS)} onChange={(e) => setPps(MIN_PPS * Math.pow(600 / MIN_PPS, parseFloat(e.target.value)))} />
        <button className="ghost icon" onClick={() => setPps(pps * 1.4)} title="Zoom in (Ctrl++)"><Icon name="zoomIn" /></button>
      </div>
      <div className="tl-body">
      <div className="tl-scroll" ref={scrollRef} onPointerDown={areaPointerDown}
        onScroll={(e) => contentRef.current?.style.setProperty('--sx', `${e.currentTarget.scrollLeft}px`)}>
        <div className="tl-content" ref={contentRef} style={{ width }}>
          <div className="tl-ruler-row" style={{ height: RULER }}>
            <div className="tl-corner" style={{ width: HEAD }} />
            <div className="tl-ruler" onPointerDown={scrub} onContextMenu={(e) => { e.preventDefault(); const t = timeAt(e.clientX); setMenu({ x: e.clientX, y: e.clientY, items: [{ label: 'Add marker here', key: 'M', run: () => addMarker(t) }] }); }}>
              {(project.markers ?? []).map((m) => (
                <div key={m.id} className="marker" style={{ left: m.t * pps, ['--mc' as string]: m.color } as React.CSSProperties} title={`${m.name} (drag to move, double-click to edit)`}
                  onPointerDown={(e) => markerDrag(e, m.id, m.t)}
                  onDoubleClick={(e) => { e.stopPropagation(); setAsk({ x: e.clientX, y: e.clientY + 12, title: 'Marker', value: m.name, marker: m.id, done: (v) => updateMarker(m.id, { name: v.trim() || m.name }) }); }}>
                  <span>{m.name}</span>
                </div>
              ))}
              {(inPoint !== null || outPoint !== null) && (
                <div className="range" style={{ left: (inPoint ?? 0) * pps, width: Math.max(2, ((outPoint ?? duration) - (inPoint ?? 0)) * pps) }} title="In/out range (export uses it; Alt+X clears)" />
              )}
              {ticks.map((t) => (
                <div key={t} className="tick" style={{ left: t * pps }}><span>{fmtTime(t, project.fps).slice(0, step < 1 ? 8 : 5)}</span></div>
              ))}
              <RenderBar pps={pps} />
            </div>
          </div>
          <div className="tl-newtrack" data-newtrack="top" style={{ marginLeft: HEAD }}><span>Drop here for a new track</span></div>
          {project.tracks.map((track) => (
            <div key={track.id} className={`tl-row kind-${track.kind}${track === main ? ' main' : ''}`} style={{ height: rowHeight(track, compact) }}>
              <div className="tl-head" style={{ width: HEAD }} title={`${track.name}${track === main ? ' (main track)' : ''} · right-click for track options`} onContextMenu={(e) => trackMenu(e, track)}>
                <span className="tkind"><Icon name={track.kind === 'video' ? 'media' : track.kind === 'audio' ? 'audio' : 'text'} size={14} /></span>
                <span className="tname" onDoubleClick={(e) => renameTrack(e, track)} title="Double-click to rename">{track.name}</span>
                <button className={`ghost icon${track.locked ? ' on' : ''}`} title={track.locked ? 'Unlock track' : 'Lock track'} onClick={() => toggleTrack(track.id, 'locked')}><Icon name={track.locked ? 'lock' : 'unlock'} size={14} /></button>
                {track.kind !== 'audio' ? <button className={`ghost icon${track.hidden ? ' on' : ''}`} title={track.hidden ? 'Show track' : 'Hide track'} onClick={() => toggleTrack(track.id, 'hidden')}><Icon name={track.hidden ? 'eyeOff' : 'eye'} size={14} /></button> : <span className="hspace" />}
                {track.kind !== 'text' ? <button className={`ghost icon${track.muted ? ' on' : ''}`} title={track.muted ? 'Unmute track' : 'Mute track'} onClick={() => toggleTrack(track.id, 'muted')}><Icon name={track.muted ? 'mute' : 'volume'} size={14} /></button> : <span className="hspace" />}
                {track.kind !== 'text' ? <button className={`ghost icon solo${track.solo ? ' on' : ''}`} title={track.solo ? 'Solo off' : 'Solo: hear only this track (and other solo tracks)'} onClick={() => setTrack(track.id, { solo: !track.solo })}>S</button> : <span className="hspace" />}
                {!compact && <div className="row-resize" onPointerDown={(e) => startResize(e, track)} title="Drag to change this track's height" />}
              </div>
              <div className={`tl-lane${tool === 'blade' ? ' blade' : ''}`} data-track={track.id} onPointerDown={lanePointerDown} onContextMenu={(e) => laneMenu(e, track)}
                onDragOver={(e) => onDragOver(e, track)} onDragLeave={() => setGuide(null)} onDrop={(e) => onDrop(e, track)}>
                {ghost && ghost.track === track.id && (
                  <div className={`seg-ghost seg-${ghost.kind}${ghost.busy ? ' busy' : ''}`} style={{ left: ghost.t * pps, width: Math.max(4, ghost.d * pps) }}>{ghost.busy ? `${ghost.name} → goes on a new track (clips here)` : ghost.name}</div>
                )}
                {track.segments.map((s) => {
                  const m = material(project, s.materialId);
                  const a = m ? assets[m.id] : undefined;
                  const sel = selection.includes(s.id);
                  const style: React.CSSProperties = { left: s.start * pps, width: Math.max(2, s.duration * pps) };
                  const curve = !!(s.speedCurve && s.speedCurve.length > 1);
                  const grip = { width: Math.max(3, Math.min(9, (s.duration * pps) / 4)) }; // short clips keep a middle to grab
                  const snd = s.kind === 'audio' || (s.kind === 'video' && !!m?.hasAudio);
                  const apart = s.kind === 'video' && !!s.linkedAudioId && findSeg(project, s.linkedAudioId)?.seg.materialId === s.materialId; // its sound is on its own clip
                  // video: thumbnails at their real shape, each showing the frame nearest its spot (like CapCut)
                  let tiles: React.ReactNode = null;
                  if (compact) { /* compact: no thumbnails or waveforms, just the coloured clip and its name */ }
                  else if (s.kind === 'video' && showThumbs && a?.filmstrip && a.filmstripFrames && m) {
                    const frames = a.filmstripFrames;
                    const tw = Math.max(20, (rowHeight(track, compact) - 6) * (m.width / Math.max(1, m.height)));
                    const n = Math.min(200, Math.ceil((s.duration * pps) / tw));
                    tiles = Array.from({ length: n }, (_, i) => {
                      const local = Math.min(s.duration, ((i + 0.5) * tw) / pps);
                      const idx = Math.max(0, Math.min(frames - 1, Math.floor(((s.srcStart + srcOffset(s, local)) / Math.max(0.01, m.duration)) * frames)));
                      return <span key={i} className="tile" style={{ left: i * tw, width: tw, backgroundImage: `url(${a.filmstrip})`, backgroundSize: `${frames * tw}px 100%`, backgroundPositionX: -idx * tw }} />;
                    });
                  } else if (curve && s.kind === 'audio' && m && a?.waveform) {
                    // curve speed: no simple mapping from source to timeline, so stretch the used part across the clip
                    const k = s.duration / Math.max(0.01, srcOffset(s, s.duration));
                    style.backgroundImage = `url(${a.waveform})`; style.backgroundSize = `${m.duration * k * pps}px 100%`; style.backgroundPositionX = `${-s.srcStart * k * pps}px`;
                  } else if (s.kind === 'image' && a?.thumb) {
                    style.backgroundImage = `url(${a.thumb})`;
                    style.backgroundSize = 'auto 100%';
                    style.backgroundRepeat = 'repeat-x';
                  } else if (s.kind === 'audio' && a?.waveform && m) {
                    style.backgroundImage = `url(${a.waveform})`;
                    style.backgroundSize = `${(m.duration / s.speed) * pps}px 100%`;
                    style.backgroundPositionX = `${-(s.srcStart / s.speed) * pps}px`;
                  }
                  if (s.color) (style as Record<string, unknown>)['--lbl'] = s.color;
                  return (
                    <div key={s.id} data-id={s.id} className={`seg seg-${s.kind}${sel ? ' sel' : ''}${track.locked ? ' locked' : ''}${s.disabled ? ' off' : ''}${s.color ? ' lbl' : ''}`} style={style}
                      onPointerDown={(e) => startDrag(e, s, track, 'move')} onContextMenu={(e) => clipMenu(e, s)}
                      onDoubleClick={(e) => { e.stopPropagation(); useStore.getState().setTime(s.start); }}>
                      {tiles && <div className="tiles">{tiles}</div>}
                      {!compact && s.kind === 'video' && a?.waveform && m && !s.muted && !curve && (
                        <div className="vwave" style={{ backgroundImage: `url(${a.waveform})`, backgroundSize: `${(m.duration / s.speed) * pps}px 100%`, backgroundPositionX: -(s.srcStart / s.speed) * pps }} />
                      )}
                      <div className="handle l" style={grip} onPointerDown={(e) => startDrag(e, s, track, 'left')} />
                      <div className="seg-label">
                        {s.transitionIn.type !== 'none' && <span className="badge tr" title={`Transition: ${s.transitionIn.type}`}>⋈</span>}
                        {snd && s.muted && !apart && <span className="badge mute" title="Muted (Ctrl+M to unmute)"><Icon name="mute" size={11} /></span>}
                        {s.mask && s.mask.type !== 'none' && <span className="badge" title="Masked">mask</span>}
                        {s.disabled && <span className="badge off" title="Turned off (V)">off</span>}
                        {curve ? <span className="badge" title="Curve speed">∿ {s.curveName ?? 'Curve'}</span> : s.speed !== 1 && <span className="badge">{s.speed}x</span>}
                        {s.groupId && <span className="badge" title="Grouped (Ctrl+Shift+G to ungroup)">⧉</span>}
                        {(s.linkedAudioId || s.linkedVideoId) && <span className="badge" title="Linked audio (Ctrl+Shift+S to restore)">🔗</span>}
                        {s.compound && <span className="badge" title="Compound clip (Alt+Shift+G to undo)">▣</span>}
                        {s.chroma.enabled && <span className="badge">key</span>}
                        <span className="nm">{s.kind === 'text' ? s.text?.text : s.name ?? m?.name}</span>
                        {s.kind !== 'text' && <span className="sdur">{fmtLong(s.duration, project.fps)}</span>}
                      </div>
                      {sel && [...new Set(s.keyframes.map((k) => k.t.toFixed(4)))].map((ts) => {
                        const t = s.keyframes.find((k) => k.t.toFixed(4) === ts)!.t;
                        const props = s.keyframes.filter((k) => near(k.t, t)).map((k) => k.prop).join(', ');
                        return (
                          <span key={ts} className={`kf${kfSel?.seg === s.id && near(kfSel.t, t) ? ' picked' : ''}`} style={{ left: t * pps - 6 }}
                            title={`Keyframe (${props}) · drag to move, double-click or Delete to remove`}
                            onPointerDown={(e) => kfDrag(e, s, t)}
                            onDoubleClick={(e) => { e.stopPropagation(); deleteKfAt(s.id, t); setKfSel(null); }} />
                        );
                      })}
                      {(s.fadeIn > 0 || s.fadeOut > 0) && (
                        <svg className="fades" width="100%" height="100%" preserveAspectRatio="none" viewBox={`0 0 ${Math.max(1, s.duration * pps)} 10`}>
                          {s.fadeIn > 0 && <polygon points={`0,0 ${s.fadeIn * pps},0 0,10`} />}
                          {s.fadeOut > 0 && <polygon points={`${(s.duration - s.fadeOut) * pps},0 ${s.duration * pps},0 ${s.duration * pps},10`} />}
                        </svg>
                      )}
                      <div className="handle r" style={grip} onPointerDown={(e) => startDrag(e, s, track, 'right')} />
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
          <div className="tl-newtrack bottom" data-newtrack="bottom" style={{ marginLeft: HEAD }} />
          {kfSeg && KEY_PROPS.map((prop) => (
            <div key={prop} className="tl-row kf-row" style={{ height: 22 }}>
              <div className="tl-head" style={{ width: HEAD }}><span className="tname">◆ {prop}</span></div>
              <div className="tl-lane" onPointerDown={(e) => kfAdd(e, kfSeg.seg.id, prop)} title="Shift+click to add a keyframe">
                <div className="kf-span" style={{ left: kfSeg.seg.start * pps, width: kfSeg.seg.duration * pps }} />
                {kfSeg.seg.keyframes.filter((k) => k.prop === prop).map((k, i) => (
                  <span key={i} className="kf big" style={{ left: (kfSeg.seg.start + k.t) * pps - 5 }} title={`${prop} = ${k.v.toFixed(2)}`}
                    onPointerDown={(e) => { e.stopPropagation(); useStore.getState().setTime(kfSeg.seg.start + k.t); }}
                    onDoubleClick={(e) => { e.stopPropagation(); useStore.getState().update((p) => { const f = findSeg(p, kfSeg.seg.id); if (f) f.seg.keyframes = f.seg.keyframes.filter((x) => !(x.prop === k.prop && x.t === k.t)); }); }} />
                ))}
              </div>
            </div>
          ))}
          {kfPanel && !kfSeg && <div className="kf-hint" style={{ marginLeft: HEAD }}>Keyframe panel: select one clip to see its keyframes. Shift+click a row to add one, double-click a diamond to remove it.</div>}
          {/* lines drawn over the lanes; cut off at the track-name column so they never run over it */}
          <div className="tl-overlay">
            {guide !== null && <div className="snap-guide" style={{ left: HEAD + guide * pps }}><span>{fmtTime(guide, project.fps)}</span></div>}
            {box && <div className="marquee" style={{ left: box.x0, top: box.y0, width: box.x1 - box.x0, height: box.y1 - box.y0 }} />}
            <Playhead />
            <RoughCutLayer pps={pps} head={HEAD} top={RULER} />
          </div>
        </div>
      </div>
      <VolumeBar />
      </div>
      {menu && (
        <div className="ctx-veil" onPointerDown={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }}>
          <div className="ctx-menu" style={{ left: Math.min(menu.x, window.innerWidth - 230), top: Math.min(menu.y, window.innerHeight - menu.items.length * 26 - 10) }} onPointerDown={(e) => e.stopPropagation()}>
            {menu.items.map((it, i) => it === '-' ? <div key={i} className="ctx-sep" /> : it.colors ? (
              <div key={i} className="ctx-colors"><span>{it.label}</span>
                <button className="sw none" title="No colour" onClick={() => { setClipColor(undefined); setMenu(null); }} />
                {LABEL_COLORS.map((c) => <button key={c} className="sw" style={{ background: c }} onClick={() => { setClipColor(c); setMenu(null); }} />)}
              </div>
            ) : (
              <button key={i} className="ctx-item" disabled={it.off} onClick={() => { setMenu(null); it.run?.(); }}><span>{it.label}</span>{it.key && <kbd>{it.key}</kbd>}</button>
            ))}
          </div>
        </div>
      )}
      {ask && <AskBox ask={ask} close={() => setAsk(null)} />}
    </section>
  );
}

function AskBox({ ask, close }: { ask: Ask; close: () => void }) {
  const [v, setV] = useState(ask.value);
  const marker = useStore((s) => (ask.marker ? s.project.markers?.find((m) => m.id === ask.marker) : undefined));
  const ok = () => { ask.done(v); close(); };
  return (
    <div className="ctx-veil" onPointerDown={close}>
      <div className="ask-box" style={{ left: Math.min(ask.x, window.innerWidth - 250), top: Math.min(ask.y, window.innerHeight - 120) }} onPointerDown={(e) => e.stopPropagation()}>
        <div className="ask-title">{ask.title}</div>
        <input autoFocus value={v} onChange={(e) => setV(e.target.value)} onFocus={(e) => e.target.select()}
          onKeyDown={(e) => { if (e.key === 'Enter') ok(); else if (e.key === 'Escape') close(); }} />
        {marker && (
          <div className="ask-colors">
            {LABEL_COLORS.map((c) => <button key={c} className={`sw${marker.color === c ? ' on' : ''}`} style={{ background: c }} onClick={() => updateMarker(marker.id, { color: c })} />)}
          </div>
        )}
        <div className="ask-row">
          {marker && <button className="ghost danger" onClick={() => { updateMarker(marker.id, null); close(); }}>Delete marker</button>}
          <span className="grow" />
          <button className="ghost" onClick={close}>Cancel</button>
          <button className="primary" onClick={ok}>OK</button>
        </div>
      </div>
    </div>
  );
}

function Playhead() {
  const time = useStore((s) => s.time);
  const pps = useStore((s) => s.pps);
  return <div className="playhead" style={{ left: HEAD + time * pps }}><div className="knob" /></div>;
}

/** Files dropped on a timeline track: import them, then place them one after another from the drop point. */
async function dropFiles(files: File[], t: number, track: Track | null, zone: 'top' | 'bottom' | null = null) {
  const st = useStore.getState();
  st.setBusy('Importing…');
  const ms: Material[] = [];
  for (const f of files) { try { ms.push(await materialFromFile(f)); } catch (e) { st.notify((e as Error).message); } }
  st.setBusy(null);
  if (!ms.length) return; // each failure was already reported
  placeMaterials(registerMaterials(ms), t, track, zone);
}

/**
 * Put materials on the timeline one after another from `t`: on `track` when it's the right kind, on a new
 * track above / below everything for a new-track strip, else on the first free track of the right kind.
 */
function placeMaterials(ms: Material[], t: number, track: Track | null, zone: 'top' | 'bottom' | null) {
  const ids: string[] = [];
  useStore.getState().update((p) => {
    let at = t;
    const made = new Map<string, Track>(); // one new track per kind for this drop
    for (const m of ms) {
      const seg = segmentFromMaterial(m, at);
      const kind = trackKindFor(seg.kind);
      if (zone) {
        let nt = made.get(kind);
        if (!nt) { nt = insertTrack(p, kind, zone); made.set(kind, nt); }
        nt.segments.push(seg);
        sortTrack(nt);
      } else placeSegment(p, seg, track && track.kind === kind ? track.id : undefined);
      ids.push(seg.id);
      at += seg.duration;
    }
  });
  useStore.getState().select(ids);
}
