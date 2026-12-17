import { useEffect, useRef, useState } from 'react';
import { saveFrame } from './ui/PreviewExtras';
import { bridge as rsBridge } from './api';
import { useStore as rsStore } from './model/store';
// the main process keeps each project's generated files in the project's folder: tell it which one is open
void rsBridge?.projectCurrent(rsStore.getState().filePath);
rsStore.subscribe((s, prev) => { if (s.filePath !== prev.filePath) void rsBridge?.projectCurrent(s.filePath); });
import { bridge, isDesktop } from './api';
import { useStore } from './model/store';
import { findSeg, projectDuration } from './model/ops';
import { cancelExport, exportAudioOnly, exportVideo, lastExportInfo } from './engine/exporter';
import { LeftPanel, importFiles } from './ui/LeftPanel';
import { Preview } from './ui/Preview';
import { Inspector } from './ui/Inspector';
import { Timeline } from './ui/Timeline';
import { fmtTime } from './ui/controls';
import {
  clearRange, createCompound, goHome, renameProject, createProject, toggleMuteSelected, touchProject, toggleLink, rippleTrimToPlayhead, addMarker, jumpMarker, loadProjectJson, deleteSelected, duplicateSelected, copySelected, cutSelected, pasteClips, groupSelected, jumpCut, nudgeVolume, openProject, rangeFromSelection, resetProject,
  saveProject, selectSide, setInOut, splitAll, splitSelected, toggleDisabled, toggleExtractAudio, toggleKeyframe, undoCompound,
} from './ui/actions';
import { SHORTCUTS } from './ui/shortcuts';
import { ClaudePanel } from './ui/ClaudePanel';
import { Home } from './ui/Home';
import { RecoveryPrompt, VersionHistory, useRecoveryJournal } from './ui/Safety';
import { Icon } from './ui/Icon';

/** Panel sizes, remembered between sessions. */
function useLayout() {
  const [l, setL] = useState(() => {
    try { return { left: 560, right: 330, claude: 360, timeline: 330, ...JSON.parse(localStorage.getItem('rs-layout') || '{}') }; }
    catch { return { left: 560, right: 330, claude: 360, timeline: 330 }; }
  });
  useEffect(() => { localStorage.setItem('rs-layout', JSON.stringify(l)); }, [l]);
  return [l, setL] as const;
}

/** Drag handle between panels. */
/** Side panel widths, shrunk in proportion when the window is too narrow so the player keeps at least 360 px. */
function fitColumns(l: { left: number; right: number; claude: number }, claude: boolean, winW: number) {
  const sides = [l.left, l.right, ...(claude ? [l.claude] : [])];
  const mins = [240, 250, 270];
  const avail = winW - 12 - (claude ? 12 : 8) - 360;
  const total = sides.reduce((a, b) => a + b, 0);
  const k = total > avail ? Math.max(0, avail) / total : 1;
  const w = sides.map((v, i) => Math.round(Math.max(mins[i], v * k)));
  return `${w[0]}px 4px minmax(320px,1fr) 4px ${w[1]}px${claude ? ` 4px ${w[2]}px` : ''}`;
}

function Splitter({ dir, onDrag }: { dir: 'x' | 'y'; onDrag: (d: number) => void }) {
  return (
    <div className={`splitter ${dir}`} onPointerDown={(e) => {
      e.preventDefault();
      let last = dir === 'x' ? e.clientX : e.clientY;
      const move = (ev: PointerEvent) => { const v = dir === 'x' ? ev.clientX : ev.clientY; onDrag(v - last); last = v; };
      const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); document.body.classList.remove('dragging'); };
      document.body.classList.add('dragging');
      window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
    }} />
  );
}

/** The project name in the title bar: click to rename (renames the project file too). */
function ProjectTitle({ name }: { name: string }) {
  const [edit, setEdit] = useState(false);
  if (edit) return (
    <input className="title title-edit" autoFocus defaultValue={name} onFocus={(e) => e.target.select()}
      onBlur={(e) => { setEdit(false); void renameProject(e.target.value); }}
      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') { (e.target as HTMLInputElement).value = name; setEdit(false); } }} />
  );
  return <button className="title title-btn" onClick={() => setEdit(true)} title="Click to rename the project">{name}</button>;
}

