// Masks (Inspector > Video > Mask) and the handles that shape them on the preview.
import { useEffect, useRef, useState } from 'react';
import { useStore } from '../model/store';
import { findSeg } from '../model/ops';
import { defaultMask } from '../model/defaults';
import { MASK_TYPES } from '../model/types';
import type { Mask, MaskType, Segment } from '../model/types';
import { player } from '../engine/player';
import { Section, Slider, Toggle, edit } from './controls';
import { dragSession } from './dragSession';

const NAMES: Record<MaskType, string> = { none: 'None', linear: 'Split', mirror: 'Filmstrip', circle: 'Circle', rect: 'Rectangle', heart: 'Heart', star: 'Star' };
const starPts = Array.from({ length: 10 }, (_, i) => { const r = i % 2 ? 0.45 : 1, a = (i * Math.PI) / 5 - Math.PI / 2; return `${(Math.cos(a) * r).toFixed(3)},${(Math.sin(a) * r).toFixed(3)}`; }).join(' ');
/** Outline of a mask in a -1..1 box. */
function Outline({ type, radius = 0 }: { type: MaskType; radius?: number }) {
  switch (type) {
    case 'linear': return <line x1={-40} x2={40} y1={0} y2={0} />;
    case 'mirror': return <><line x1={-40} x2={40} y1={-1} y2={-1} /><line x1={-40} x2={40} y1={1} y2={1} /></>;
    case 'circle': return <circle r={1} />;
    case 'heart': return <path d="M0,1 C-0.35,0.65 -1,0.2 -1,-0.4 C-1,-0.8 -0.72,-1 -0.48,-1 C-0.25,-1 -0.08,-0.85 0,-0.65 C0.08,-0.85 0.25,-1 0.48,-1 C0.72,-1 1,-0.8 1,-0.4 C1,0.2 0.35,0.65 0,1 Z" />;
    case 'star': return <polygon points={starPts} />;
    case 'rect': return <rect x={-1} y={-1} width={2} height={2} rx={radius} ry={radius} />;
    default: return <><circle r={0.85} /><line x1={-0.6} y1={0.6} x2={0.6} y2={-0.6} /></>;
  }
}

export function MaskPanel({ seg, set }: { seg: Segment; set: (fn: (s: Segment) => void) => void }) {
  useEffect(() => { useStore.getState().set({ maskEdit: true }); return () => useStore.getState().set({ maskEdit: false }); }, []);
  const m = seg.mask;
  const on = !!m && m.type !== 'none';
  const put = (patch: Partial<Mask>) => set((s) => { if (s.mask) Object.assign(s.mask, patch); });
  return (
    <Section title="Mask" onReset={() => set((s) => { s.mask = undefined; })}>
      <div className="mask-grid">
        {MASK_TYPES.map((t) => (
          <button key={t} className={(m?.type ?? 'none') === t ? 'on' : ''} title={NAMES[t]}
            onClick={() => set((s) => { s.mask = t === 'none' ? undefined : s.mask ? { ...s.mask, type: t } : defaultMask(t); })}>
            <svg viewBox="-1.4 -1.4 2.8 2.8"><g className={t === 'none' ? 'no' : ''}><Outline type={t} radius={0.15} /></g></svg>
            <span>{NAMES[t]}</span>
          </button>
        ))}
      </div>
      {on && m && (
        <>
          <Slider label="Position X" unit="%" value={m.x * 100} min={-75} max={75} step={0.5} reset={0} onChange={(v) => put({ x: v / 100 })} />
          <Slider label="Position Y" unit="%" value={-m.y * 100} min={-75} max={75} step={0.5} reset={0} onChange={(v) => put({ y: -v / 100 })} />
          <Slider label="Rotate" unit="°" value={m.rotation} min={-180} max={180} step={1} reset={0} onChange={(v) => put({ rotation: v })} />
          {m.type !== 'linear' && <Slider label="Size" unit="%" value={(m.type === 'mirror' ? m.h : Math.max(m.w, m.h)) * 100} min={2} max={300} step={1} reset={60}
            onChange={(v) => { const k = (v / 100) / (m.type === 'mirror' ? m.h : Math.max(m.w, m.h)); put({ w: m.w * k, h: m.h * k }); }} />}
          {m.type !== 'linear' && m.type !== 'mirror' && (
            <>
              <Slider label="Width" unit="%" value={m.w * 100} min={2} max={300} step={1} reset={60} onChange={(v) => put({ w: v / 100 })} />
              <Slider label="Height" unit="%" value={m.h * 100} min={2} max={300} step={1} reset={60} onChange={(v) => put({ h: v / 100 })} />
            </>
          )}
          <Slider label="Feather" unit="%" value={m.feather * 100} min={0} max={100} step={1} reset={0} onChange={(v) => put({ feather: v / 100 })} />
          {m.type === 'rect' && <Slider label="Round corner" unit="%" value={m.radius * 100} min={0} max={100} step={1} reset={0} onChange={(v) => put({ radius: v / 100 })} />}
          <Toggle label="Invert" value={m.invert} onChange={(v) => put({ invert: v })} />
          <p className="hint">Drag the shape on the preview to move it. Side handles change its width and height, the corner its size, the top knob turns it.</p>
        </>
      )}
    </Section>
  );
}

