import { useEffect, useState } from 'react';
import { bridge, type ProjectVersion } from '../api';
import { useStore } from '../model/store';
import { loadProjectJson, openProjectPath, saveProject } from './actions';

const REASONS: Record<string, string> = {
  auto: 'Auto', opened: 'When opened', 'before-big-change': 'Before many clips were removed', 'before-restore': 'Before a restore',
  'before-rename': 'Before rename', deleted: 'When deleted', discarded: 'Unsaved changes (closed without saving)',
};
const when = (t: number) => {
  const d = new Date(t), today = new Date();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return d.toDateString() === today.toDateString() ? `Today ${time}` : `${d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })} ${time}`;
};
const len = (s: number) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

/** Version history of one project: every kept version, newest first, each can be put back. */
export function VersionHistory() {
  const h = useStore((s) => s.historyFor);
  const [list, setList] = useState<ProjectVersion[] | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setList(null); if (h && bridge) void bridge.historyList(h.file).then(setList).catch(() => setList([])); }, [h]);
  if (!h) return null;
  const st = useStore.getState();
  const close = () => st.set({ historyFor: null });
  const restore = async (v: ProjectVersion) => {
    if (!bridge || busy) return;
    if (!confirm(`Put back the version from ${when(v.time)} (${v.clips} clips, ${len(v.duration)})?\nThe project as it is now is kept in the history, so this can be undone.`)) return;
    setBusy(true);
    try {
      const open = st.filePath && st.filePath.toLowerCase() === h.file.toLowerCase() && !st.home;
      if (open && st.dirty) await saveProject(false); // the current edits go into the history first
      await bridge.historyRestore(h.file, v.id);
      if (open) await openProjectPath(h.file);
      useStore.getState().notify(`Restored the version from ${when(v.time)}`);
      close();
    } catch (e) { useStore.getState().notify((e as Error).message); }
    setBusy(false);
  };
  return (
    <div className="modal-bg" onPointerDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="modal history-modal">
        <h3>Version history</h3>
        {h.damaged && <p className="history-warn">This project file is damaged and can't be opened. Pick a version below to put it back.</p>}
        <p className="muted small">Reel Studio keeps a version every few minutes while you edit, and before anything risky. Restoring never loses the current project: it is kept here too.</p>
        <div className="history-list">
          {list === null && <div className="muted">Loading…</div>}
          {list && !list.length && <div className="muted">No versions kept yet for this project. They start from the next save.</div>}
          {list?.map((v) => (
            <div key={v.id} className="history-row">
              <div className="history-when">{when(v.time)}</div>
              <div className="history-what"><span>{REASONS[v.reason] ?? v.reason}</span><span className="muted">{v.clips} clips · {len(v.duration)}</span></div>
              <button disabled={busy} onClick={() => void restore(v)}>Restore</button>
            </div>
          ))}
        </div>
        <div className="modal-btns"><button onClick={close}>Close</button></div>
      </div>
    </div>
  );
}

type Rec = Awaited<ReturnType<NonNullable<typeof bridge>['recoveryList']>>[number];

let recoveryAsked = false; // once per start
/** At start: unsaved edits left behind by a crash, offered back. */
export function RecoveryPrompt() {
  const [items, setItems] = useState<Rec[]>([]);
  useEffect(() => { if (recoveryAsked) return; recoveryAsked = true; void bridge?.recoveryList().then(setItems).catch(() => {}); }, []);
  if (!items.length) return null;
  const r = items[0];
  const next = () => setItems(items.slice(1));
  const restore = () => {
    const st = useStore.getState();
    try {
      loadProjectJson(r.json, r.filePath);
      useStore.getState().set({ home: false, dirty: true }); // saved by auto-save (or Ctrl+S) like any edit
      useStore.getState().notify('Unsaved changes restored');
    } catch (e) { st.notify((e as Error).message); }
    setItems([]);
  };
  const discard = () => { void bridge?.recoveryDiscard(r.filePath, r.json); next(); };
  const file = r.filePath ? r.filePath.split(/[\\/]/).pop() : 'a new project that was never saved';
  return (
    <div className="modal-bg">
      <div className="modal">
        <h3>Recover unsaved changes?</h3>
        <p>Reel Studio closed before saving your latest changes to <b>{r.name || file}</b> ({when(r.time)}, {r.clips} clips · {len(r.duration)}).</p>
        <p className="muted small">{file}</p>
        <div className="modal-btns">
          <button onClick={discard}>Don't restore</button>
          <button className="primary" onClick={restore}>Restore changes</button>
        </div>
      </div>
    </div>
  );
}

/** While there are unsaved edits, write them to the recovery journal every few seconds. */
export function useRecoveryJournal() {
  useEffect(() => {
    let last = '';
    const id = setInterval(() => {
      const st = useStore.getState();
      if (!bridge || !st.dirty || st.home || st.tx) { if (!st.dirty) last = ''; return; }
      const json = JSON.stringify(st.project, null, 1);
      if (json === last) return;
      last = json;
      void bridge.recoveryWrite(st.filePath, json).catch(() => {});
    }, 4000);
    return () => clearInterval(id);
  }, []);
}