function MainMenu({ onExport, onKeys }: { onExport: () => void; onKeys: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('pointerdown', h);
    return () => window.removeEventListener('pointerdown', h);
  }, [open]);
  const item = (label: string, key: string, fn: () => void, disabled = false) => (
    <button disabled={disabled} onClick={() => { setOpen(false); fn(); }}><span>{label}</span><kbd>{key}</kbd></button>
  );
  const notify = (e: Error) => useStore.getState().notify(e.message);
  return (
    <div className="menu-wrap" ref={ref}>
      <button className={`menu-btn${open ? ' on' : ''}`} onClick={() => setOpen(!open)}>Menu <Icon name="chevron" size={12} /></button>
      {open && (
        <div className="menu">
          {item('Home (all projects)', '', () => void goHome())}
          {item('New project', '', () => { if (useStore.getState().dirty && useStore.getState().filePath) void saveProject(false).then(() => createProject()); else resetProject(); })}
          {item('Open project…', 'Ctrl+O', () => void openProject().catch(notify), !isDesktop)}
          {item('Save', 'Ctrl+S', () => void saveProject(false))}
          {item('Save as…', 'Ctrl+Alt+S', () => void saveProject(true))}
          {item('Version history…', '', () => { const f = useStore.getState().filePath; if (f) useStore.getState().set({ historyFor: { file: f } }); }, !useStore.getState().filePath)}
          <hr />
          {item('Undo', 'Ctrl+Z', () => useStore.getState().undo())}
          {item('Redo', 'Ctrl+Y', () => useStore.getState().redo())}
          <hr />
          {item('Export…', 'Ctrl+E', onExport)}
          {item('Keyboard shortcuts', '?', onKeys)}
        </div>
      )}
    </div>
  );
}

/** "Auto saved: 23:28:47" like CapCut: saves every 20 s when the project already has a file. */
function useAutoSave() {
  const [saved, setSaved] = useState<string | null>(null);
  useEffect(() => {
    const id = setInterval(async () => {
      const st = useStore.getState();
      if (!st.dirty || !st.filePath || st.tx || st.busy || st.filesMoving || !bridge) return;
      try {
        const path = await bridge.saveProject(JSON.stringify(st.project, null, 1), st.filePath);
        if (path) { st.markSaved(); setSaved(new Date().toLocaleTimeString([], { hour12: false })); void touchProject(path); }
      } catch {}
    }, 20000);
    const unsub = useStore.subscribe((s, prev) => { if (!s.dirty && prev.dirty) setSaved(new Date().toLocaleTimeString([], { hour12: false })); });
    return () => { clearInterval(id); unsub(); };
  }, []);
  return saved;
}