type Box = { id: string; L: number; T: number; cw: number; ch: number; cx: number; cy: number; w: number; h: number; rot: number };
/** The mask of the selected clip, drawn over the preview while the Mask tab is open. */
export function MaskOverlay({ canvas }: { canvas: React.RefObject<HTMLCanvasElement> }) {
  const on = useStore((s) => s.maskEdit && !s.playing);
  const id = useStore((s) => (s.selection.length === 1 ? s.selection[0] : null));
  const mask = useStore((s) => (id ? findSeg(s.project, id)?.seg.mask : undefined));
  const [b, setB] = useState<Box | null>(null);
  const key = useRef('');
  useEffect(() => {
    if (!on || !id) { setB(null); key.current = ''; return; }
    let raf = 0;
    const step = () => {
      const c = canvas.current, r = player.compositor?.rects.find((x) => x.id === id);
      const n = c && r ? { id, L: c.offsetLeft, T: c.offsetTop, cw: c.clientWidth, ch: c.clientHeight, cx: r.cx, cy: r.cy, w: r.w, h: r.h, rot: r.rot } : null;
      const k = JSON.stringify(n);
      if (k !== key.current) { key.current = k; setB(n); }
      raf = requestAnimationFrame(step);
    };
    step();
    return () => cancelAnimationFrame(raf);
  }, [on, id]);
  if (!on || !b || !mask || mask.type === 'none') return null;

  const sw = b.w * b.cw, sh = b.h * b.ch, m = Math.min(sw, sh);
  const rad = (d: number) => (d * Math.PI) / 180;
  const turn = (x: number, y: number, d: number): [number, number] => [x * Math.cos(rad(d)) - y * Math.sin(rad(d)), x * Math.sin(rad(d)) + y * Math.cos(rad(d))];
  const [ox, oy] = turn(mask.x * sw, mask.y * sh, b.rot);
  const X = b.L + b.cx * b.cw + ox, Y = b.T + b.cy * b.ch + oy;
  const hw = mask.type === 'linear' || mask.type === 'mirror' ? m * 0.3 : (mask.w * m) / 2;
  const hh = mask.type === 'linear' ? 0 : (mask.h * m) / 2;
  const angle = b.rot + mask.rotation;

  const drag = (e: React.PointerEvent, what: 'move' | 'w' | 'h' | 'size' | 'rotate') => {
    if (e.button !== 0) return;
    e.stopPropagation(); e.preventDefault();
    const st = useStore.getState(), m0 = { ...mask };
    const f = findSeg(st.project, b.id);
    if (!f || f.track.locked || st.tx) return;
    const r = canvas.current!.getBoundingClientRect();
    const px = r.left - b.L + X, py = r.top - b.T + Y; // mask centre on screen
    const dist = Math.hypot(e.clientX - px, e.clientY - py) || 1;
    const a0 = Math.atan2(e.clientY - py, e.clientX - px);
    st.begin();
    dragSession(e, {
      threshold: 2,
      move: (p) => {
        const n: Mask = { ...m0 };
        if (what === 'move') {
          const [dx, dy] = turn(p.dx, p.dy, -b.rot);
          n.x = m0.x + dx / sw; n.y = m0.y + dy / sh;
          if (!p.alt) { if (Math.abs(n.x) < 0.015) n.x = 0; if (Math.abs(n.y) < 0.015) n.y = 0; } // catches the middle (Alt: free)
        } else if (what === 'rotate') {
          let d = m0.rotation + ((Math.atan2(p.y - py, p.x - px) - a0) * 180) / Math.PI;
          d = ((d + 540) % 360) - 180;
          const near = Math.round(d / 45) * 45;
          n.rotation = !p.alt && Math.abs(d - near) < 3 ? near : Math.round(d);
        } else if (what === 'size') {
          const k = Math.max(0.02 / Math.min(m0.w, m0.h), Math.hypot(p.x - px, p.y - py) / dist);
          n.w = m0.w * k; n.h = m0.h * k;
        } else {
          const [dx, dy] = turn(p.dx, p.dy, -angle);
          if (what === 'w') n.w = Math.max(0.02, m0.w + (2 * dx) / m); else n.h = Math.max(0.02, m0.h + (2 * dy) / m);
        }
        edit((q) => { const g = findSeg(q, b.id); if (g) g.seg.mask = n; });
      },
      end: ({ moved, cancelled }) => { if (moved && !cancelled) useStore.getState().end(); else useStore.getState().cancel(); },
    });
  };
  const open = mask.type === 'linear' || mask.type === 'mirror';
  return (
    <svg className="mask-ov" style={{ left: b.L, top: b.T, width: b.cw, height: b.ch }}>
      <g transform={`translate(${X - b.L} ${Y - b.T}) rotate(${angle})`}>
        <g className="mask-hit" onPointerDown={(e) => drag(e, 'move')}>
          {open ? <rect x={-sw - sh} y={-Math.max(hh, 14)} width={2 * (sw + sh)} height={2 * Math.max(hh, 14)} /> : <rect x={-hw} y={-hh} width={2 * hw} height={2 * hh} />}
        </g>
        <g className="mask-line" transform={`scale(${hw || 1} ${hh || 1})`}><Outline type={mask.type} radius={mask.radius * Math.min(1, hh / (hw || 1))} /></g>
        <line className="mask-line" x1={0} y1={-hh} x2={0} y2={-hh - 24} />
        <circle className="mask-h rot" cx={0} cy={-hh - 24} r={6} onPointerDown={(e) => drag(e, 'rotate')} />
        {!open && <rect className="mask-h ew" x={hw - 4} y={-9} width={8} height={18} rx={3} onPointerDown={(e) => drag(e, 'w')} />}
        {mask.type !== 'linear' && <rect className="mask-h ns" x={-9} y={hh - 4} width={18} height={8} rx={3} onPointerDown={(e) => drag(e, 'h')} />}
        {!open && <circle className="mask-h nwse" cx={hw} cy={hh} r={6} onPointerDown={(e) => drag(e, 'size')} />}
      </g>
    </svg>
  );
}
