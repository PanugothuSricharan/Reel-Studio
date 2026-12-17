// The volume bar right of the timeline: how loud the mix is while it plays, and how loud the whole video is compared
// with the level used for Instagram (-14 LUFS, peaks under -1 dB).
import { useEffect, useRef, useState } from 'react';
import { useStore } from '../model/store';
import { findSeg, projectDuration } from '../model/ops';
import type { Project } from '../model/types';
import { audioEntries } from '../engine/exporter';
import { MAX_VOLUME } from '../engine/animate';
import { readLevels } from '../engine/mediaPool';
import { bridge, type Loudness } from '../api';
import { Icon } from './Icon';
import { fmtTime } from './controls';

export const TARGET = -14;
const LOW = -48, MARKS = [0, -6, -12, -18, -24, -36];
const frac = (db: number) => { // the top 24 dB, where voices are, get three quarters of the bar
  const d = Math.max(LOW, Math.min(0, db));
  return d >= -24 ? 0.25 + (0.75 * (d + 24)) / 24 : (0.25 * (d - LOW)) / (-24 - LOW);
};

const measureProject = (p: Project): Promise<Loudness> => bridge!.audioLoudness({ audio: audioEntries(p, 0, projectDuration(p)), duration: projectDuration(p) });
const signature = (p: Project) => JSON.stringify(audioEntries(p, 0, projectDuration(p)));

/** Turn every clip that is heard up or down by the same amount, so the whole video lands on the target. One undo step. */
export async function levelProject(): Promise<void> {
  const st = useStore.getState();
  if (!bridge) return;
  const start = st.project, work = structuredClone(start);
  st.setBusy('Setting the volume…');
  try {
    let r = await measureProject(work), atMax = 0;
    if (r.i <= -69) { useStore.getState().notify('There is no sound in this project'); return; }
    for (let k = 0; k < 4 && Math.abs(TARGET - r.i) > 0.4; k++) { // the peak limiter takes a little back: measure again
      const g = Math.pow(10, (TARGET - r.i) / 20);
      atMax = 0;
      for (const t of work.tracks) for (const s of t.segments) if (s.kind === 'audio' || s.kind === 'video') { if (s.volume * g > MAX_VOLUME) atMax++; s.volume = Math.min(MAX_VOLUME, s.volume * g); }
      r = await measureProject(work);
    }
    const vol = new Map(work.tracks.flatMap((t) => t.segments.map((s) => [s.id, s.volume] as const)));
    useStore.getState().update((p) => { for (const t of p.tracks) for (const s of t.segments) { const v = vol.get(s.id); if (v !== undefined) s.volume = v; } });
    useStore.getState().notify(atMax && r.i < TARGET - 1 ? `Now ${r.i.toFixed(1)} LUFS. Some clips are already at the maximum (+20 dB)` : `Whole video set to ${r.i.toFixed(1)} LUFS (Ctrl+Z to undo)`);
  } catch (e) { useStore.getState().notify(`Could not measure the sound: ${(e as Error).message}`); }
  finally { useStore.getState().setBusy(null); }
}

/** Clips with sound among the selected ones (a video's linked sound clip counts for it). */
const soundClips = (p: Project, ids: string[]) => {
  const out = new Map<string, NonNullable<ReturnType<typeof findSeg>>>();
  for (const id of ids) {
    let f = findSeg(p, id);
    if (f?.seg.linkedAudioId) f = findSeg(p, f.seg.linkedAudioId) ?? f;
    if (f && !f.track.locked && !f.seg.muted && p.materials.find((m) => m.id === f!.seg.materialId)?.hasAudio) out.set(f.seg.id, f);
  }
  return [...out.values()];
};
/** Give every selected clip the same loudness (the target), so no clip is quieter than the next. One undo step. */
export async function evenClips(): Promise<void> {
  const st = useStore.getState(), p = st.project;
  const clips = soundClips(p, st.selection);
  if (!bridge || !clips.length) { st.notify('Select the voice clips first'); return; }
  st.setBusy('Making the clips even…');
  try {
    const vol = new Map<string, number>();
    for (const { seg, track } of clips) {
      const solo: Project = { ...p, tracks: [{ ...track, muted: false, hidden: false, solo: false, segments: [{ ...seg, volume: 1, disabled: false }] }] };
      const r = await bridge.audioLoudness({ audio: audioEntries(solo, seg.start, seg.start + seg.duration), duration: Math.max(0.5, seg.duration) });
      if (r.i > -60) vol.set(seg.id, Math.min(MAX_VOLUME, Math.pow(10, (TARGET - r.i) / 20)));
    }
    if (!vol.size) { useStore.getState().notify('No sound found in the selected clips (or they are too short)'); return; }
    useStore.getState().update((q) => { for (const [id, v] of vol) { const f = findSeg(q, id); if (f) f.seg.volume = v; } });
    useStore.getState().notify(`${vol.size} clip${vol.size > 1 ? 's are' : ' is'} now at ${TARGET} LUFS (Ctrl+Z to undo)`);
  } catch (e) { useStore.getState().notify(`Could not measure the sound: ${(e as Error).message}`); }
  finally { useStore.getState().setBusy(null); }
}

