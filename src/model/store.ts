import { create } from 'zustand';
import type { MaterialAssets, Project } from './types';
import { newProject } from './defaults';
import { compactMain, orderTracks } from './ops';

const MAX_HISTORY = 150;
/** Furthest zoom-out of the timeline (pixels per second): 0.2 fits about 2 hours on a normal screen. */
export const MIN_PPS = 0.2;

interface State {
  project: Project;
  filePath: string | null;
  /** Goes up each time a project is opened: lets slow work see that it is still the same project. */
  loads: number;
  dirty: boolean;
  past: Project[];
  future: Project[];
  tx: Project | null;
  selection: string[];
  time: number;
  playing: boolean;
  rate: number;       // J/K/L shuttle: 1 = normal, 2/4 = fast forward, negative = backwards
  showThumbs: boolean; // video thumbnails on timeline clips (view only)
  home: boolean;      // the projects home screen is showing
  historyFor: { file: string; damaged?: boolean } | null; // the Version history window is open for this project
  roughCut: RoughCutView | null; // the automatic rough cut is running (drawn live on the timeline)
  busyCancel: (() => void) | null; // a Cancel button on the busy overlay
  pps: number; // timeline pixels per second
  assets: Record<string, MaterialAssets>;
  busy: string | null; // status text for long tasks
  toast: string | null;
  tool: 'select' | 'blade' | 'ripple' | 'roll' | 'slip' | 'slide';
  snap: boolean;      // N
  magnet: boolean;    // P: main track stays gap-free
  toggleMagnet: () => void;
  linkage: boolean;   // ~: clips on top of a main-track clip move with it
  guides: boolean;    // S: preview guides
  previewQuality: 'smooth' | 'best'; // smooth: light copies; best: original files at full sharpness (saved)
  igOverlay: boolean; // Instagram Reels buttons drawn over the preview (view only, never exported; saved)
  loopPlay: boolean;  // playback starts again at the end (or at the in point) (saved)
  playStats: boolean; // fps / dropped frames shown on the preview (saved)
  kfPanel: boolean;   // Alt+K
  maskEdit: boolean;  // the Mask tab is open: the mask's handles are drawn over the preview
  filesMoving: boolean; // the project's folder is being renamed: the preview lets go of its files
  compactTl: boolean; // compact timeline: low rows, no thumbnails (view only, saved between sessions)
  inPoint: number | null;
  outPoint: number | null;
  inspectorReq: { tab: string; n: number } | null; // ask the inspector to open a tab

  /** Change the project with an undo step. */
  update: (fn: (p: Project) => void) => void;
  /** Start a drag: later `live` changes become one undo step at `end`. */
  begin: () => void;
  cancel: () => void; // drop the changes since begin(), with no undo step
  liveFrom: (fn: (p: Project) => void) => void; // redo an edit on the state from begin() (exact while dragging)
  live: (fn: (p: Project) => void) => void;
  end: () => void;
  undo: () => void;
  redo: () => void;
  load: (p: Project, filePath: string | null) => void;
  setTime: (t: number) => void;
  setPlaying: (v: boolean) => void;
  select: (ids: string[]) => void;
  setPps: (v: number) => void;
  setAssets: (id: string, a: MaterialAssets) => void;
  setBusy: (s: string | null) => void;
  notify: (s: string) => void;
  setFilePath: (p: string | null) => void;
  markSaved: () => void;
  set: (patch: Partial<State>) => void;
  openTab: (tab: string) => void;
}

/** A project to show, with the selection cut down to clips that exist in it (undo can remove selected clips). */
const keepSelection = (project: Project, selection: string[]) => {
  const ids = new Set(project.tracks.flatMap((t) => t.segments.map((s) => s.id)));
  return { project, selection: selection.filter((id) => ids.has(id)) };
};

