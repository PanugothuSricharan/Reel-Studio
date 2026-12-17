import { useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { bridge, fileUrl, isDesktop, materialFromFile, materialFromPath, registerMaterials, type SfxItem, type SfxKind, type SfxOpts } from '../api';
import { useStore } from '../model/store';
import { CAPTION_STYLES, TEXT_PRESETS } from '../model/defaults';
import type { Adjust, Material, TransitionType } from '../model/types';
import { autoCaptions } from '../engine/captions';
import { mediaDrag } from './dragMedia';
import { addMaterialToTimeline, addMaterialsInOrder, addText, applyLook, autoSfx, insertSfx, setTransition, sfxCredits, toggleExtractAudio } from './actions';
import { Icon } from './Icon';
import { StyleTab } from './StyleTab';

type Tab = 'media' | 'audio' | 'text' | 'stickers' | 'effects' | 'transitions' | 'filters' | 'adjustment' | 'style';
const TABS: { id: Tab; icon: string; label: string; subs: string[] }[] = [
  { id: 'media', icon: 'media', label: 'Media', subs: ['Import', 'Videos', 'Images'] },
  { id: 'audio', icon: 'audio', label: 'Audio', subs: ['Your audio', 'Sound effects', 'Extract audio'] },
  { id: 'text', icon: 'text', label: 'Text', subs: ['Add text', 'Text template', 'Auto captions'] },
  { id: 'stickers', icon: 'sticker', label: 'Stickers', subs: ['Emoji'] },
  { id: 'effects', icon: 'effects', label: 'Effects', subs: ['Video effects'] },
  { id: 'transitions', icon: 'transitions', label: 'Transitions', subs: ['Transitions'] },
  { id: 'filters', icon: 'filters', label: 'Filters', subs: ['Filters'] },
  { id: 'adjustment', icon: 'adjust', label: 'Adjustment', subs: ['Customized'] },
  { id: 'style', icon: 'style', label: 'Copy style', subs: ['New style', 'Saved styles'] },
];

export function LeftPanel() {
  const [tab, setTab] = useState<Tab>('media');
  const [sub, setSub] = useState<Record<Tab, number>>({ media: 0, audio: 0, text: 0, stickers: 0, effects: 0, transitions: 0, filters: 0, adjustment: 0, style: 0 });
  const t = TABS.find((x) => x.id === tab)!;
  const si = sub[tab];
  return (
    <section className="panel library">
      <nav className="lib-tabs">
        {TABS.map((x) => (
          <button key={x.id} className={tab === x.id ? 'on' : ''} onClick={() => setTab(x.id)}>
            <Icon name={x.icon} size={20} /><span>{x.label}</span>
          </button>
        ))}
      </nav>
      <div className="lib-body">
        <div className="lib-sub">
          {t.subs.map((name, i) => (
            <button key={name} className={si === i ? 'on' : ''} onClick={() => setSub({ ...sub, [tab]: i })}>{si === i && <span className="caret">▾</span>}{name}</button>
          ))}
        </div>
        <div className="lib-content">
          {tab === 'media' && <MediaTab only={si === 1 ? 'video' : si === 2 ? 'image' : undefined} />}
          {tab === 'audio' && (si === 0 ? <AudioTab /> : si === 1 ? <SfxTab /> : <ExtractTab />)}
          {tab === 'text' && (si === 2 ? <CaptionsTab /> : <TextTab template={si === 1} />)}
          {tab === 'stickers' && <StickersTab />}
          {tab === 'effects' && <EffectsTab />}
          {tab === 'transitions' && <TransitionsTab />}
          {tab === 'filters' && <LooksTab />}
          {tab === 'adjustment' && <AdjustmentTab />}
          {tab === 'style' && <StyleTab saved={si === 1} />}
        </div>
      </div>
    </section>
  );
}

export async function importFiles(files: File[]) {
  const st = useStore.getState();
  const ms = [];
  for (const f of files) {
    try { ms.push(await materialFromFile(f)); } catch (e) { st.notify(String((e as Error).message)); }
  }
  if (ms.length) registerMaterials(ms);
}

function useImport() {
  const input = useRef<HTMLInputElement>(null);
  const click = async () => {
    if (!bridge) { input.current?.click(); return; }
    const paths = await bridge.pickMedia();
    const st = useStore.getState();
    st.setBusy('Importing…');
    const ms = [];
    for (const p of paths) { try { ms.push(await materialFromPath(p)); } catch (e) { st.notify((e as Error).message); } }
    st.setBusy(null);
    if (ms.length) registerMaterials(ms);
  };
  const el = <input ref={input} type="file" multiple hidden accept="video/*,audio/*,image/*" onChange={(e) => { void importFiles([...(e.target.files ?? [])]); e.target.value = ''; }} />;
  return { click, el };
}

const dur = (d: number) => `${String(Math.floor(d / 60)).padStart(2, '0')}:${String(Math.floor(d % 60)).padStart(2, '0')}`;

type SortKey = 'imported' | 'created' | 'name' | 'type' | 'duration';
type MediaView = { sort: SortKey; asc: boolean; list: boolean; kind: 'all' | 'video' | 'audio' | 'image' };
const SORTS: [SortKey, string][] = [['imported', 'Time imported'], ['created', 'Time created'], ['name', 'Name'], ['type', 'File type'], ['duration', 'Duration']];
const loadView = (): MediaView => { try { return { sort: 'imported', asc: true, list: false, kind: 'all', ...JSON.parse(localStorage.getItem('rs-media') ?? '{}') }; } catch { return { sort: 'imported', asc: true, list: false, kind: 'all' }; } };
const ext = (n: string) => (n.split('.').pop() ?? '').toLowerCase();
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const fmtDate = (ms?: number) => (ms ? new Date(ms).toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—');

/** Sort materials the way the media panel shows them (ties fall back to name, then import order). */
function sortMaterials(ms: Material[], v: MediaView): Material[] {
  const order = new Map(ms.map((m, i) => [m.id, i]));
  const key = (m: Material): number | string => {
    switch (v.sort) {
      case 'created': return m.created ?? m.imported ?? order.get(m.id)!;
      case 'name': return m.name;
      case 'type': return `${m.kind} ${ext(m.name)}`;
      case 'duration': return m.kind === 'image' ? 0 : m.duration;
      default: return m.imported ?? order.get(m.id)!;
    }
  };
  const cmp = (x: Material, y: Material) => {
    const a = key(x), b = key(y);
    let c = typeof a === 'string' ? natural.compare(a, b as string) : a - (b as number);
    if (c === 0) c = natural.compare(x.name, y.name) || order.get(x.id)! - order.get(y.id)!;
    return v.asc ? c : -c;
  };
  return [...ms].sort(cmp);
}

function MediaCard({ id, sel, list, onPick }: { id: string; sel: boolean; list: boolean; onPick: (e: React.MouseEvent) => void }) {
  const m = useStore((s) => s.project.materials.find((x) => x.id === id));
  const a = useStore((s) => s.assets[id]);
  const used = useStore((s) => s.project.tracks.some((t) => t.segments.some((g) => g.materialId === id)));
  if (!m) return null;
  return (
    <div className={`media${sel ? ' sel' : ''}${list ? ' lrow' : ''}`} draggable onDragStart={(e) => { e.dataTransfer.setData('text/x-material', m.id); e.dataTransfer.effectAllowed = 'copy'; mediaDrag.id = m.id; }} onDragEnd={() => { mediaDrag.id = null; }}
      onClick={onPick} onDoubleClick={() => addMaterialToTimeline(m.id)} title={`${m.name}\nShot: ${fmtDate(m.created)}\nImported: ${fmtDate(m.imported)}`}>
      <div className="thumb" style={a?.thumb ? { backgroundImage: `url(${a.thumb})` } : undefined}>
        {m.kind === 'audio' && <Icon name="audio" size={list ? 18 : 30} className="big" />}
        {used && <span className="added">Added</span>}
        {a?.proxyState === 'making' && !list && <span className="proxy" title="Making a light preview copy for smooth playback">Optimising…</span>}
        {!list && <span className="dur">{m.kind === 'image' ? 'Image' : dur(m.duration)}</span>}
        <button className="add" title="Add to timeline" onClick={(e) => { e.stopPropagation(); addMaterialToTimeline(m.id); }}><Icon name="plus" size={14} /></button>
      </div>
      <div className="mname" title={m.name}>{m.name}</div>
      {list && <><span className="mmeta">{m.kind === 'image' ? 'Image' : dur(m.duration)}</span><span className="mmeta wide">{fmtDate(m.created)}</span></>}
    </div>
  );
}

/** CapCut-style media browser: search, grid / list, sort, type filter, multi-select, add all in order. */
function MediaBrowser({ fixed, importLabel }: { fixed?: 'video' | 'image' | 'audio'; importLabel: string }) {
  const materials = useStore((s) => s.project.materials);
  const imp = useImport();
  const [view, setViewState] = useState<MediaView>(loadView);
  const setView = (patch: Partial<MediaView>) => { const v = { ...view, ...patch }; setViewState(v); localStorage.setItem('rs-media', JSON.stringify(v)); };
  const [q, setQ] = useState('');
  const [menu, setMenu] = useState<'sort' | 'kind' | 'view' | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const anchor = useRef<string | null>(null);
  const kind = fixed ?? view.kind;
  const shown = useMemo(() => sortMaterials(
    materials.filter((m) => !m.derived && (kind === 'all' ? true : m.kind === kind) && (!q || m.name.toLowerCase().includes(q.toLowerCase()))), view),
  [materials, kind, q, view]);

  // older imports have no shooting time yet: read it once from the files
  useEffect(() => {
    if (view.sort !== 'created' || !bridge) return;
    const missing = materials.filter((m) => m.created === undefined && m.path);
    if (!missing.length) return;
    void Promise.all(missing.map((m) => bridge!.probe(m.path).then((r) => [m.id, r.created] as const).catch(() => [m.id, undefined] as const))).then((rs) => {
      const got = new Map(rs.filter((r) => r[1] !== undefined));
      if (!got.size) return;
      useStore.setState((s) => ({ project: { ...s.project, materials: s.project.materials.map((m) => (got.has(m.id) ? { ...m, created: got.get(m.id) } : m)) } }));
    });
  }, [view.sort, materials]);

  const pick = (e: React.MouseEvent, id: string) => {
    if (e.shiftKey && anchor.current) {
      const ids = shown.map((m) => m.id);
      const [i, j] = [ids.indexOf(anchor.current), ids.indexOf(id)].sort((x, y) => x - y);
      if (i >= 0) { setPicked([...new Set([...(e.ctrlKey ? picked : []), ...ids.slice(i, j + 1)])]); return; }
    }
    if (e.ctrlKey || e.metaKey) setPicked(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id]);
    else setPicked([id]);
    anchor.current = id;
  };
  const live = picked.filter((id) => shown.some((m) => m.id === id));
  const toAdd = live.length ? shown.filter((m) => live.includes(m.id)) : shown; // keeps the sorted order
  const sortName = SORTS.find((x) => x[0] === view.sort)![1];

  return (
    <div className="mbrowser" onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); e.stopPropagation(); setPicked(shown.map((m) => m.id)); } }} tabIndex={-1}>
      {imp.el}
      <div className="mb-search"><Icon name="search" size={14} /><input placeholder="Search material" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      <div className="mb-bar">
        <button className="mb-import" onClick={imp.click} title="Import files"><Icon name="plus" size={14} />Import</button>
        <span className="grow" />
        <div className="mb-dd">
          <button className="ghost mb-btn" onClick={() => setMenu(menu === 'view' ? null : 'view')} title="Grid or list"><Icon name={view.list ? 'list' : 'grid'} size={14} /><Icon name="chevron" size={12} /></button>
          {menu === 'view' && <div className="mb-menu">{([['Grid', false], ['List', true]] as const).map(([l, v]) => <button key={l} className={view.list === v ? 'on' : ''} onClick={() => { setView({ list: v }); setMenu(null); }}>{l}</button>)}</div>}
        </div>
        <div className="mb-dd">
          <button className="ghost mb-btn" onClick={() => setMenu(menu === 'sort' ? null : 'sort')} title={`Sorted by ${sortName}, ${view.asc ? 'earliest first' : 'latest first'}`}>Sort<Icon name="sort" size={14} /></button>
          {menu === 'sort' && (
            <div className="mb-menu">
              {SORTS.map(([k, l]) => <button key={k} className={view.sort === k ? 'on' : ''} onClick={() => setView({ sort: k })}>{l}</button>)}
              <div className="mb-sep" />
              <button className={!view.asc ? 'on' : ''} onClick={() => { setView({ asc: false }); setMenu(null); }}>{view.sort === 'name' || view.sort === 'type' ? 'Z to A' : view.sort === 'duration' ? 'Longest first' : 'Latest to earliest'}</button>
              <button className={view.asc ? 'on' : ''} onClick={() => { setView({ asc: true }); setMenu(null); }}>{view.sort === 'name' || view.sort === 'type' ? 'A to Z' : view.sort === 'duration' ? 'Shortest first' : 'Earliest to latest'}</button>
            </div>
          )}
        </div>
        {!fixed && (
          <div className="mb-dd">
            <button className="ghost mb-btn" onClick={() => setMenu(menu === 'kind' ? null : 'kind')} title="Show only one kind">{({ all: 'All', video: 'Video', audio: 'Audio', image: 'Image' } as const)[view.kind]}<Icon name="chevron" size={12} /></button>
            {menu === 'kind' && <div className="mb-menu">{(['all', 'video', 'audio', 'image'] as const).map((k) => <button key={k} className={view.kind === k ? 'on' : ''} onClick={() => { setView({ kind: k }); setMenu(null); }}>{({ all: 'All', video: 'Video', audio: 'Audio', image: 'Image' } as const)[k]}</button>)}</div>}
          </div>
        )}
      </div>
      {menu && <div className="mb-veil" onPointerDown={() => setMenu(null)} />}
      {shown.length > 0 && (
        <div className="mb-actions">
          <span className="muted">{live.length ? `${live.length} selected` : `${shown.length} item${shown.length === 1 ? '' : 's'}`} · {sortName}</span>
          <button className="primary sm" onClick={() => addMaterialsInOrder(toAdd.map((m) => m.id))} title="Put them on the timeline one after another, in the order shown here">
            {live.length ? `Add ${live.length} in order` : 'Add all in order'}
          </button>
        </div>
      )}
      <div className={view.list ? 'media-list' : 'media-grid'} onClick={(e) => { if (e.target === e.currentTarget) setPicked([]); }}>
        {!view.list && !shown.length && !q && (
          <button className="import-card" onClick={imp.click}><Icon name="plus" size={22} /><b>Import</b><span>{importLabel}</span></button>
        )}
        {shown.map((m) => <MediaCard key={m.id} id={m.id} sel={live.includes(m.id)} list={view.list} onPick={(e) => pick(e, m.id)} />)}
      </div>
      {!shown.length && (q || fixed) && <p className="hint">{q ? 'No material matches your search.' : 'Nothing here yet. Import files, or drop them anywhere in the window.'}</p>}
      {!isDesktop && <p className="hint warn">Browser preview mode: export and auto captions need the desktop app.</p>}
    </div>
  );
}

