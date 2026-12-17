import { useRef } from 'react';
import { useStore } from '../model/store';
import { curveAvg, findSeg, srcLength } from '../model/ops';
import type { Segment, SpeedPoint } from '../model/types';
import { applySpeedCurve } from './actions';

// Our own curve shapes, named after the kinds of speed ramps editors use.
export const CURVE_PRESETS: { name: string; pts: SpeedPoint[] }[] = [
  { name: 'Custom', pts: [{ t: 0, v: 1 }, { t: 0.25, v: 1 }, { t: 0.5, v: 1 }, { t: 0.75, v: 1 }, { t: 1, v: 1 }] },
  { name: 'Montage', pts: [{ t: 0, v: 1 }, { t: 0.25, v: 2.5 }, { t: 0.5, v: 0.5 }, { t: 0.75, v: 2.5 }, { t: 1, v: 1 }] },
  { name: 'Hero', pts: [{ t: 0, v: 1.6 }, { t: 0.38, v: 1.6 }, { t: 0.5, v: 0.3 }, { t: 0.62, v: 1.6 }, { t: 1, v: 1.6 }] },
  { name: 'Bullet', pts: [{ t: 0, v: 2.2 }, { t: 0.35, v: 2.2 }, { t: 0.5, v: 0.2 }, { t: 0.65, v: 2.2 }, { t: 1, v: 2.2 }] },
  { name: 'Jump cut', pts: [{ t: 0, v: 1 }, { t: 0.44, v: 1 }, { t: 0.5, v: 6 }, { t: 0.56, v: 1 }, { t: 1, v: 1 }] },
  { name: 'Flash in', pts: [{ t: 0, v: 5 }, { t: 0.3, v: 3 }, { t: 0.6, v: 1 }, { t: 1, v: 1 }] },
  { name: 'Flash out', pts: [{ t: 0, v: 1 }, { t: 0.4, v: 1 }, { t: 0.7, v: 3 }, { t: 1, v: 5 }] },
];

const W = 300, H = 150;
const toY = (v: number) => H / 2 - (Math.log10(v) * H) / 2; // 0.1x at the bottom, 10x at the top
const fromY = (y: number) => Math.pow(10, ((H / 2 - y) * 2) / H);

export function SpeedCurveEditor({ seg }: { seg: Segment }) {
  const svgRef = useRef<SVGSVGElement>(null);
  const curve = seg.speedCurve && seg.speedCurve.length > 1 ? seg.speedCurve : null;

  const pos = (e: { clientX: number; clientY: number }) => {
    const r = svgRef.current!.getBoundingClientRect();
    return { t: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), v: Math.min(10, Math.max(0.1, fromY(((e.clientY - r.top) / r.height) * H))) };
  };

  /** Change the curve live, keeping the same part of the source. */
  const liveSet = (pts: SpeedPoint[], len: number) => useStore.getState().live((p) => {
    const f = findSeg(p, seg.id);
    if (!f) return;
    f.seg.speedCurve = pts;
    f.seg.curveName = 'Custom';
    f.seg.duration = len / Math.max(0.01, curveAvg(pts));
  });

  const dragPoint = (e: React.PointerEvent, i: number) => {
    e.stopPropagation();
    if (!curve) return;
    const len = srcLength(seg);
    const pts = curve.map((q) => ({ ...q }));
    const st = useStore.getState();
    st.begin();
    const move = (ev: PointerEvent) => {
      const q = pos(ev);
      pts[i].v = +q.v.toFixed(2);
      if (i > 0 && i < pts.length - 1) pts[i].t = Math.min(pts[i + 1].t - 0.02, Math.max(pts[i - 1].t + 0.02, q.t));
      liveSet(pts.map((x) => ({ ...x })), len);
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); useStore.getState().end(); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const addPoint = (e: React.MouseEvent) => {
    if (!curve) return;
    const q = pos(e);
    if (q.t <= 0.02 || q.t >= 0.98) return;
    const pts = [...curve, { t: q.t, v: +q.v.toFixed(2) }].sort((a, b) => a.t - b.t);
    applySpeedCurve(seg.id, pts, 'Custom');
  };
  const removePoint = (i: number) => {
    if (!curve || i === 0 || i === curve.length - 1) return;
    applySpeedCurve(seg.id, curve.filter((_, k) => k !== i), 'Custom');
  };

  const path = curve ? curve.map((q, i) => `${i ? 'L' : 'M'}${q.t * W},${toY(q.v)}`).join(' ') : '';
  return (
    <div id="speed-curve">
      <div className="curve-presets">
        <button className={!curve ? 'on' : ''} onClick={() => applySpeedCurve(seg.id, null)}>None</button>
        {CURVE_PRESETS.map((c) => (
          <button key={c.name} className={curve && seg.curveName === c.name ? 'on' : ''} onClick={() => applySpeedCurve(seg.id, c.pts, c.name)}>{c.name}</button>
        ))}
      </div>
      {curve && (
        <>
          <svg ref={svgRef} className="curve-ed" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" onDoubleClick={addPoint}>
            {[0.1, 0.5, 1, 2, 5, 10].map((v) => (
              <g key={v}>
                <line x1={0} x2={W} y1={toY(v)} y2={toY(v)} stroke={v === 1 ? '#3b4048' : '#24272c'} strokeWidth={1} vectorEffect="non-scaling-stroke" />
                <text x={3} y={Math.min(H - 2, Math.max(9, toY(v) - 2))} fontSize={9} fill="#6b717b">{v}x</text>
              </g>
            ))}
            <path d={path} fill="none" stroke="#22c3b5" strokeWidth={2} vectorEffect="non-scaling-stroke" />
            {curve.map((q, i) => (
              <circle key={i} className="pt" cx={q.t * W} cy={toY(q.v)} r={5}
                onPointerDown={(e) => dragPoint(e, i)} onDoubleClick={(e) => { e.stopPropagation(); removePoint(i); }}>
                <title>{q.v.toFixed(2)}x</title>
              </circle>
            ))}
          </svg>
          <p className="hint">Drag points to change speed. Double-click the graph to add a point, double-click a point to remove it. The clip keeps the same footage; its length on the timeline follows the curve ({seg.duration.toFixed(2)} s).</p>
        </>
      )}
    </div>
  );
}