export const useStore = create<State>((set, get) => ({
  project: newProject(),
  filePath: null,
  loads: 0,
  dirty: false,
  past: [],
  future: [],
  tx: null,
  selection: [],
  time: 0,
  playing: false,
  rate: 1,
  showThumbs: localStorage.getItem('rs-thumbs') !== '0',
  home: false,
  historyFor: null,
  roughCut: null,
  busyCancel: null,
  pps: 60,
  assets: {},
  busy: null,
  toast: null,
  tool: 'select',
  snap: true,
  magnet: false,
  linkage: true,
  guides: false,
  previewQuality: localStorage.getItem('rs-preview-quality') === 'best' ? 'best' : 'smooth',
  igOverlay: localStorage.getItem('rs-ig-overlay') === '1',
  loopPlay: localStorage.getItem('rs-loop') === '1',
  playStats: localStorage.getItem('rs-play-stats') === '1',
  kfPanel: false,
  maskEdit: false,
  filesMoving: false,
  compactTl: localStorage.getItem('rs-compact-tl') === '1',
  inPoint: null,
  outPoint: null,
  inspectorReq: null,

  update: (fn) => {
    const { project, past } = get();
    const next = structuredClone(project);
    fn(next);
    if (get().magnet) compactMain(next);
    orderTracks(next);
    set({ project: next, past: [...past.slice(-MAX_HISTORY), project], future: [], dirty: true });
  },
  toggleMagnet: () => {
    const on = !get().magnet;
    set({ magnet: on });
    if (on) get().update(() => {}); // close the gaps now, as one undo step
    get().notify(on ? 'Main track magnet on: gaps closed' : 'Main track magnet off');
  },
  begin: () => set({ tx: get().project }),
  liveFrom: (fn) => { const next = structuredClone(get().tx ?? get().project); fn(next); set({ project: next }); },
  cancel: () => { const tx = get().tx; if (tx) set({ project: tx, tx: null }); },
  live: (fn) => {
    const next = structuredClone(get().project);
    fn(next);
    set({ project: next });
  },
  end: () => {
    const { tx, past, magnet } = get();
    // dragged and put back: nothing changed, so no undo step
    if (tx && tx !== get().project && JSON.stringify([tx.tracks, tx.markers]) === JSON.stringify([get().project.tracks, get().project.markers])) { set({ project: tx, tx: null }); return; }
    if (tx && tx !== get().project) { const next = structuredClone(get().project); if (magnet) compactMain(next); orderTracks(next); set({ project: next }); }
    const project = get().project;
    if (tx && tx !== project) set({ past: [...past.slice(-MAX_HISTORY), tx], future: [], dirty: true });
    set({ tx: null });
  },
  undo: () => {
    const { past, project, future, tx } = get();
    if (!past.length || tx) return; // never in the middle of a drag
    set({ ...keepSelection(past[past.length - 1], get().selection), past: past.slice(0, -1), future: [project, ...future], dirty: true });
  },
  redo: () => {
    const { past, project, future, tx } = get();
    if (!future.length || tx) return;
    set({ ...keepSelection(future[0], get().selection), future: future.slice(1), past: [...past, project], dirty: true });
  },
  load: (p, filePath) => set({ loads: get().loads + 1, project: p, filePath, past: [], future: [], tx: null, selection: [], time: 0, playing: false, dirty: false, inPoint: null, outPoint: null }),
  setTime: (t) => set({ time: Math.max(0, t) }),
  setPlaying: (v) => set(v ? { playing: true } : { playing: false, rate: 1 }),
  select: (ids) => set({ selection: ids }),
  setPps: (v) => set({ pps: Math.min(600, Math.max(MIN_PPS, v)) }),
  setAssets: (id, a) => set({ assets: { ...get().assets, [id]: { ...get().assets[id], ...a } } }),
  setBusy: (s) => set({ busy: s }),
  notify: (s) => {
    set({ toast: s });
    setTimeout(() => { if (get().toast === s) set({ toast: null }); }, 3500);
  },
  setFilePath: (p) => set({ filePath: p }),
  markSaved: () => set({ dirty: false }),
  set: (patch) => set(patch),
  openTab: (tab) => set({ inspectorReq: { tab, n: (get().inspectorReq?.n ?? 0) + 1 } }),
}));

/** What the timeline shows while the rough cut runs: the scan line, and the parts it will cut (timeline time). */
export interface RoughCutView {
  phase: 'listening' | 'cutting';
  scan: number;
  label: string;
  marks: { id: string; t0: number; t1: number; kind: 'pause' | 'retake' | 'filler' | 'ends'; text?: string; cutting?: boolean }[];
}
