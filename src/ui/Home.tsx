// Projects home screen (shown when the app starts): create a project, or open / rename / copy / delete one.
import { useEffect, useMemo, useState } from 'react';
import { bridge, type ProjectInfo } from '../api';
import { useStore } from '../model/store';
import { createProject, openProject, openProjectPath } from './actions';
import { Icon } from './Icon';

type Sort = 'modified' | 'name' | 'created' | 'duration';
const SORTS: [Sort, string][] = [['modified', 'Last modified'], ['created', 'Date created'], ['name', 'Name'], ['duration', 'Duration']];
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const fmtDur = (s: number) => { const m = Math.floor(s / 60), r = Math.floor(s % 60); return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`; };
const fmtSize = (b: number) => (b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const fmtWhen = (ms: number) => {
  const d = new Date(ms), now = new Date();
  const days = Math.floor((now.setHours(0, 0, 0, 0) - new Date(ms).setHours(0, 0, 0, 0)) / 86400000);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (days === 0) return `Today ${time}`;
  if (days === 1) return `Yesterday ${time}`;
  return d.toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' });
};

export function Home() {
  const [list, setList] = useState<ProjectInfo[] | null>(null);
  const [q, setQ] = useState('');
  const [view, setView] = useState<{ sort: Sort; asc: boolean; list: boolean }>(() => {
    try { return { sort: 'modified', asc: false, list: false, ...JSON.parse(localStorage.getItem('rs-home') ?? '{}') }; } catch { return { sort: 'modified', asc: false, list: false }; }
  });
  const [sortOpen, setSortOpen] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; p: ProjectInfo } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const notify = useStore((s) => s.notify);
  const setV = (patch: Partial<typeof view>) => { const v = { ...view, ...patch }; setView(v); localStorage.setItem('rs-home', JSON.stringify(v)); };
  const reload = () => { void bridge?.projectsList().then(setList).catch((e) => { notify((e as Error).message); setList([]); }); };
  useEffect(() => { reload(); window.addEventListener('focus', reload); return () => window.removeEventListener('focus', reload); }, []);

  const shown = useMemo(() => {
    const l = (list ?? []).filter((p) => !q || p.name.toLowerCase().includes(q.toLowerCase()));
    const key = (p: ProjectInfo) => (view.sort === 'name' ? p.name : view.sort === 'created' ? p.created : view.sort === 'duration' ? p.duration : Math.max(p.modified, p.opened));
    return l.sort((a, b) => { const x = key(a), y = key(b); const c = typeof x === 'string' ? natural.compare(x, y as string) : x - (y as number); return view.asc ? c : -c; });
  }, [list, q, view]);

  const open = async (p: ProjectInfo) => { if (busy) return; setBusy(true); await openProjectPath(p.path); setBusy(false); };
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { notify((e as Error).message); } reload(); };
  const rename = (p: ProjectInfo, name: string) => { setRenaming(null); const n = name.trim(); if (n && n !== p.name) void act(() => bridge!.projectsRename(p.path, n)); };

  return (
    <div className="home" onPointerDown={() => { setMenu(null); setSortOpen(false); }}>
      <aside className="home-side">
        <div className="home-brand"><span className="logo"><Icon name="play" size={12} /></span>Reel Studio</div>
        <button className="on"><Icon name="media" size={16} />Home</button>
      </aside>
      <section className="home-main">
        <div className="home-hero">
          <button className="home-create" onClick={() => void createProject()}>
            <span className="plus"><Icon name="plus" size={26} /></span>
            <b>Create project</b>
            <span>Starts a new 9:16 project and saves it automatically</span>
          </button>
          <button className="home-open" onClick={() => void openProject().then(() => { if (useStore.getState().filePath) useStore.getState().set({ home: false }); })}>
            <Icon name="folder" size={18} />Open a project file…
          </button>
        </div>
        <div className="home-bar">
          <h2>Projects{list ? ` (${list.length})` : ''}</h2>
          <span className="grow" />
          <div className="home-search"><Icon name="search" size={14} /><input placeholder="Search projects" value={q} onChange={(e) => setQ(e.target.value)} /></div>
          <div className="mb-dd" onPointerDown={(e) => e.stopPropagation()}>
            <button className="ghost mb-btn" onClick={() => setSortOpen(!sortOpen)}>{SORTS.find((s) => s[0] === view.sort)![1]}<Icon name="sort" size={14} /></button>
            {sortOpen && (
              <div className="mb-menu">
                {SORTS.map(([k, l]) => <button key={k} className={view.sort === k ? 'on' : ''} onClick={() => setV({ sort: k })}>{l}</button>)}
                <div className="mb-sep" />
                <button className={!view.asc ? 'on' : ''} onClick={() => { setV({ asc: false }); setSortOpen(false); }}>{view.sort === 'name' ? 'Z to A' : 'Newest / longest first'}</button>
                <button className={view.asc ? 'on' : ''} onClick={() => { setV({ asc: true }); setSortOpen(false); }}>{view.sort === 'name' ? 'A to Z' : 'Oldest / shortest first'}</button>
              </div>
            )}
          </div>
          <button className={`ghost icon${!view.list ? ' on' : ''}`} title="Grid" onClick={() => setV({ list: false })}><Icon name="grid" size={15} /></button>
          <button className={`ghost icon${view.list ? ' on' : ''}`} title="List" onClick={() => setV({ list: true })}><Icon name="list" size={15} /></button>
        </div>
        {list === null ? <p className="hint">Loading projects…</p> : !shown.length ? (
          <p className="hint">{q ? 'No project matches your search.' : 'No projects yet. Click "Create project" to start one.'}</p>
        ) : (
          <div className={view.list ? 'home-list' : 'home-grid'}>
            {shown.map((p) => (
              <div key={p.path} className="pcard" title={p.path} onDoubleClick={() => void open(p)}
                onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, p }); }}>
                <div className="pcover" onClick={() => void open(p)} style={p.cover ? { backgroundImage: `url(${p.cover})` } : undefined}>
                  {!p.cover && <Icon name="media" size={28} />}
                  <span className="pdur">{fmtDur(p.duration)}</span>
                </div>
                <div className="pinfo">
                  {renaming === p.path ? (
                    <input className="prename" autoFocus defaultValue={p.name} onFocus={(e) => e.target.select()} onClick={(e) => e.stopPropagation()}
                      onBlur={(e) => rename(p, e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') setRenaming(null); }} />
                  ) : <div className="pname" onDoubleClick={(e) => { e.stopPropagation(); setRenaming(p.path); }} title="Double-click to rename">{p.name}</div>}
                  <div className="pmeta">{fmtSize(p.size)} · {p.clips} clip{p.clips === 1 ? '' : 's'} · {fmtWhen(Math.max(p.modified, p.opened))}</div>
                </div>
                <button className="pmore ghost icon" title="More" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom + 4, p }); }}>⋯</button>
              </div>
            ))}
          </div>
        )}
      </section>
      {menu && (
        <div className="ctx-menu" style={{ left: Math.min(menu.x, window.innerWidth - 230), top: Math.min(menu.y, window.innerHeight - 220) }} onPointerDown={(e) => e.stopPropagation()}>
          {([
            ['Open', () => void open(menu.p)],
            ['Rename', () => setRenaming(menu.p.path)],
            ['Duplicate', () => void act(() => bridge!.projectsDuplicate(menu.p.path))],
            ['Show in folder', () => void bridge!.projectsReveal(menu.p.path)],
            ['Version history…', () => useStore.getState().set({ historyFor: { file: menu.p.path } })],
            ['Remove from this list', () => void act(() => bridge!.projectsHide(menu.p.path))],
            ['Delete (to Recycle Bin)…', () => { if (confirm(`Move "${menu.p.name}" to the Recycle Bin?\nThis also deletes the files Reel Studio made for it (preview copies, stabilized clips). Your own video files are not touched.`)) void act(() => bridge!.projectsTrash(menu.p.path)); }],
          ] as [string, () => void][]).map(([l, fn]) => (
            <button key={l} className="ctx-item" onClick={() => { setMenu(null); fn(); }}><span>{l}</span></button>
          ))}
        </div>
      )}
    </div>
  );
}