/** Paste a YouTube / Instagram link: the video lands in the B-roll folder beside the raw footage and in the media list. */
const useLink = create<{ text: string; job: { pct: number; title?: string; at: string } | null; error: string | null }>(() => ({ text: '', job: null, error: null }));
const footage = () => useStore.getState().project.materials.filter((m) => m.kind === 'video' && m.path && !m.derived).map((m) => m.path);
async function downloadLinks() {
  if (!bridge || useLink.getState().job) return;
  const urls = [...new Set(useLink.getState().text.split(/[\s,]+/).filter(Boolean).map((u) => (/^https?:\/\//i.test(u) ? u : `https://${u}`)))];
  if (!urls.length) return;
  const st = useStore.getState(), opened = st.loads;
  const failed: string[] = [];
  let error: string | null = null, added = 0;
  const off = bridge.onLinkProgress((r) => useLink.setState((s) => (s.job ? { job: { ...s.job, pct: r.pct, title: r.title ?? s.job.title } } : s)));
  for (const [i, url] of urls.entries()) {
    useLink.setState({ error: null, job: { pct: 0, at: urls.length > 1 ? `${i + 1} of ${urls.length} · ` : '' } });
    try {
      const files = await bridge.linkDownload({ url, videos: footage() });
      // another project was opened meanwhile: the file is in its folder, but does not belong in this one's list
      if (useStore.getState().loads === opened) registerMaterials(await Promise.all(files.map(materialFromPath)));
      added += files.length;
    } catch (e) {
      error = (e as Error).message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
      failed.push(url);
      if (/cancelled/.test(error)) { failed.push(...urls.slice(i + 1)); break; }
    }
  }
  off();
  useLink.setState({ job: null, error, text: failed.join(' ') });
  if (added) st.notify(`${added} video${added > 1 ? 's' : ''} downloaded to the B Roll folder`);
}

function LinkBox() {
  const { text, job, error } = useLink();
  const key = useStore((s) => s.project.materials.map((m) => m.path).join('|'));
  const file = useStore((s) => s.filePath);
  const [dir, setDir] = useState('');
  useEffect(() => { void bridge?.linkFolder?.(footage()).then(setDir).catch(() => {}); }, [key, file]);
  if (!bridge) return null;
  return (
    <div className="linkbox">
      <div className="lk-row">
        <Icon name="link" size={14} />
        <input placeholder="Paste a YouTube or Instagram link" value={text} disabled={!!job} spellCheck={false}
          onChange={(e) => useLink.setState({ text: e.target.value, error: null })}
          onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') void downloadLinks(); }} />
        {job ? <button className="ghost" onClick={() => void bridge!.linkCancel()}>Cancel</button>
          : <button className="primary sm" disabled={!text.trim()} onClick={() => void downloadLinks()}>Download</button>}
      </div>
      {job && <><div className="lk-bar"><i style={{ width: `${job.pct}%` }} /></div><div className="lk-note">{job.at}{Math.round(job.pct)}% {job.title ?? 'Finding the video…'}</div></>}
      {!job && error && <div className="lk-note bad">{error}</div>}
      {!job && !error && dir && <button className="lk-note lk-dir" title={`Open ${dir}`} onClick={() => void bridge!.linkOpenFolder(footage())}>Saves to {dir.split(/[\\/]/).slice(-2).join(' › ')}</button>}
    </div>
  );
}

function MediaTab({ only }: { only?: 'video' | 'image' }) {
  return <>{only !== 'image' && <LinkBox />}<MediaBrowser fixed={only} importLabel="Videos, photos, audio" /></>;
}

function AudioTab() {
  return <MediaBrowser fixed="audio" importLabel="Music, voice-over" />;
}

function ExtractTab() {
  return (
    <div className="lib-info">
      <p>Select a video clip on the timeline, then extract its sound to its own audio clip.</p>
      <button className="primary" onClick={toggleExtractAudio}>Extract / restore audio</button>
      <p className="hint">Shortcut: <kbd>Ctrl+Shift+S</kbd></p>
    </div>
  );
}

function TextTab({ template }: { template: boolean }) {
  const presets = template ? TEXT_PRESETS.slice(1) : TEXT_PRESETS.slice(0, 1);
  return (
    <>
      <div className="lib-title">{template ? 'Text template' : 'Default'}</div>
      <div className="card-grid">
        {presets.map((p) => (
          <button key={p.name} className="card text-card" onClick={() => addText(p.style, p.name)} title="Add at the playhead"
            style={{ fontFamily: p.style.font ?? 'Segoe UI', color: p.style.color ?? '#fff', fontStyle: p.style.italic ? 'italic' : undefined,
              WebkitTextStroke: p.style.strokeWidth ? `1px ${p.style.strokeColor}` : undefined,
              background: p.style.bgOpacity ? p.style.bgColor : undefined, textShadow: p.style.shadow === false ? 'none' : `0 0 8px ${p.style.shadowColor ?? 'rgba(0,0,0,.6)'}` }}>
            {template ? p.name : 'Default text'}
          </button>
        ))}
      </div>
    </>
  );
}

const EMOJI = ['🔥', '😂', '😍', '🤯', '👀', '💯', '✅', '❌', '⚡', '🚀', '🎯', '💡', '❤️', '👍', '👉', '👇', '⭐', '🎉', '😎', '🤔', '😱', '🙌', '📌', '🛸', '🎮', '💸', '📈', '⏱️'];
function StickersTab() {
  return (
    <>
      <div className="lib-title">Emoji</div>
      <div className="card-grid stickers">
        {EMOJI.map((e) => (
          <button key={e} className="card sticker" title="Add at the playhead"
            onClick={() => addText({ text: e, size: 180, shadow: false, strokeWidth: 0, bold: false, font: 'Segoe UI Emoji' }, 'Sticker')}>{e}</button>
        ))}
      </div>
    </>
  );
}

const EFFECTS: { name: string; adjust: Partial<Adjust> }[] = [
  { name: 'Vignette', adjust: { vignette: 0.55 } },
  { name: 'Film grain', adjust: { grain: 0.45 } },
  { name: 'Soft fade', adjust: { fade: 0.4 } },
  { name: 'Sharpen', adjust: { sharpen: 0.5 } },
  { name: 'Glow up', adjust: { exposure: 0.12, highlights: 0.2, fade: 0.15 } },
  { name: 'Dark mood', adjust: { exposure: -0.15, shadows: -0.25, vignette: 0.4 } },
];
function EffectsTab() {
  const add = (adj: Partial<Adjust>) => {
    const st = useStore.getState();
    const ids = st.selection.filter((id) => { const f = st.project.tracks.flatMap((t) => t.segments).find((g) => g.id === id); return f && (f.kind === 'video' || f.kind === 'image'); });
    if (!ids.length) { st.notify('Select a video clip first'); return; }
    st.update((p) => { for (const t of p.tracks) for (const g of t.segments) if (ids.includes(g.id)) for (const [k, v] of Object.entries(adj)) (g.adjust as any)[k] = v; });
  };
  return (
    <>
      <div className="lib-title">Video effects</div>
      <div className="card-grid">{EFFECTS.map((e) => <button key={e.name} className="card" onClick={() => add(e.adjust)}>{e.name}</button>)}</div>
      <p className="hint">Applies to the selected clip. Fine-tune under Adjustment on the right.</p>
    </>
  );
}

function AdjustmentTab() {
  return (
    <>
      <div className="lib-title">Customized</div>
      <div className="card-grid">
        <button className="card" onClick={() => { const st = useStore.getState(); if (!st.selection.length) st.notify('Select a clip first'); else st.openTab('adjust'); }}>Custom adjustment</button>
      </div>
      <p className="hint">Opens the Adjustment panel for the selected clip.</p>
    </>
  );
}

function CaptionsTab() {
  const [style, setStyle] = useState(1);
  // English by default (shares the rough cut's listening, so captions after a rough cut are quick); last choice kept
  const [lang, setLangS] = useState(() => localStorage.getItem('rs-cap-lang') || 'en');
  const setLang = (v: string) => { setLangS(v); localStorage.setItem('rs-cap-lang', v); };
  const [words, setWords] = useState(3); // brand kit: 2–3 words at a time (3+ to stay readable)
  const busy = useStore((s) => s.busy);
  const run = async () => {
    const st = useStore.getState();
    try {
      st.setBusy('Transcribing…');
      const n = await autoCaptions(CAPTION_STYLES[style].style, lang, words);
      st.notify(`Added ${n} captions`);
    } catch (e) { st.notify((e as Error).message); } finally { st.setBusy(null); }
  };
  return (
    <>
      <div className="lib-title">Auto captions</div>
      <p className="hint">Runs Whisper on this PC (free, offline). Captions land on a new text track, each word timed to the moment it is spoken, bottom edge on the brand kit's caption line.</p>
      <div className="row"><label>Language</label>
        <select value={lang} onChange={(e) => setLang(e.target.value)}>
          {[['auto', 'Auto detect'], ['en', 'English'], ['hi', 'Hindi'], ['te', 'Telugu'], ['ta', 'Tamil'], ['kn', 'Kannada'], ['ml', 'Malayalam'], ['mr', 'Marathi'], ['bn', 'Bengali']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
      </div>
      <div className="row"><label>Words per caption</label><input type="number" min={3} max={10} value={words} onChange={(e) => setWords(Math.max(3, parseInt(e.target.value) || 3))} /></div>
      <div className="card-grid">
        {CAPTION_STYLES.map((c, i) => (
          <button key={c.name} className={`card${i === style ? ' on' : ''}`} onClick={() => setStyle(i)}>{c.name}</button>
        ))}
      </div>
      <button className="primary wide" disabled={!!busy || !isDesktop} onClick={run}>{busy ? busy : 'Generate captions'}</button>
    </>
  );
}

const TRANSITIONS: { type: TransitionType; label: string }[] = [
  { type: 'dissolve', label: 'Dissolve' }, { type: 'fadeBlack', label: 'Fade black' }, { type: 'fadeWhite', label: 'Flash white' },
  { type: 'slideLeft', label: 'Slide left' }, { type: 'slideRight', label: 'Slide right' }, { type: 'slideUp', label: 'Slide up' },
  { type: 'slideDown', label: 'Slide down' }, { type: 'wipeLeft', label: 'Wipe left' }, { type: 'wipeRight', label: 'Wipe right' },
  { type: 'zoomIn', label: 'Zoom in' }, { type: 'zoomOut', label: 'Zoom out' }, { type: 'circle', label: 'Circle' }, { type: 'blur', label: 'Blur' },
  { type: 'none', label: 'Remove' },
];

function TransitionsTab() {
  const [dur, setDur] = useState(0.5);
  return (
    <>
      <div className="lib-title">Transitions</div>
      <p className="hint">Select the clip <b>after</b> a cut, then pick a transition. It plays over the start of that clip.</p>
      <div className="row"><label>Duration</label><input type="range" min={0.1} max={2} step={0.05} value={dur} onChange={(e) => setDur(parseFloat(e.target.value))} /><span className="muted">{dur.toFixed(2)}s</span></div>
      <div className="card-grid">
        {TRANSITIONS.map((t) => <button key={t.type} className="card" onClick={() => setTransition(t.type, dur)}>{t.label}</button>)}
      </div>
    </>
  );
}

const LOOKS: { name: string; adjust: Partial<Adjust> }[] = [
  { name: 'Original', adjust: {} },
  { name: 'Punchy', adjust: { contrast: 0.25, saturation: 0.2, vibrance: 0.2, sharpen: 0.2 } },
  { name: 'Warm', adjust: { temperature: 0.35, saturation: 0.1, highlights: -0.1 } },
  { name: 'Cool', adjust: { temperature: -0.35, tint: -0.05, contrast: 0.1 } },
  { name: 'Moody', adjust: { contrast: 0.2, saturation: -0.25, shadows: -0.2, vignette: 0.4, temperature: -0.1 } },
  { name: 'Vintage', adjust: { fade: 0.45, temperature: 0.25, saturation: -0.2, grain: 0.35, vignette: 0.3 } },
  { name: 'Black & white', adjust: { saturation: -1, contrast: 0.25 } },
  { name: 'Bright & airy', adjust: { exposure: 0.15, shadows: 0.25, contrast: -0.1, saturation: -0.05, temperature: 0.05 } },
  { name: 'Cinematic', adjust: { contrast: 0.2, temperature: 0.1, tint: 0.04, highlights: -0.2, shadows: 0.1, fade: 0.1, vignette: 0.25 } },
  { name: 'Faded film', adjust: { fade: 0.6, contrast: -0.1, grain: 0.25 } },
];

function LooksTab() {
  return (
    <>
      <div className="lib-title">Filters</div>
      <p className="hint">Quick colour looks for the selected clip. Fine-tune them under Adjust on the right.</p>
      <div className="card-grid">
        {LOOKS.map((l) => <button key={l.name} className="card" onClick={() => applyLook(l.adjust)}>{l.name}</button>)}
      </div>
    </>
  );
}

/** Sound effects from Openverse: Auto SFX for the whole edit, or search, preview and add one at the playhead. */
const SFX_KINDS: [SfxKind, string, string][] = [['whoosh', 'Whoosh', 'whoosh'], ['swish', 'Swish', 'transition swoosh'], ['pop', 'Pop', 'pop'], ['click', 'Click', 'ui click'], ['impact', 'Impact', 'impact hit'], ['riser', 'Riser', 'riser']];
let sfxAudio: HTMLAudioElement | null = null;
function SfxTab() {
  const [o, setO] = useState<SfxOpts>(() => { try { return { transitions: true, titles: true, anims: true, cuts: false, level: 'normal', ...JSON.parse(localStorage.getItem('rs-sfx') ?? '{}') }; } catch { return { transitions: true, titles: true, anims: true, cuts: false, level: 'normal' }; } });
  const set = (patch: Partial<SfxOpts>) => { const n = { ...o, ...patch }; setO(n); localStorage.setItem('rs-sfx', JSON.stringify(n)); };
  const project = useStore((s) => s.project);
  const [moments, setMoments] = useState<number | null>(null);
  useEffect(() => { const t = setTimeout(() => void bridge?.sfxCues(JSON.stringify(project), o).then((c) => setMoments(c.length)).catch(() => setMoments(null)), 300); return () => clearTimeout(t); }, [project, o]);
  const [kind, setKind] = useState<SfxKind>('whoosh');
  const [q, setQ] = useState('whoosh');
  const [list, setList] = useState<SfxItem[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const notify = useStore((s) => s.notify);
  const find = async (words: string, k: SfxKind) => { setBusy('search'); try { setList(await bridge!.sfxSearch(words, k)); } catch (e) { notify((e as Error).message); setList([]); } setBusy(null); };
  useEffect(() => { void find('whoosh', 'whoosh'); return () => { sfxAudio?.pause(); }; }, []);
  const play = async (it: SfxItem) => {
    sfxAudio?.pause(); setBusy(it.id);
    try { const f = await bridge!.sfxFetch(it); sfxAudio = new Audio(fileUrl(f)); sfxAudio.volume = 0.8; void sfxAudio.play(); } catch (e) { notify((e as Error).message); }
    setBusy(null);
  };
  const add = async (it: SfxItem) => { setBusy(it.id); try { await insertSfx(it, await bridge!.sfxFetch(it)); } catch (e) { notify((e as Error).message); } setBusy(null); };
  const credits = sfxCredits();
  return (
    <div className="sfx">
      <div className="sfx-auto">
        <b>Auto sound effects</b>
        <div className="sfx-opts">
          {([['transitions', 'Transitions'], ['titles', 'Titles'], ['anims', 'Clip animations'], ['cuts', 'Plain cuts']] as [keyof SfxOpts, string][]).map(([k, l]) => (
            <label key={k}><input type="checkbox" checked={!!o[k]} onChange={(e) => set({ [k]: e.target.checked })} />{l}</label>
          ))}
        </div>
        <div className="sfx-row">
          <select value={o.level} onChange={(e) => set({ level: e.target.value as SfxOpts['level'] })} title="How loud the effects are">
            <option value="soft">Soft</option><option value="normal">Normal</option><option value="strong">Strong</option>
          </select>
          <button className="primary" disabled={!moments} onClick={() => void autoSfx(o)}>{moments ? `Add to ${moments} moment${moments === 1 ? '' : 's'}` : project.tracks.some((t) => /^sfx/i.test(t.name) && t.segments.length) ? 'Every moment has a sound' : 'No moments found'}</button>
        </div>
        <p className="hint">Finds transitions, titles and clips flying in{o.cuts ? ', plus cuts (at most one every 2.5 s)' : ''}, then picks a fitting sound for each: length, timing (a whoosh peaks right on the cut) and loudness match the moment. They go on an "SFX" track. Ctrl+Z undoes all of them.</p>
      </div>
      <div className="sfx-search">
        <div className="mb-search"><Icon name="search" size={14} /><input value={q} placeholder="Search sound effects" onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void find(q, kind); }} /></div>
        <div className="sfx-chips">{SFX_KINDS.map(([k, l, w]) => <button key={k} className={kind === k ? 'on' : ''} onClick={() => { setKind(k); setQ(w); void find(w, k); }}>{l}</button>)}</div>
      </div>
      {busy === 'search' ? <p className="hint">Searching Openverse…</p> : list && !list.length ? <p className="hint">No sounds found.</p> : (
        <div className="sfx-list">
          {(list ?? []).map((it) => (
            <div key={it.id} className="sfx-item" title={it.credit}>
              <button className="ghost icon" title="Preview" disabled={busy === it.id} onClick={() => void play(it)}><Icon name="play" size={13} /></button>
              <span className="nm">{it.title}</span>
              <span className="meta">{it.dur.toFixed(1)}s</span>
              <span className={`lic${it.cc0 ? ' free' : ''}`} title={it.cc0 ? 'No credit needed' : 'Needs a credit in your post'}>{it.cc0 ? 'CC0' : 'CC BY'}</span>
              <button className="ghost icon" title="Add at the playhead (SFX track)" disabled={busy === it.id} onClick={() => void add(it)}><Icon name="plus" size={14} /></button>
            </div>
          ))}
        </div>
      )}
      <p className="hint">From Openverse (openly licensed, mostly Freesound). Only sounds you may use in monetised videos are shown; CC0 needs no credit.
        {credits.length > 0 && <> <button className="ghost" onClick={() => { void navigator.clipboard.writeText(credits.join('\n')); notify('Credits copied: paste them in your post description'); }}>Copy {credits.length} credit{credits.length === 1 ? '' : 's'}</button></>}</p>
    </div>
  );
}
