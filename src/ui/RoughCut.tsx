import { useEffect, useRef, useState } from 'react';
import { useStore } from '../model/store';
import { roughCutOptions, runRoughCut, saveRoughCutOptions, stopRoughCut } from './roughCutRun';
import type { RoughCutOptions } from '../engine/roughcut';

const KIND_LABEL: Record<string, string> = { pause: 'Pause', retake: 'Retake', filler: 'Um / uh', ends: 'Quiet' };

/** Toolbar button: "Rough cut" with its options; "Stop" while it runs. */
export function RoughCutButton() {
  const rc = useStore((s) => s.roughCut);
  const [open, setOpen] = useState(false);
  const [o, setO] = useState<RoughCutOptions>(roughCutOptions);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('pointerdown', h);
    return () => window.removeEventListener('pointerdown', h);
  }, [open]);
  const set = (patch: Partial<RoughCutOptions>) => { const n = { ...o, ...patch }; setO(n); saveRoughCutOptions(n); };
  if (rc) return <button className="rc-btn stop" onClick={stopRoughCut} title="Stop the rough cut (nothing is changed)">■ Stop</button>;
  return (
    <span className="rc-wrap" ref={ref}>
      <button className="rc-btn" onClick={() => void runRoughCut(o)} title="Rough cut: cut long pauses, retakes and um/uh from the clips on the main track (selected clips only, if any are selected)">✂ Rough cut</button>
      <button className="rc-btn more" onClick={() => setOpen(!open)} title="Rough cut options">▾</button>
      {open && (
        <div className="rc-pop">
          <label><input type="checkbox" checked={o.pauses} onChange={(e) => set({ pauses: e.target.checked })} />Cut pauses longer than
            <input type="number" min={0.1} max={3} step={0.05} value={o.maxPause} onChange={(e) => set({ maxPause: Math.max(0.1, +e.target.value || 0.25) })} /> s</label>
          <label className="sub">…and leave a gap of <input type="number" min={0} max={1} step={0.05} value={o.keepPause} onChange={(e) => set({ keepPause: Math.max(0, Math.min(o.maxPause, +e.target.value || 0)) })} /> s</label>
          <label><input type="checkbox" checked={o.retakes} onChange={(e) => set({ retakes: e.target.checked })} />Cut retakes and repeated words (keeps the last take)</label>
          <label><input type="checkbox" checked={o.fillers} onChange={(e) => set({ fillers: e.target.checked })} />Cut um / uh sounds</label>
          <label><input type="checkbox" checked={o.ends} onChange={(e) => set({ ends: e.target.checked })} />Cut the quiet start and end</label>
          <p className="muted">Works on the talking clips on the main track. When you said a part several times, only the last full take stays, even minutes apart. B-roll without speech is left alone. Ctrl+Z undoes the whole cut.</p>
        </div>
      )}
    </span>
  );
}

/** Drawn over the tracks while the rough cut runs: the parts it found, and the scan line. */
export function RoughCutLayer({ pps, head, top }: { pps: number; head: number; top: number }) {
  const rc = useStore((s) => s.roughCut);
  if (!rc) return null;
  return (
    <div className={`rc-layer ${rc.phase}`} style={{ left: head, top }}>
      {rc.marks.map((m) => (
        <div key={m.id} className={`rc-mark k-${m.kind}${m.cutting ? ' cutting' : ''}`} style={{ left: m.t0 * pps, width: Math.max(2, (m.t1 - m.t0) * pps) }}
          title={`${KIND_LABEL[m.kind]} ${(m.t1 - m.t0).toFixed(2)} s${m.text ? `: "${m.text}"` : ''}`}>
          {(m.t1 - m.t0) * pps > 46 && <span>{m.kind === 'retake' && m.text ? `↺ ${m.text}` : KIND_LABEL[m.kind]}</span>}
        </div>
      ))}
      <div className="rc-scan" style={{ left: rc.scan * pps }}><span className="rc-chip">{rc.label}</span></div>
    </div>
  );
}
