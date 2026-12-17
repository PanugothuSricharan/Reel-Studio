import { forwardRef, useEffect, useRef, useState } from 'react';
import { useStore } from '../model/store';
import { bridge, ensureProxy, wantsSharp } from '../api';
import { player } from '../engine/player';
import { pool } from '../engine/mediaPool';
import { Icon } from './Icon';

type Bool = 'guides' | 'igOverlay' | 'loopPlay' | 'playStats';
const SAVED: Partial<Record<Bool, string>> = { igOverlay: 'rs-ig-overlay', loopPlay: 'rs-loop', playStats: 'rs-play-stats' };
const toggle = (k: Bool) => {
  const st = useStore.getState(), v = !st[k];
  st.set({ [k]: v });
  const key = SAVED[k];
  if (key) localStorage.setItem(key, v ? '1' : '0');
};

export function setPreviewQuality(q: 'smooth' | 'best') {
  const st = useStore.getState();
  if (st.previewQuality === q) return;
  st.set({ previewQuality: q });
  localStorage.setItem('rs-preview-quality', q);
  if (q === 'smooth') for (const m of st.project.materials) void ensureProxy(m); // 1080p clips get light copies too
  pool.prune(new Set()); // every clip reloads from the right file
  player.invalidate();
  st.notify(q === 'best' ? st.project.materials.some((m) => wantsSharp(m) && !st.assets[m.id]?.sharp) ? 'Best quality: preparing sharp copies of your 4K clips (yellow on the timeline). You can keep editing' : 'Best quality: the preview plays at full sharpness' : 'Smooth playback: the preview plays light copies (export still uses the originals)');
}

export async function saveFrame() {
  const st = useStore.getState();
  if (!bridge) return;
  st.set({ busy: 'Saving frame…' });
  try {
    const url = await player.snapshot();
    useStore.getState().set({ busy: null });
    const sec = st.time.toFixed(2).replace('.', '_');
    const f = await bridge.saveFrame(`${st.project.name || 'frame'} ${sec}s`, url);
    if (f) useStore.getState().notify(`Frame saved: ${f.split(/[\\/]/).pop()}`);
  } catch (e) { useStore.getState().set({ busy: null }); useStore.getState().notify((e as Error).message); }
}

interface IgText { user: string; caption: string }
const igText = (): IgText => { try { return { user: 'techyboycharan', caption: '', ...JSON.parse(localStorage.getItem('rs-ig') || '{}') }; } catch { return { user: 'techyboycharan', caption: '' }; } };

/** The three-lines menu on the Player: preview quality, overlays and handy tools. */
export function PreviewMenu() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const s = {
    q: useStore((x) => x.previewQuality), ig: useStore((x) => x.igOverlay), guides: useStore((x) => x.guides),
    loop: useStore((x) => x.loopPlay), stats: useStore((x) => x.playStats),
  };
  const sharp = useStore((x) => Object.values(x.assets).filter((a) => a?.sharpState === 'making').length);
  const making = useStore((x) => Object.values(x.assets).filter((a) => a?.proxyState === 'making').length);
  const [ig, setIg] = useState(igText);
  const setIgText = (p: Partial<IgText>) => { const n = { ...ig, ...p }; setIg(n); localStorage.setItem('rs-ig', JSON.stringify(n)); window.dispatchEvent(new Event('rs-ig')); };
  useEffect(() => {
    if (!open) return;
    const h = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('pointerdown', h);
    return () => window.removeEventListener('pointerdown', h);
  }, [open]);
  const check = (on: boolean) => <span className={`pm-check${on ? ' on' : ''}`}>{on ? '✓' : ''}</span>;
  return (
    <span className="pm-wrap" ref={ref}>
      <button className={`ghost icon${open ? ' on' : ''}`} onClick={() => setOpen(!open)} title="Preview options"><Icon name="menu" size={16} /></button>
      {open && (() => {
        const r = ref.current!.getBoundingClientRect(), top = r.bottom + 4;
        return (
        <div className="menu pm-menu" style={{ top, right: Math.max(8, window.innerWidth - r.right), maxHeight: window.innerHeight - top - 10 }}>
          <div className="pm-head">Preview quality</div>
          <button onClick={() => setPreviewQuality('smooth')}>
            <span className="pm-row">{check(s.q === 'smooth')}<span><b>Smooth playback</b><small>Plays light copies of your clips. Best for editing.{making ? ` Making ${making}…` : ''}</small></span></span>
          </button>
          <button onClick={() => setPreviewQuality('best')}>
            <span className="pm-row">{check(s.q === 'best')}<span><b>Best quality</b><small>Plays at full sharpness. 4K clips on the timeline are prepared first.{sharp ? ` Preparing ${sharp}…` : ''}</small></span></span>
          </button>
          <div className="pm-sep" />
          <button onClick={() => toggle('igOverlay')}><span className="pm-row">{check(s.ig)}<span><b>Instagram Reels overlay</b><small>Like, comment and share buttons, profile and caption, to check nothing is covered. Never exported.</small></span></span></button>
          {s.ig && (
            <div className="pm-ig" onPointerDown={(e) => e.stopPropagation()}>
              <label>Username <input value={ig.user} onChange={(e) => setIgText({ user: e.target.value.replace(/\s/g, '') })} onKeyDown={(e) => e.stopPropagation()} /></label>
              <label>Caption <input value={ig.caption} placeholder="(project name)" onChange={(e) => setIgText({ caption: e.target.value })} onKeyDown={(e) => e.stopPropagation()} /></label>
            </div>
          )}
          <button onClick={() => toggle('guides')}><span className="pm-row">{check(s.guides)}<span><b>Guides and safe zone</b></span></span><kbd>S</kbd></button>
          <div className="pm-sep" />
          <button onClick={() => toggle('loopPlay')}><span className="pm-row">{check(s.loop)}<span><b>Loop playback</b><small>Starts again at the end, or loops the In–Out range if you set one (I / O).</small></span></span></button>
          <button onClick={() => toggle('playStats')}><span className="pm-row">{check(s.stats)}<span><b>Show playback stats</b><small>Frame rate and dropped frames, to see how smooth it really is.</small></span></span></button>
          <button onClick={() => { setOpen(false); void saveFrame(); }}><span className="pm-row">{check(false)}<span><b>Save frame as image…</b><small>The frame at the playhead, full size, from the original files. Good for covers.</small></span></span><kbd>Ctrl+Shift+E</kbd></button>
        </div>
        );
      })()}
    </span>
  );
}