export function App() {
  const [exporting, setExporting] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [keys, setKeys] = useState(false);
  useEffect(() => { const h = () => setKeys((v) => !v); window.addEventListener('rs-keys', h); return () => window.removeEventListener('rs-keys', h); }, []);
  const toast = useStore((s) => s.toast);
  const dirty = useStore((s) => s.dirty);
  const name = useStore((s) => s.project.name);
  const home = useStore((s) => s.home);
  const filePath = useStore((s) => s.filePath);
  const [layout, setLayout] = useLayout();
  const [winW, setWinW] = useState(window.innerWidth);
  useEffect(() => { const f = () => setWinW(window.innerWidth); window.addEventListener('resize', f); return () => window.removeEventListener('resize', f); }, []);
  const [claude, setClaude] = useState(() => localStorage.getItem('rs-claude') === '1');
  useEffect(() => { localStorage.setItem('rs-claude', claude ? '1' : '0'); }, [claude]);
  useEffect(() => {
    const h = () => setExporting(true);
    window.addEventListener('rs-export', h);
    return () => window.removeEventListener('rs-export', h);
  }, []);
  const saved = useAutoSave();
  useRecoveryJournal();
  const clampW = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

  useEffect(() => { document.title = `${dirty ? '• ' : ''}${name} – Reel Studio`; }, [dirty, name]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        if (e.key === 'Escape') (e.target as HTMLElement).blur();
        return;
      }
      const st = useStore.getState();
      if (st.busy || st.home) return;
      const ctrl = e.ctrlKey || e.metaKey, shift = e.shiftKey, alt = e.altKey;
      const fps = st.project.fps;
      const k = e.key.toLowerCase();
      const code = e.code;
      const one = () => st.selection.length > 0 || (st.notify('Select a clip first'), false);
      const run = (fn: () => void) => { e.preventDefault(); fn(); };

      if (k === ' ') run(() => { if (!st.playing && st.time >= projectDuration(st.project) - 0.01) st.setTime(0); st.setPlaying(!st.playing); });
      // ---- with Ctrl ----
      else if (ctrl && k === 'z' && !shift) run(st.undo);
      else if (ctrl && (k === 'y' || (k === 'z' && shift))) run(st.redo);
      else if (ctrl && shift && k === 's') run(toggleExtractAudio);
      else if (ctrl && k === 's') run(() => void saveProject(alt));
      else if (ctrl && k === 'o') run(() => void openProject());
      else if (ctrl && shift && k === 'e') run(() => void saveFrame());
      else if (ctrl && k === 'e') run(() => window.dispatchEvent(new Event('rs-export')));
      else if (ctrl && !shift && !alt && k === 'c') run(() => void copySelected());
      else if (ctrl && !shift && !alt && k === 'x') run(cutSelected);
      else if (ctrl && !shift && !alt && k === 'v') run(pasteClips);
      else if (ctrl && k === 'd') run(duplicateSelected);
      else if (ctrl && shift && k === 'b') run(splitAll);
      else if (ctrl && k === 'b') run(splitSelected);
      else if (ctrl && k === 'a') run(() => st.select(st.project.tracks.filter((t) => !t.locked).flatMap((t) => t.segments.map((s) => s.id))));
      else if (ctrl && shift && k === 'g') run(() => groupSelected(false));
      else if (ctrl && k === 'g') run(() => groupSelected(true));
      else if (ctrl && k === 'r') run(() => { if (one()) st.openTab('speed'); });
      else if (ctrl && (code === 'Period' || k === '.')) run(() => nudgeVolume(0.1));
      else if (ctrl && (code === 'Comma' || k === ',')) run(() => nudgeVolume(-0.1));
      else if (ctrl && (k === '=' || k === '+' || code === 'NumpadAdd')) run(() => st.setPps(st.pps * 1.25));
      else if (ctrl && (k === '-' || code === 'NumpadSubtract')) run(() => st.setPps(st.pps / 1.25));
      else if (ctrl && !shift && code === 'KeyL') run(toggleLink);
      else if (ctrl && !shift && !alt && code === 'KeyM') run(toggleMuteSelected);
      else if (ctrl && shift && code === 'KeyM') run(() => jumpMarker(-1));
      else if (ctrl) return;
      // ---- with Alt ----
      else if (alt && shift && code === 'KeyG') run(undoCompound);
      else if (alt && code === 'KeyG') run(() => void createCompound());
      else if (alt && code === 'KeyK') run(() => st.set({ kfPanel: !st.kfPanel }));
      else if (alt && code === 'KeyX') run(clearRange);
      else if (alt) return;
      // ---- with Shift ----
      else if (shift && code === 'KeyB') run(() => { if (one()) st.openTab('speed-curve'); });
      else if (shift && code === 'KeyX') run(rangeFromSelection);
      else if (shift && code === 'KeyM') run(() => jumpMarker(1));
      else if (shift && code === 'KeyK' && st.selection.length === 1 && findSeg(st.project, st.selection[0])) run(() => toggleKeyframe(st.selection[0]));
      else if (shift && code === 'KeyZ') run(() => window.dispatchEvent(new Event('rs-fit')));
      else if (k === '?' || k === 'f1') run(() => window.dispatchEvent(new Event('rs-keys')));
      // ---- plain keys ----
      else if (k === 'delete' || k === 'backspace') run(() => deleteSelected(shift));
      else if (k === 'arrowleft') run(() => st.setTime(st.time - (shift ? 10 : 1) / fps));
      else if (k === 'arrowright') run(() => st.setTime(st.time + (shift ? 10 : 1) / fps));
      else if (k === 'arrowup') run(() => jumpCut(-1));
      else if (k === 'arrowdown') run(() => jumpCut(1));
      else if (k === 'home') run(() => st.setTime(0));
      else if (k === 'end') run(() => st.setTime(projectDuration(st.project)));
      else if (shift) return;
      else if (code === 'KeyA') run(() => st.set({ tool: 'select' }));
      else if (code === 'KeyB') run(() => st.set({ tool: 'blade' }));
      else if (code === 'KeyS') run(() => st.set({ guides: !st.guides }));
      else if (code === 'KeyP') run(() => st.toggleMagnet());
      else if (code === 'KeyN') run(() => { st.set({ snap: !st.snap }); st.notify(`Auto snapping ${!st.snap ? 'on' : 'off'}`); });
      else if (code === 'Backquote' || k === '~' || k === '`') run(() => { st.set({ linkage: !st.linkage }); st.notify(`Linkage ${!st.linkage ? 'on' : 'off'}`); });
      else if (code === 'KeyV') run(toggleDisabled);
      else if (code === 'BracketLeft') run(() => selectSide(-1));
      else if (code === 'BracketRight') run(() => selectSide(1));
      else if (code === 'KeyI') run(() => setInOut('in'));
      else if (code === 'KeyO') run(() => setInOut('out'));
      else if (code === 'KeyR') run(() => st.set({ tool: 'ripple' }));
      else if (code === 'KeyE') run(() => st.set({ tool: 'roll' }));
      else if (code === 'KeyY') run(() => st.set({ tool: 'slip' }));
      else if (code === 'KeyU') run(() => st.set({ tool: 'slide' }));
      else if (code === 'KeyQ') run(() => rippleTrimToPlayhead('start'));
      else if (code === 'KeyW') run(() => rippleTrimToPlayhead('end'));
      else if (code === 'KeyM') run(() => addMarker());
      // J / K / L shuttle: L forward (again = 2x, 4x, 8x), J backwards (again = faster), K stops
      else if (code === 'KeyL') run(() => { const r = st.playing && st.rate > 0 ? Math.min(8, st.rate * 2) : 1; st.set({ rate: r }); st.setPlaying(true); if (r > 1) st.notify(`Playing ${r}x`); });
      else if (code === 'KeyJ') run(() => { const r = st.playing && st.rate < 0 ? Math.max(-8, st.rate * 2) : -1; st.set({ rate: r }); st.setPlaying(true); st.notify(`Playing backwards ${-r}x`); });
      else if (code === 'KeyK') run(() => st.setPlaying(false));
      else if (k === 'escape') run(() => { st.select([]); st.set({ tool: 'select' }); });
      else if (k === '=' || k === '+') st.setPps(st.pps * 1.25);
      else if (k === '-') st.setPps(st.pps / 1.25);
    };
    window.addEventListener('keydown', onKey);
    // Ctrl+scroll (or a touchpad pinch) must never zoom the whole window; only the timeline uses it
    const noPageZoom = (e: WheelEvent) => { if (e.ctrlKey) e.preventDefault(); };
    window.addEventListener('wheel', noPageZoom, { passive: false });
    // a project passed to the app (from the launcher or a second launch)
    const openFile = (r: { filePath: string; json: string; damaged?: boolean } | null) => {
      if (!r) return;
      if (useStore.getState().dirty && !confirm('Discard unsaved changes and open the project?')) return;
      if (r.damaged) { useStore.getState().set({ home: true, historyFor: { file: r.filePath, damaged: true } }); return; }
      try { loadProjectJson(r.json, r.filePath); useStore.getState().set({ home: false }); } catch (err) { useStore.getState().notify((err as Error).message); }
    };
    // with no project given, start on the projects home screen
    void bridge?.initialProject().then((r) => { if (r) openFile(r); else useStore.getState().set({ home: true }); });
    bridge?.onOpenFile(openFile);
    // the main process asks before closing the window with unsaved changes
    const unsub = useStore.subscribe((s, prev) => { if (s.dirty !== prev.dirty) bridge?.setDirty(s.dirty); });
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('wheel', noPageZoom); unsub(); };
  }, []);

  if (home) return (
    <div className="app home-app">
      <header className="titlebar"><span className="title">Reel Studio · Projects</span></header>
      <Home />
      <VersionHistory />
      <RecoveryPrompt />
      <Busy />
      {toast && <div className="toast">{toast}</div>}
    </div>
  );

  return (
    <div className="app" style={{ ['--tl-h' as any]: `${layout.timeline}px` }}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDropping(!(e.target as Element).closest('.sc-drop')); } }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDropping(false); }}
      onDrop={(e) => { if (e.dataTransfer.files.length) { setDropping(false); if (e.isDefaultPrevented()) return; /* the timeline took it */ e.preventDefault(); void importFiles([...e.dataTransfer.files]); } }}>
      <header className="titlebar">
        <button className="brand" onClick={() => void goHome()} title="Back to all projects"><span className="logo"><Icon name="play" size={11} /></span>Reel Studio</button>
        <MainMenu onExport={() => setExporting(true)} onKeys={() => setKeys(true)} />
        <span className="autosave">{filePath ? <><span className="ok-dot" />{dirty ? 'Unsaved changes' : `Auto saved: ${saved ?? 'on'}`}</> : <span className="muted">Not saved yet · Ctrl+S</span>}</span>
        <ProjectTitle name={name} />
        <span className="tb-right">
          <button className={`tb-btn${claude ? ' on' : ''}`} onClick={() => setClaude(!claude)} title="Claude: edit by chatting"><Icon name="sparkle" size={15} /> Claude</button>
          <button className="tb-btn" onClick={() => setKeys(true)} title="Keyboard shortcuts (?)"><Icon name="keyboard" size={16} /> Shortcut</button>
          <button className="tb-export" onClick={() => setExporting(true)}><Icon name="export" size={15} /> Export</button>
        </span>
      </header>
      <main className="workspace" style={{ gridTemplateColumns: fitColumns(layout, claude, winW) }}>
        <LeftPanel />
        <Splitter dir="x" onDrag={(d) => setLayout((l: any) => ({ ...l, left: clampW(l.left + d, 300, 900) }))} />
        <Preview />
        <Splitter dir="x" onDrag={(d) => setLayout((l: any) => ({ ...l, right: clampW(l.right - d, 280, 560) }))} />
        <Inspector />
        {claude && <Splitter dir="x" onDrag={(d) => setLayout((l: any) => ({ ...l, claude: clampW(l.claude - d, 280, 640) }))} />}
        {claude && <ClaudePanel onClose={() => setClaude(false)} />}
      </main>
      <Splitter dir="y" onDrag={(d) => setLayout((l: any) => ({ ...l, timeline: clampW(l.timeline - d, 130, window.innerHeight - 300) }))} />
      <Timeline />
      {exporting && <ExportDialog onClose={() => setExporting(false)} />}
      {keys && <KeysDialog onClose={() => setKeys(false)} />}
      <VersionHistory />
      <RecoveryPrompt />
      <Busy />
      {toast && <div className="toast">{toast}</div>}
      {dropping && <div className="dropzone">Drop to import</div>}
    </div>
  );
}

