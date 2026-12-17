import { useStore } from '../model/store';
import type { Project } from '../model/types';

/** Change the project: live while a drag is open (one undo step), otherwise as its own undo step. */
export function edit(fn: (p: Project) => void) {
  const s = useStore.getState();
  if (s.tx) s.live(fn); else s.update(fn);
}

export const fmtTime = (t: number, fps = 30) => {
  const m = Math.floor(t / 60), s = Math.floor(t % 60), f = Math.floor((t % 1) * fps);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}:${String(f).padStart(2, '0')}`;
};

export function Slider(props: {
  label: string; value: number; min: number; max: number; step?: number; onChange: (v: number) => void; reset?: number;
  unit?: string; kf?: { on: boolean; onClick: () => void; disabled?: boolean };
}) {
  const { label, value, min, max, step = 0.01, onChange, reset, unit, kf } = props;
  const s = useStore.getState;
  const digits = step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
  const pct = ((value - min) / (max - min || 1)) * 100;
  return (
    <div className="row slider">
      <label title={reset !== undefined ? 'Double-click to reset' : undefined} onDoubleClick={() => { if (reset !== undefined) onChange(reset); }}>{label}</label>
      <input type="range" min={min} max={max} step={step} value={value} style={{ ['--p' as any]: `${Math.max(0, Math.min(100, pct))}%` }}
        onPointerDown={() => s().begin()} onPointerUp={() => s().end()} onLostPointerCapture={() => s().end()}
        onChange={(e) => onChange(parseFloat(e.target.value))} />
      <span className="numbox">
        <input className="num" type="number" step={step} value={Number(value.toFixed(digits))}
          onChange={(e) => { const v = parseFloat(e.target.value); if (!Number.isNaN(v)) onChange(v); }} />
        {unit && <span className="unit">{unit}</span>}
      </span>
      {kf ? <button className={`kf-dia${kf.on ? ' on' : ''}`} disabled={kf.disabled} title="Keyframe at playhead" onClick={kf.onClick}>◆</button> : <span className="kf-dia ghost" />}
    </div>
  );
}

export function Select<T extends string>(props: { label: string; value: T; options: (T | { value: T; label: string })[]; onChange: (v: T) => void }) {
  return (
    <div className="row">
      <label>{props.label}</label>
      <select value={props.value} onChange={(e) => props.onChange(e.target.value as T)}>
        {props.options.map((o) => typeof o === 'string'
          ? <option key={o} value={o}>{o}</option>
          : <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </div>
  );
}

export function Color(props: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="row">
      <label>{props.label}</label>
      <input type="color" value={props.value} onPointerDown={() => useStore.getState().begin()} onBlur={() => useStore.getState().end()} onChange={(e) => props.onChange(e.target.value)} />
      <span className="muted">{props.value}</span>
    </div>
  );
}

export function Toggle(props: { label: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="row">
      <label>{props.label}</label>
      <input type="checkbox" checked={props.value} onChange={(e) => props.onChange(e.target.checked)} />
    </div>
  );
}

export function Section(props: { title: string; children: React.ReactNode; right?: React.ReactNode; onReset?: () => void }) {
  return (
    <div className="section">
      <div className="section-head">
        <span className="tick">✓</span><span>{props.title}</span><span className="grow" />{props.right}
        {props.onReset && <button className="ghost icon" title="Reset" onClick={props.onReset}>↺</button>}
      </div>
      {props.children}
    </div>
  );
}

/** hh:mm:ss:ff, like CapCut's player clock. */
export const fmtLong = (t: number, fps = 30) => `${String(Math.floor(t / 3600)).padStart(2, '0')}:${fmtTime(t % 3600, fps)}`;
