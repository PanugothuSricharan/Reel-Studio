import { useEffect, useRef, useState } from 'react';
import { idleLoop } from '../engine/idleLoop';
import { useStore } from '../model/store';
import { findSeg, projectDuration } from '../model/ops';
import { keyValue } from '../engine/animate';
import { player } from '../engine/player';
import { fmtLong, edit } from './controls';
import { setTransformProp } from './actions';
import { Icon } from './Icon';
import { MaskOverlay } from './MaskPanel';
import { IgOverlay, PlayStats, PreviewMenu } from './PreviewExtras';

export function Preview() {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const guidesRef = useRef<HTMLDivElement>(null);
  const guides = useStore((s) => s.guides);
  const project = useStore((s) => s.project);
  const playing = useStore((s) => s.playing);
  const quality = useStore((s) => s.previewQuality);
  const ig = useStore((s) => s.igOverlay);
  const stats = useStore((s) => s.playStats);
  const igRef = useRef<HTMLDivElement>(null);
  const { width: pw, height: ph } = project;

  useEffect(() => { if (canvas.current) player.attach(canvas.current); }, []);

  // size the canvas to fit, render at screen resolution (capped at project size)
  useEffect(() => {
    const el = wrap.current!;
    const fit = () => {
      const r = el.getBoundingClientRect();
      const s = Math.min((r.width - 24) / pw, (r.height - 24) / ph);
      const cw = Math.max(50, pw * s), ch = Math.max(50, ph * s);
      const c = canvas.current!;
      c.style.width = `${cw}px`; c.style.height = `${ch}px`;
      // smooth playback draws at screen size; best quality uses every screen pixel (up to the project size)
      const dpr = quality === 'best' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
      const k = Math.min(1, (cw * dpr) / pw);
      player.setSize(Math.round(pw * k), Math.round(ph * k));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [pw, ph, quality]);

  // selection box and overlays follow the picture; they are only touched when something moved (this runs every
  // screen refresh, so an unchanged frame must cost next to nothing)
  useEffect(() => {
    let last = '';
    const step = () => {
      const b = box.current, c = canvas.current, g = guidesRef.current, o = igRef.current;
      if (!c) return false;
      const sel = useStore.getState().selection;
      const r = sel.length === 1 ? player.compositor?.rects.find((x) => x.id === sel[0]) : undefined;
      const L = c.offsetLeft, T = c.offsetTop, cw = c.clientWidth, ch = c.clientHeight;
      const key = `${L},${T},${cw},${ch},${!!o},${!!g},${!!b},${r ? `${r.cx},${r.cy},${r.w},${r.h},${r.rot}` : ''}`;
      if (key === last) return false;
      last = key;
      for (const el of [o, g]) if (el) { el.style.left = `${L}px`; el.style.top = `${T}px`; el.style.width = `${cw}px`; el.style.height = `${ch}px`; }
      if (o) o.style.fontSize = `${cw / 30}px`;
      if (b) {
        if (r) {
          b.style.display = 'block';
          b.style.left = `${L + r.cx * cw - (r.w * cw) / 2}px`;
          b.style.top = `${T + r.cy * ch - (r.h * ch) / 2}px`;
          b.style.width = `${r.w * cw}px`;
          b.style.height = `${r.h * ch}px`;
          b.style.transform = `rotate(${r.rot}deg)`;
        } else b.style.display = 'none';
      }
      return true;
    };
    // sleeps while nothing changes; wakes on any edit, playhead move or resize
    const loop = idleLoop(step);
    const unsub = useStore.subscribe(loop.wake);
    const ro = new ResizeObserver(loop.wake);
    if (canvas.current?.parentElement) ro.observe(canvas.current.parentElement);
    return () => { loop.stop(); unsub(); ro.disconnect(); };
  }, []);

  /** Click picks the top layer under the pointer; dragging moves it. */
  const onPointerDown = (e: React.PointerEvent) => {
    const c = canvas.current!;
    const rect = c.getBoundingClientRect();
    const fx = (e.clientX - rect.left) / rect.width, fy = (e.clientY - rect.top) / rect.height;
    const rects = player.compositor?.rects ?? [];
    const st = useStore.getState();
    const hit = [...rects].reverse().find((r) => {
      const a = (-r.rot * Math.PI) / 180;
      const dx = (fx - r.cx) * pw, dy = (fy - r.cy) * ph;
      const lx = dx * Math.cos(a) - dy * Math.sin(a), ly = dx * Math.sin(a) + dy * Math.cos(a);
      return Math.abs(lx) <= (r.w * pw) / 2 && Math.abs(ly) <= (r.h * ph) / 2;
    });
    const targetId = st.selection.length === 1 && rects.some((r) => r.id === st.selection[0]) && hit?.id === st.selection[0] ? st.selection[0] : hit?.id;
    if (!targetId) { st.select([]); return; }
    st.select([targetId]);
    const f = findSeg(st.project, targetId);
    if (!f || f.track.locked) return;
    const local = Math.max(0, Math.min(f.seg.duration, st.time - f.seg.start));
    const x0 = keyValue(f.seg, 'x', local), y0 = keyValue(f.seg, 'y', local);
    const sx = e.clientX, sy = e.clientY;
    let started = false;
    const move = (ev: PointerEvent) => {
      if (!started) { if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 3) return; started = true; useStore.getState().begin(); }
      let nx = x0 + (ev.clientX - sx) / rect.width, ny = y0 + (ev.clientY - sy) / rect.height;
      if (!ev.altKey) { if (Math.abs(nx) < 0.012) nx = 0; if (Math.abs(ny) < 0.012) ny = 0; } // snap to centre
      const t = useStore.getState().time;
      edit((p) => { setTransformProp(p, targetId, 'x', nx, t); setTransformProp(p, targetId, 'y', ny, t); });
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); if (started) useStore.getState().end(); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const onWheel = (e: React.WheelEvent) => {
    const st = useStore.getState();
    if (st.selection.length !== 1) return;
    const f = findSeg(st.project, st.selection[0]);
    if (!f || f.seg.kind === 'audio') return;
    const local = Math.max(0, Math.min(f.seg.duration, st.time - f.seg.start));
    const sc = keyValue(f.seg, 'scale', local) * (e.deltaY < 0 ? 1.05 : 1 / 1.05);
    st.update((p) => setTransformProp(p, f.seg.id, 'scale', Math.max(0.05, sc), st.time));
  };

  const toggle = () => {
    const st = useStore.getState();
    if (!st.playing && st.time >= projectDuration(st.project) - 0.01) st.setTime(0);
    st.setPlaying(!st.playing);
  };

  const panel = useRef<HTMLElement>(null);
  const [full, setFull] = useState(false);
  useEffect(() => {
    const h = () => setFull(!!document.fullscreenElement && document.fullscreenElement === panel.current);
    document.addEventListener('fullscreenchange', h);
    return () => document.removeEventListener('fullscreenchange', h);
  }, []);
  const ratios = [['9:16', 1080, 1920], ['16:9', 1920, 1080], ['1:1', 1080, 1080], ['4:5', 1080, 1350], ['4:3', 1440, 1080], ['21:9', 2520, 1080]] as const;
  const ratio = ratios.find((r) => r[1] === pw && r[2] === ph)?.[0] ?? 'Custom';
  return (
    <section className="panel preview" ref={panel}>
      <div className="panel-title"><span>Player</span><span className="grow" />
        <PreviewMenu />
      </div>
      <div className="stage" ref={wrap}>
        <canvas ref={canvas} onPointerDown={onPointerDown} onWheel={onWheel} />
        {ig && <IgOverlay ref={igRef} />}
        <div className="selbox" ref={box} />
        <MaskOverlay canvas={canvas} />
        {stats && <PlayStats />}
        {guides && (
          <div className="guides" ref={guidesRef}>
            <div className="g" style={{ left: '50%', top: 0, bottom: 0, width: 1 }} />
            <div className="g" style={{ top: '50%', left: 0, right: 0, height: 1 }} />
            {[1 / 3, 2 / 3].map((f) => <div key={'v' + f} className="g third" style={{ left: `${f * 100}%`, top: 0, bottom: 0, width: 1 }} />)}
            {[1 / 3, 2 / 3].map((f) => <div key={'h' + f} className="g third" style={{ top: `${f * 100}%`, left: 0, right: 0, height: 1 }} />)}
            {ph > pw
              ? <div className="safe" style={{ left: '6%', right: '16%', top: '12%', bottom: '32%' }}><span>Reels safe zone</span></div>
              : <div className="safe" style={{ left: '5%', right: '5%', top: '5%', bottom: '5%' }}><span>Title safe</span></div>}
          </div>
        )}
      </div>
      {full && <SeekBar />}
      <div className="player-bar">
        <Clock />
        <span className="pb-center">
          <button className="ghost icon" onClick={() => { const s = useStore.getState(); s.setTime(Math.max(0, s.time - 1 / project.fps)); }} title="Previous frame (←)"><Icon name="undo" size={14} /></button>
          <button className="play" onClick={toggle} title="Play / pause (Space)"><Icon name={playing ? 'pause' : 'play'} size={20} /></button>
          <button className="ghost icon" onClick={() => { const s = useStore.getState(); s.setTime(s.time + 1 / project.fps); }} title="Next frame (→)"><Icon name="redo" size={14} /></button>
        </span>
        <span className="pb-right">
          <button className={`ghost icon${guides ? ' on' : ''}`} onClick={() => useStore.getState().set({ guides: !guides })} title="Guides and safe zone (S)"><Icon name="guides" size={16} /></button>
          <select className="ratio" value={ratio} title="Ratio" onChange={(e) => { const r = ratios.find((x) => x[0] === e.target.value); if (r) edit((p) => { p.width = r[1]; p.height = r[2]; }); }}>
            {ratios.map((r) => <option key={r[0]} value={r[0]}>{r[0]}</option>)}
            {ratio === 'Custom' && <option value="Custom">Custom</option>}
          </select>
          <button className="ghost icon" title="Full screen" onClick={() => { if (document.fullscreenElement) void document.exitFullscreen(); else void panel.current?.requestFullscreen(); }}><Icon name="fullscreen" size={16} /></button>
        </span>
      </div>
    </section>
  );
}

function Clock() {
  const time = useStore((s) => s.time);
  const p = useStore((s) => s.project);
  return <span className="tc"><span className="now">{fmtLong(time, p.fps)}</span> <span className="muted">{fmtLong(projectDuration(p), p.fps)}</span></span>;
}

/** Progress bar for full screen (no timeline there): click or drag to move the playhead. */
function SeekBar() {
  const time = useStore((s) => s.time);
  const p = useStore((s) => s.project);
  const dur = Math.max(0.001, projectDuration(p));
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const at = (x: number) => { const r = ref.current!.getBoundingClientRect(); return Math.max(0, Math.min(1, (x - r.left) / r.width)) * dur; };
  const down = (e: React.PointerEvent) => {
    const st = useStore.getState();
    const was = st.playing;
    if (was) st.setPlaying(false);
    st.setTime(at(e.clientX));
    const move = (ev: PointerEvent) => useStore.getState().setTime(at(ev.clientX));
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); if (was) useStore.getState().setPlaying(true); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  return (
    <div className="pb-seek" ref={ref} onPointerDown={down} onPointerMove={(e) => setHover(at(e.clientX))} onPointerLeave={() => setHover(null)}>
      <div className="pb-seek-track"><div className="pb-seek-fill" style={{ width: `${(time / dur) * 100}%` }} /></div>
      <div className="pb-seek-knob" style={{ left: `${(time / dur) * 100}%` }} />
      {hover !== null && <span className="pb-seek-tip" style={{ left: `${(hover / dur) * 100}%` }}>{fmtLong(hover, p.fps)}</span>}
    </div>
  );
}