/** Instagram Reels screen drawn over the preview (our own simple icons; nothing here is ever exported). */
export const IgOverlay = forwardRef<HTMLDivElement>(function IgOverlay(_p, ref) {
  const name = useStore((s) => s.project.name);
  const [t, setT] = useState(igText);
  useEffect(() => { const h = () => setT(igText()); window.addEventListener('rs-ig', h); return () => window.removeEventListener('rs-ig', h); }, []);
  const user = t.user || 'username';
  const caption = t.caption || name || 'Your caption goes here';
  const st = { fill: 'none', stroke: '#fff', strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  return (
    <div className="ig" ref={ref}>
      <div className="ig-top"><b>Reels</b><span className="grow" />
        <svg viewBox="0 0 24 24" {...st}><rect x="3" y="6" width="18" height="14" rx="3" /><circle cx="12" cy="13" r="3.6" /><path d="M8.5 6l1.6-2.2h3.8L15.5 6" /></svg>
      </div>
      <div className="ig-side">
        <div><svg viewBox="0 0 24 24" {...st}><path d="M12 20.5s-7.5-4.6-9.2-9.3C1.6 7.8 3.8 4.5 7.2 4.5c2 0 3.6 1.1 4.8 2.8 1.2-1.7 2.8-2.8 4.8-2.8 3.4 0 5.6 3.3 4.4 6.7-1.7 4.7-9.2 9.3-9.2 9.3z" /></svg><span>24.8K</span></div>
        <div><svg viewBox="0 0 24 24" {...st}><path d="M20.6 16.6A9 9 0 1 0 17 20.3L21.5 21.5z" /></svg><span>412</span></div>
        <div><svg viewBox="0 0 24 24" {...st}><path d="M21.5 3 10 13.6M21.5 3l-6.6 18-4.9-7.4L2.5 9z" /></svg><span>1,906</span></div>
        <div><svg viewBox="0 0 24 24" {...st}><circle cx="12" cy="5.5" r="1" fill="#fff" /><circle cx="12" cy="12" r="1" fill="#fff" /><circle cx="12" cy="18.5" r="1" fill="#fff" /></svg></div>
        <div className="ig-disc">{user[0]?.toUpperCase()}</div>
      </div>
      <div className="ig-bottom">
        <div className="ig-user"><span className="ig-avatar">{user[0]?.toUpperCase()}</span><b>{user}</b><span className="ig-follow">Follow</span></div>
        <div className="ig-caption">{caption.length > 46 ? <>{caption.slice(0, 44).trim()}… <span className="muted">more</span></> : caption}</div>
        <div className="ig-audio">♫ {user} · Original audio</div>
      </div>
      <div className="ig-nav">
        <svg viewBox="0 0 24 24" {...st}><path d="M3.5 10.5 12 3.5l8.5 7V20a.5.5 0 0 1-.5.5h-5v-6H9v6H4a.5.5 0 0 1-.5-.5z" /></svg>
        <svg viewBox="0 0 24 24" {...st}><circle cx="11" cy="11" r="7" /><path d="m20.5 20.5-4.5-4.5" /></svg>
        <svg viewBox="0 0 24 24" {...st}><rect x="3.5" y="3.5" width="17" height="17" rx="4.5" /><path d="M12 8v8M8 12h8" /></svg>
        <svg viewBox="0 0 24 24" {...st}><rect x="3.5" y="3.5" width="17" height="17" rx="4.5" /><path d="M3.5 8.5h17M9 3.5l2.5 5M14.5 3.5l2.5 5" /><path d="M10.5 12v5l4-2.5z" fill="#fff" /></svg>
        <span className="ig-me">{user[0]?.toUpperCase()}</span>
      </div>
    </div>
  );
});

/** Frame rate and dropped frames over the preview. */
export function PlayStats() {
  const [s, setS] = useState(player.stats);
  const q = useStore((x) => x.previewQuality);
  const playing = useStore((x) => x.playing);
  useEffect(() => { const id = setInterval(() => setS({ ...player.stats }), 500); return () => clearInterval(id); }, []);
  const bad = playing && (s.renders < 24 || s.dropped > 2 || s.late > 0);
  return (
    <div className={`play-stats${bad ? ' bad' : ''}`}>
      {playing ? `${s.renders} fps · ${s.late} stalls · ${s.dropped} dropped${s.waiting ? ' · loading' : ''}` : 'Paused'} · {q === 'best' ? 'Best quality' : 'Smooth'}
    </div>
  );
}