function KeysDialog({ onClose }: { onClose: () => void }) {
  useEffect(() => { const h = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, []);
  return (
    <div className="modal-bg" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal keys-modal">
        <h3>Keyboard shortcuts</h3>
        {SHORTCUTS.map((g) => (
          <div key={g.group}>
            <h4>{g.group}</h4>
            <div className="keys-grid">{g.items.map(([k, v]) => <div key={k}><span>{v}</span><kbd>{k}</kbd></div>)}</div>
          </div>
        ))}
        <p className="hint">Save As is Ctrl+Alt+S (Ctrl+Shift+S extracts audio, like CapCut).</p>
        <div className="modal-btns"><button onClick={onClose}>Close</button></div>
      </div>
    </div>
  );
}

function Busy() {
  const busy = useStore((s) => s.busy);
  const cancel = useStore((s) => s.busyCancel);
  return busy ? <div className="busy"><div className="spinner" />{busy}{cancel && <button className="ghost busy-cancel" onClick={cancel}>Cancel</button>}</div> : null;
}

const RES = [
  { label: '480P', short: 480 }, { label: '720P', short: 720 }, { label: '1080P', short: 1080 }, { label: '2K', short: 1440 }, { label: '4K', short: 2160 },
];
const BITRATE = { lower: { label: 'Lower', crf: 26, bpp: 0.05 }, recommended: { label: 'Recommended', crf: 20, bpp: 0.09 }, higher: { label: 'Higher', crf: 16, bpp: 0.15 }, custom: { label: 'Custom', crf: 20, bpp: 0 } } as const;
const CODECS = { h264: 'H.264', hevc: 'HEVC (H.265)', av1: 'AV1' } as const;
const AUDIO_KBPS: Record<string, number> = { mp3: 320, wav: 1536, aac: 256 };
type ExportPrefs = { res: number; bitrate: keyof typeof BITRATE; customMbps: number; codec: keyof typeof CODECS; encoder: 'auto' | 'cpu'; format: 'mp4' | 'mov'; fps: number; video: boolean; audio: boolean; audioFormat: 'mp3' | 'wav' | 'aac'; dir: string; videoOpen: boolean; audioOpen: boolean };
const EXPORT_DEFAULTS: ExportPrefs = { res: 2, bitrate: 'recommended', customMbps: 12, codec: 'h264', encoder: 'auto', format: 'mp4', fps: 30, video: true, audio: false, audioFormat: 'mp3', dir: '', videoOpen: true, audioOpen: true };
const fmtDur = (s: number) => { const m = Math.floor(s / 60), r = Math.round(s - m * 60); return m ? `${m}m ${r}s` : `${r}s`; };
const fmtSize = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${Math.max(1, Math.round(mb))} MB`);

function ExportDialog({ onClose }: { onClose: () => void }) {
  const project = useStore((s) => s.project);
  const [pr, setPr] = useState<ExportPrefs>(() => {
    try { return { ...EXPORT_DEFAULTS, fps: Math.round(project.fps) || 30, ...JSON.parse(localStorage.getItem('rs-export') || '{}') }; }
    catch { return { ...EXPORT_DEFAULTS }; }
  });
  const set = (patch: Partial<ExportPrefs>) => setPr((x) => { const n = { ...x, ...patch }; localStorage.setItem('rs-export', JSON.stringify(n)); return n; });
  const [title, setTitle] = useState(project.name || 'Untitled');
  const [cover, setCover] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number; label: string } | null>(null);
  const [results, setResults] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inPoint = useStore((s) => s.inPoint);
  const outPoint = useStore((s) => s.outPoint);
  const hasRange = inPoint !== null || outPoint !== null;
  const [useRange, setUseRange] = useState(hasRange);

  useEffect(() => {
    if (!pr.dir) void bridge?.exportDefaultDir().then((d) => set({ dir: d }));
    // cover: the picture in the player right now
    const c = document.querySelector('.stage canvas') as HTMLCanvasElement | null;
    if (c && c.width) {
      const t = document.createElement('canvas');
      const k = 480 / Math.max(c.width, c.height);
      t.width = Math.round(c.width * k); t.height = Math.round(c.height * k);
      try { t.getContext('2d')!.drawImage(c, 0, 0, t.width, t.height); setCover(t.toDataURL('image/jpeg', 0.85)); } catch {}
    }
  }, []);

  const k = RES[pr.res].short / Math.min(project.width, project.height);
  const w = Math.round((project.width * k) / 2) * 2, h = Math.round((project.height * k) / 2) * 2;
  const full = projectDuration(project);
  const range = useRange && hasRange ? { start: Math.max(0, inPoint ?? 0), end: Math.min(full, outPoint ?? full) } : undefined;
  const duration = range ? Math.max(0, range.end - range.start) : full;
  const codecFactor = pr.codec === 'hevc' ? 0.65 : pr.codec === 'av1' ? 0.55 : 1;
  const videoKbps = pr.bitrate === 'custom' ? pr.customMbps * 1000 : (w * h * pr.fps * BITRATE[pr.bitrate].bpp * codecFactor) / 1000;
  const sizeMb = ((pr.video ? videoKbps + 256 : 0) + (pr.audio ? AUDIO_KBPS[pr.audioFormat] : 0)) * duration / 8 / 1000;
  const busy = !!progress && !results;
  const canExport = isDesktop && duration > 0 && (pr.video || pr.audio) && !!pr.dir && !!title.trim();

  const start = async () => {
    setError(null); setResults(null);
    const out: string[] = [];
    const t0 = performance.now();
    try {
      if (pr.video) {
        setProgress({ done: 0, total: 1, label: 'Exporting video' });
        const outPath = await bridge!.exportUniquePath(pr.dir, title.trim(), pr.format);
        const r = await exportVideo({ width: w, height: h, fps: pr.fps, crf: BITRATE[pr.bitrate].crf, codec: pr.codec, software: pr.encoder === 'cpu', outPath, range, audioFormat: pr.audioFormat,
          bitrateKbps: pr.bitrate === 'custom' ? Math.round(pr.customMbps * 1000) : undefined },
        (done, total) => setProgress({ done, total, label: 'Exporting video' }));
        if (!r) { setProgress(null); return; }
        out.push(r);
      }
      if (pr.audio) {
        setProgress({ done: 0, total: 1, label: 'Exporting audio' });
        const outPath = await bridge!.exportUniquePath(pr.dir, title.trim(), pr.audioFormat === 'aac' ? 'm4a' : pr.audioFormat);
        out.push(await exportAudioOnly(outPath, pr.audioFormat, range));
      }
      const via = pr.video && lastExportInfo ? ` · ${lastExportInfo.label} (${lastExportInfo.encoder.replace(/^lib/, '')})` : '';
      setProgress({ done: 1, total: 1, label: `Done in ${fmtDur((performance.now() - t0) / 1000)}${via}` });
      setResults(out);
    } catch (e) { setError((e as Error).message); setProgress(null); }
  };

  const Sel = <T extends string | number>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) => (
    <select className="ex-sel" value={String(value)} disabled={busy} onChange={(e) => { const o = options.find(([v]) => String(v) === e.target.value); if (o) onChange(o[0]); }}>
      {options.map(([v, l]) => <option key={String(v)} value={String(v)}>{l}</option>)}
    </select>
  );

  return (
    <div className="modal-bg">
      <div className="modal export-modal">
        <div className="ex-head">Export</div>
        <div className="ex-body">
          <div className="ex-cover">
            {cover ? <img src={cover} alt="" style={{ aspectRatio: `${project.width} / ${project.height}` }} /> : <div className="ex-cover-empty" style={{ aspectRatio: `${project.width} / ${project.height}` }} />}
          </div>
          <div className="ex-form">
            <div className="ex-row"><label>Title</label><input value={title} disabled={busy} onChange={(e) => setTitle(e.target.value)} /></div>
            <div className="ex-row"><label>Export to</label>
              <div className="ex-path"><input value={pr.dir} readOnly title={pr.dir} />
                <button className="icon" disabled={busy} title="Choose folder" onClick={async () => { const d = await bridge?.exportPickDir(pr.dir); if (d) set({ dir: d }); }}><Icon name="folder" size={16} /></button>
              </div>
            </div>
            <div className="ex-scroll">
              <div className="ex-group">
                <div className="ex-ghead">
                  <input type="checkbox" checked={pr.video} disabled={busy} onChange={(e) => set({ video: e.target.checked })} />
                  <b>Video exporting</b>
                  <button className="ghost icon ex-fold" onClick={() => set({ videoOpen: !pr.videoOpen })}><Icon name="chevron" size={14} className={pr.videoOpen ? 'up' : ''} /></button>
                </div>
                {pr.videoOpen && (
                  <div className={pr.video ? '' : 'ex-dim'}>
                    <div className="ex-row"><label>Resolution</label><Sel value={pr.res} options={RES.map((r, i) => [i, r.label] as [number, string])} onChange={(v) => set({ res: v })} /></div>
                    <div className="ex-row"><label>Bit rate</label><Sel value={pr.bitrate} options={Object.entries(BITRATE).map(([k2, v]) => [k2, v.label] as [keyof typeof BITRATE, string])} onChange={(v) => set({ bitrate: v })} /></div>
                    {pr.bitrate === 'custom' && (
                      <div className="ex-row"><label /><div className="ex-path"><input type="number" min={1} max={200} step={1} value={pr.customMbps} disabled={busy} onChange={(e) => set({ customMbps: Math.max(1, Math.min(200, Number(e.target.value) || 1)) })} /><span className="muted">Mbps</span></div></div>
                    )}
                    <div className="ex-row"><label>Codec</label><Sel value={pr.codec} options={Object.entries(CODECS) as [keyof typeof CODECS, string][]} onChange={(v) => set({ codec: v })} /></div>
                    <div className="ex-row" title="Graphics card: many times faster. Processor: slower, slightly smaller files at the same quality."><label>Encoder</label><Sel value={pr.encoder} options={[['auto', 'Graphics card (fast)'], ['cpu', 'Processor (slow)']]} onChange={(v) => set({ encoder: v })} /></div>
                    <div className="ex-row"><label>Format</label><Sel value={pr.format} options={[['mp4', 'mp4'], ['mov', 'mov']]} onChange={(v) => set({ format: v })} /></div>
                    <div className="ex-row"><label>Frame rate</label><Sel value={pr.fps} options={[24, 25, 30, 50, 60].map((f) => [f, `${f}fps`] as [number, string])} onChange={(v) => set({ fps: v })} /></div>
                    <div className="ex-note">Size: {w} × {h} · Color space: SDR - Rec.709</div>
                  </div>
                )}
              </div>
              <div className="ex-group">
                <div className="ex-ghead">
                  <input type="checkbox" checked={pr.audio} disabled={busy} onChange={(e) => set({ audio: e.target.checked })} />
                  <b>Export audio</b>
                  <button className="ghost icon ex-fold" onClick={() => set({ audioOpen: !pr.audioOpen })}><Icon name="chevron" size={14} className={pr.audioOpen ? 'up' : ''} /></button>
                </div>
                {pr.audioOpen && (
                  <div className={pr.audio ? '' : 'ex-dim'}>
                    <div className="ex-row"><label>Format</label><Sel value={pr.audioFormat} options={[['mp3', 'MP3'], ['wav', 'WAV'], ['aac', 'AAC']]} onChange={(v) => set({ audioFormat: v })} /></div>
                    <div className="ex-note">Saved as a separate audio file next to the video.</div>
                  </div>
                )}
              </div>
              {hasRange && (
                <div className="ex-group">
                  <div className="ex-row"><label>Part</label>
                    <Sel value={useRange ? 'range' : 'all'} options={[['range', `In/out (${fmtTime(inPoint ?? 0, project.fps)} – ${fmtTime(outPoint ?? full, project.fps)})`], ['all', 'Whole timeline']]} onChange={(v) => setUseRange(v === 'range')} />
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
        {error && <pre className="err ex-err">{error}</pre>}
        <div className="ex-foot">
          {progress ? (
            <div className="ex-progress">
              <div className="progress"><div style={{ width: `${(100 * progress.done) / Math.max(1, progress.total)}%` }} /><span>{progress.label} {results ? '' : `${Math.round((100 * progress.done) / Math.max(1, progress.total))}%`}</span></div>
            </div>
          ) : (
            <span className="ex-info"><Icon name="media" size={16} /> Duration: {fmtDur(duration)} | Size: {fmtSize(sizeMb)} (estimated)</span>
          )}
          <span className="grow" />
          {results ? (
            <>
              {bridge && <button onClick={() => bridge!.reveal(results[0])}>Show in folder</button>}
              <button className="primary" onClick={onClose}>Done</button>
            </>
          ) : busy ? (
            <button onClick={cancelExport}>Cancel</button>
          ) : (
            <>
              <button className="primary" disabled={!canExport} onClick={start}>Export</button>
              <button onClick={onClose}>Cancel</button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