type Result = { sig: string; r: Loudness };
const verdict = (r: Loudness) => {
  const d = TARGET - r.i;
  if (r.i <= -69) return { cls: 'off', text: 'No sound' };
  if (Math.abs(d) <= 1.2) return { cls: 'ok', text: 'Good for Instagram' };
  return d > 0 ? { cls: 'low', text: `Too quiet: needs +${d.toFixed(1)} dB` } : { cls: 'high', text: `Too loud: needs ${d.toFixed(1)} dB` };
};

export function VolumeBar() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const peakTxt = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [res, setRes] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const project = useStore((s) => s.project);
  const playing = useStore((s) => s.playing);
  const tx = useStore((s) => !!s.tx);
  const selection = useStore((s) => s.selection);

  // ---- live bar: runs only while something plays (plus the moment it takes to fall back to empty)
  useEffect(() => {
    const c = canvas.current!;
    let raf = 0, last = performance.now();
    const level = [LOW, LOW], hold = [LOW, LOW], held = [0, 0];
    let max = -Infinity;
    const draw = () => {
      const now = performance.now(), dt = (now - last) / 1000; last = now;
      const on = useStore.getState().playing;
      const now2 = on ? readLevels() : [LOW, LOW];
      for (const i of [0, 1]) {
        level[i] = Math.max(now2[i], level[i] - 26 * dt); // rises at once, falls gently, like a studio meter
        if (level[i] >= hold[i]) { hold[i] = level[i]; held[i] = now; } else if (now - held[i] > 1200) hold[i] -= 20 * dt;
        if (on) max = Math.max(max, now2[i]);
      }
      const w = c.clientWidth, h = c.clientHeight, k = window.devicePixelRatio || 1;
      if (c.width !== Math.round(w * k) || c.height !== Math.round(h * k)) { c.width = Math.round(w * k); c.height = Math.round(h * k); }
      const g = c.getContext('2d')!;
      g.setTransform(k, 0, 0, k, 0, 0); g.clearRect(0, 0, w, h);
      const T = 5, H = h - 10, y = (db: number) => T + H * (1 - frac(db)), bx = [23, 34], bw = 9;
      // where a voice should move
      g.fillStyle = 'rgba(61,220,132,.16)'; g.fillRect(bx[0] - 2, y(-3), bw * 2 + 6, y(-12) - y(-3));
      g.font = '9px "Segoe UI", sans-serif'; g.textAlign = 'right'; g.textBaseline = 'middle';
      for (const m of MARKS) { if (H < 120 && (m === -18 || m === -36 || m === -6)) continue; g.fillStyle = '#80838d'; g.fillText(String(m), 18, y(m)); g.fillStyle = 'rgba(255,255,255,.14)'; g.fillRect(bx[0], y(m), bw * 2 + 2, 1); }
      const grad = g.createLinearGradient(0, y(LOW), 0, y(0));
      grad.addColorStop(0, '#1c9c5c'); grad.addColorStop(frac(-12), '#3ddc84'); grad.addColorStop(frac(-8), '#c8d63a'); grad.addColorStop(frac(-3), '#f5a524'); grad.addColorStop(frac(-1), '#ef4444'); grad.addColorStop(1, '#ef4444');
      for (const i of [0, 1]) {
        g.fillStyle = 'rgba(255,255,255,.06)'; g.fillRect(bx[i], T, bw, H);
        if (level[i] > LOW) { g.fillStyle = grad; g.fillRect(bx[i], y(level[i]), bw, y(LOW) - y(level[i])); }
        if (hold[i] > LOW + 0.5) { g.fillStyle = hold[i] > -1 ? '#ef4444' : '#fff'; g.fillRect(bx[i], y(hold[i]), bw, 1.5); }
      }
      if (peakTxt.current) { const t = Number.isFinite(max) && max > LOW ? max.toFixed(1) : '–'; if (peakTxt.current.textContent !== t) { peakTxt.current.textContent = t; peakTxt.current.classList.toggle('hot', max > 0); } }
      raf = on || level[0] > LOW || hold[0] > LOW || hold[1] > LOW ? requestAnimationFrame(draw) : 0;
    };
    const wake = () => { last = performance.now(); if (!raf) raf = requestAnimationFrame(draw); };
    wake();
    const unsub = useStore.subscribe((s, p) => { if (s.playing !== p.playing) { if (s.playing) max = -Infinity; wake(); } });
    const ro = new ResizeObserver(wake); ro.observe(c);
    return () => { cancelAnimationFrame(raf); raf = -1; unsub(); ro.disconnect(); };
  }, []);

  // ---- whole-video loudness: measured again by itself a moment after the sound changes (never while playing)
  const dur = projectDuration(project);
  const jobs = useRef(0);
  const check = async (p: Project, sig: string) => {
    const n = ++jobs.current;
    setBusy(true);
    try { const r = await measureProject(p); if (n === jobs.current) setRes({ sig, r }); }
    catch { if (n === jobs.current) setRes(null); }
    finally { if (n === jobs.current) setBusy(false); }
  };
  const auto = dur > 0 && (dur <= 180 || open); // long raw footage is only measured when the panel is open
  useEffect(() => {
    if (!bridge || playing || tx || !auto) return;
    const id = setTimeout(() => { const sig = signature(project); if (sig !== res?.sig) void check(project, sig); }, 1200);
    return () => clearTimeout(id);
  }, [project, playing, tx, auto]);

  const r = dur > 0 ? res?.r : undefined;
  const v = r && verdict(r);
  const fps = project.fps;
  const jump = (t: number) => useStore.getState().setTime(t);
  const picked = open ? soundClips(project, selection).length : 0;
  const run = (fn: () => Promise<void>) => { useStore.getState().setPlaying(false); void fn(); };
  return (
    <div className="vbar">
      <div className="vb-peak" ref={peakTxt} title="Loudest moment since you pressed play (dB). Red: over 0, the limiter has to push it down">–</div>
      <canvas ref={canvas} title="Live volume, left and right. A voice should move inside the green band (-12 to -3)" />
      <button className={`vb-lufs ${v?.cls ?? 'off'}${open ? ' on' : ''}`} onClick={() => setOpen(!open)} title="Loudness of the whole video. Click for details">
        <b>{busy && !r ? '…' : r && r.i > -69 ? r.i.toFixed(0) : '–'}</b><span>LUFS</span>
      </button>
      {open && (
        <div className="vb-panel">
          <div className="vb-head"><b>Volume check</b><span className="grow" /><button className="ghost icon" onClick={() => setOpen(false)} title="Close"><Icon name="close" size={13} /></button></div>
          {!r ? <p className="hint">{busy ? 'Measuring the whole video…' : dur > 0 ? 'Waiting to measure…' : 'Add a clip with sound first.'}</p> : (
            <>
              <div className={`vb-big ${v!.cls}`}><b>{r.i > -69 ? r.i.toFixed(1) : '–'}</b> LUFS<span>{busy ? 'Measuring…' : v!.text}</span></div>
              <div className="vb-row"><span>Target</span><b>{TARGET} LUFS, peaks under -1 dB</b></div>
              <div className="vb-row"><span>Loudest peak</span><b>{r.peak > -90 ? `${r.peak.toFixed(1)} dB` : '–'}</b></div>
              {r.low && r.high && (
                <>
                  <div className="vb-row"><span>Evenness</span><b>{r.high.v - r.low.v <= 8 ? 'Even' : 'Uneven'} ({(r.high.v - r.low.v).toFixed(0)} dB apart)</b></div>
                  <div className="vb-row"><span>Quietest part</span><button className="link" onClick={() => jump(r.low!.t)}>{fmtTime(r.low.t, fps)} ({r.low.v.toFixed(0)})</button></div>
                  <div className="vb-row"><span>Loudest part</span><button className="link" onClick={() => jump(r.high!.t)}>{fmtTime(r.high.t, fps)} ({r.high.v.toFixed(0)})</button></div>
                </>
              )}
            </>
          )}
          <button className="primary" disabled={!r || r.i <= -69} onClick={() => run(levelProject)}>Set whole video to {TARGET}</button>
          <button disabled={!picked} onClick={() => run(evenClips)} title="Every selected clip gets the same loudness">{picked ? `Make ${picked} selected clip${picked > 1 ? 's' : ''} even` : 'Make clips even (select voice clips)'}</button>
        </div>
      )}
    </div>
  );
}
