import { useEffect, useState } from 'react';
import { useStore } from '../model/store';
import { FONTS, defaultAdjust, defaultChroma, defaultTransform } from '../model/defaults';
import { findSeg, material, maxDuration, srcLength } from '../model/ops';
import { BLEND_MODES } from '../model/types';
import type { AnimType, KeyProp, Segment, TextStyle } from '../model/types';
import { keyValue } from '../engine/animate';
import { Color, Section, Select, Slider, Toggle, edit } from './controls';
import { fixBalance, cleanVoiceClips, cleanvoiceOpts, saveCleanvoiceOpts, uncleanVoiceClips, enhanceVoice, renameProject, stabilizeClips, unstabilizeClips, setTransformProp, toggleKeyframe, toggleKeyframeProp, makeRoom, withOwnSound } from './actions';
import { Icon } from './Icon';
import { MaskPanel } from './MaskPanel';
import { SpeedCurveEditor } from './SpeedCurve';
import { SHORTCUTS } from './shortcuts';
import { bridge, type CleanvoiceOpts } from '../api';

const ANIMS: AnimType[] = ['none', 'fade', 'zoomIn', 'zoomOut', 'slideUp', 'slideDown', 'slideLeft', 'slideRight', 'pop', 'spin', 'typewriter'];
const ASPECTS: { label: string; w: number; h: number }[] = [
  { label: '9:16 Reels / Shorts', w: 1080, h: 1920 }, { label: '16:9 YouTube', w: 1920, h: 1080 }, { label: '1:1 Square', w: 1080, h: 1080 },
  { label: '4:5 Portrait post', w: 1080, h: 1350 }, { label: '4:3', w: 1440, h: 1080 }, { label: '21:9 Cinema', w: 2520, h: 1080 },
];

export function Inspector() {
  const selection = useStore((s) => s.selection);
  const project = useStore((s) => s.project);
  // several clips selected (like CapCut): the panel shows one of them, preferring video, and every change
  // goes to all the selected clips it fits (scale, position, opacity, adjustment, volume, speed…)
  const segs = selection.map((id) => findSeg(project, id)?.seg).filter(Boolean) as Segment[];
  const rank = (s: Segment) => ['video', 'image', 'text', 'audio'].indexOf(s.kind);
  const primary = [...segs].sort((a, b) => rank(a) - rank(b))[0];
  if (!primary) return <ProjectSettings />;
  return <SegmentInspector key={`${primary.id}:${segs.length}`} seg={primary} />;
}

function ProjectSettings() {
  const project = useStore((s) => s.project);
  const sel = useStore((s) => s.selection);
  const filePath = useStore((s) => s.filePath);
  const assets = useStore((s) => s.assets);
  const aspect = ASPECTS.find((a) => a.w === project.width && a.h === project.height)?.label ?? 'Custom';
  const proxies = project.materials.filter((m) => assets[m.id]?.proxyState);
  const making = proxies.filter((m) => assets[m.id]?.proxyState === 'making').length;
  return (
    <section className="panel inspector">
      <div className="insp-tabs single"><span className="on">Details</span></div>
      <div className="insp-body">
        {sel.length > 1 && <p className="hint">{sel.length} clips selected.</p>}
        <div className="details">
          <label>Name</label><input key={project.name} defaultValue={project.name} title="Rename the project (renames its file too)" onBlur={(e) => void renameProject(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
          <label>Saved</label><span className="path" title={filePath ?? ''}>{filePath ?? 'Not saved yet (Ctrl+S)'}</span>
          <label>Ratio</label>
          <select value={aspect} onChange={(e) => { const a = ASPECTS.find((x) => x.label === e.target.value); if (a) edit((p) => { p.width = a.w; p.height = a.h; }); }}>
            {[...ASPECTS.map((a) => a.label), 'Custom'].map((o) => <option key={o}>{o}</option>)}
          </select>
          <label>Resolution</label><span>{project.width} × {project.height}</span>
          <label>Frame rate</label>
          <select value={project.fps} onChange={(e) => edit((p) => { p.fps = parseInt(e.target.value); })}>{[24, 25, 30, 50, 60].map((f) => <option key={f} value={f}>{f}.00fps</option>)}</select>
          <label>Background</label><input type="color" value={project.background} onChange={(e) => edit((p) => { p.background = e.target.value; })} />
          <label>Proxy</label><span>{!proxies.length ? 'Not needed' : making ? `Making ${making} preview cop${making > 1 ? 'ies' : 'y'}…` : 'On (smooth preview)'}</span>
        </div>
        <Shortcuts />
      </div>
    </section>
  );
}

function Shortcuts() {
  const common = ['Space', 'Ctrl+B', 'B', 'Del', 'V', 'Ctrl+Shift+S', 'Ctrl+G', 'Ctrl+R', 'I', 'O', 'P', 'N'];
  const all = SHORTCUTS.flatMap((g) => g.items);
  return (
    <Section title="Shortcuts" right={<button onClick={() => window.dispatchEvent(new Event('rs-keys'))}>All (?)</button>}>
      <div className="keys">
        {common.map((k) => all.find((x) => x[0] === k)).filter(Boolean).map((x) => <div key={x![0]}><kbd>{x![0]}</kbd><span>{x![1]}</span></div>)}
      </div>
    </Section>
  );
}

type Tab = 'text' | 'video' | 'audio' | 'speed' | 'animation' | 'adjust';

function SegmentInspector({ seg }: { seg: Segment }) {
  const project = useStore((s) => s.project);
  // while playing, refresh the panel a few times a second instead of every frame
  const time = useStore((s) => (s.playing ? Math.floor(s.time * 4) / 4 : s.time));
  const mat = material(project, seg.materialId);
  const visual = seg.kind !== 'audio';
  const hasSound = seg.kind === 'audio' || (seg.kind === 'video' && !!mat?.hasAudio);
  const tabs: { id: Tab; label: string }[] = [
    ...(seg.kind === 'text' ? [{ id: 'text' as Tab, label: 'Text' }] : []),
    ...(visual ? [{ id: 'video' as Tab, label: 'Video' }] : []),
    ...(hasSound ? [{ id: 'audio' as Tab, label: 'Audio' }] : []),
    ...(seg.kind === 'video' || seg.kind === 'audio' ? [{ id: 'speed' as Tab, label: 'Speed' }] : []),
    ...(visual ? [{ id: 'animation' as Tab, label: 'Animation' }] : []),
    ...(seg.kind === 'video' || seg.kind === 'image' ? [{ id: 'adjust' as Tab, label: 'Adjustment' }] : []),
  ];
  const req = useStore((s) => s.inspectorReq);
  const reqTab = (t: string): Tab => (t.startsWith('speed') ? 'speed' : t === 'key' ? 'video' : (t as Tab));
  const [tab, setTab] = useState<Tab>(req && tabs.some((t) => t.id === reqTab(req.tab)) ? reqTab(req.tab) : tabs[0].id);
  const [videoSub, setVideoSub] = useState<'basic' | 'cutout' | 'mask'>('basic');
  const active = tabs.some((t) => t.id === tab) ? tab : tabs[0].id;
  // Ctrl+R / Shift+B open the speed panel; the Adjustment library card opens Adjustment
  useEffect(() => {
    if (!req) return;
    const want = reqTab(req.tab);
    if (!tabs.some((t) => t.id === want)) { useStore.getState().notify(want === 'speed' ? 'This clip has no speed settings' : 'Not available for this clip'); return; }
    setTab(want);
    if (req.tab === 'speed-curve') setTimeout(() => document.getElementById('speed-curve')?.scrollIntoView({ block: 'nearest' }), 30);
  }, [req?.n]);
  const selection = useStore((s) => s.selection);
  const selCount = selection.length;
  // the selected clips a change on this tab applies to (this clip always included)
  const fits = (s: Segment) =>
    active === 'adjust' ? s.kind === 'video' || s.kind === 'image'
      : active === 'audio' ? s.kind === 'audio' || s.kind === 'video'
      : active === 'speed' ? s.kind === 'video' || s.kind === 'audio'
      : active === 'text' ? s.kind === 'text'
      : s.kind !== 'audio';
  const targets = [seg.id, ...selection.filter((id) => id !== seg.id && (() => { const f = findSeg(project, id); return !!f && fits(f.seg); })())];
  const multi = targets.length > 1;
  const set = (fn: (s: Segment, p: typeof project) => void) => edit((p) => { for (const id of targets) { const f = findSeg(p, id); if (f) fn(f.seg, p); } });
  const local = time - seg.start;
  const inside = local >= 0 && local <= seg.duration;
  const tv = (prop: KeyProp) => keyValue(seg, prop, Math.max(0, Math.min(seg.duration, local)));
  const setT = (prop: KeyProp, v: number) => edit((p) => { for (const id of targets) setTransformProp(p, id, prop, v, time); });
  const kf = (prop: KeyProp) => multi ? undefined : ({
    on: seg.keyframes.some((k) => k.prop === prop && Math.abs(k.t - local) < 0.5 / project.fps),
    disabled: !inside, onClick: () => toggleKeyframeProp(seg.id, prop),
  });
  /** new speed for every target clip, keeping the same part of each source */
  const setSpeed = (v: number) => edit((p) => {
    for (const id of targets) {
      const f = findSeg(p, id); if (!f) continue;
      const both = withOwnSound(p, f.seg); // its sound on a linked clip keeps the same speed
      for (const s of both) {
        const len = srcLength(s);
        s.speedCurve = undefined; s.curveName = undefined;
        s.speed = v; s.duration = Math.min(len / v, maxDuration(p, s));
      }
      for (const s of both) makeRoom(p, s.id);
    }
  });
  const hasKf = seg.keyframes.some((k) => Math.abs(k.t - local) < 0.5 / project.fps);
  const db = (v: number) => (v <= 0.0001 ? -60 : 20 * Math.log10(v));

  const transform = (
    <>
      <Section title="Position & Size" onReset={() => set((s) => { s.transform = defaultTransform(); s.keyframes = []; })} right={
        multi ? undefined : <button className={`kf-btn${hasKf ? ' on' : ''}`} disabled={!inside} title="Keyframe all at playhead (Shift+K)" onClick={() => toggleKeyframe(seg.id)}>◆</button>
      }>
        <Slider label="Scale" unit="%" value={tv('scale') * 100} min={5} max={500} step={1} reset={100} onChange={(v) => setT('scale', v / 100)} kf={kf('scale')} />
        <Slider label="Position X" value={tv('x') * project.width} min={-project.width} max={project.width} step={1} reset={0} onChange={(v) => setT('x', v / project.width)} kf={kf('x')} />
        <Slider label="Position Y" value={-tv('y') * project.height} min={-project.height} max={project.height} step={1} reset={0} onChange={(v) => setT('y', -v / project.height)} kf={kf('y')} />
        <Slider label="Rotate" unit="°" value={tv('rotation')} min={-180} max={180} step={1} reset={0} onChange={(v) => setT('rotation', v)} kf={kf('rotation')} />
        <div className="align-row">
          <button title="Align left" onClick={() => setT('x', -0.5 + tv('scale') * 0.5 * (seg.kind === 'text' ? 0.5 : 1))}>⇤</button>
          <button title="Centre horizontally" onClick={() => setT('x', 0)}>↔</button>
          <button title="Align right" onClick={() => setT('x', 0.5 - tv('scale') * 0.5 * (seg.kind === 'text' ? 0.5 : 1))}>⇥</button>
          <button title="Centre vertically" onClick={() => setT('y', 0)}>↕</button>
          <button title="Flip horizontally" onClick={() => { const v = !seg.flipH; set((s) => { s.flipH = v; }); }}>⇋</button>
          <button title="Flip vertically" onClick={() => { const v = !seg.flipV; set((s) => { s.flipV = v; }); }}>⇵</button>
          {seg.kind !== 'text' && <button title="Fill the frame" onClick={() => set((s, p) => { const m = material(p, s.materialId); s.transform.scale = s.kind === 'text' ? s.transform.scale : fillScale(p.width, p.height, m?.width ?? 1, m?.height ?? 1); s.transform.x = 0; s.transform.y = 0; })}>Fill</button>}
          {seg.kind !== 'text' && <button title="Fit inside the frame" onClick={() => set((s) => { s.transform.scale = 1; s.transform.x = 0; s.transform.y = 0; })}>Fit</button>}
        </div>
        {!multi && seg.keyframes.length > 0 && <p className="hint">This clip has keyframes: changes are saved at the playhead.</p>}
      </Section>
      <Section title="Blend" onReset={() => set((s) => { s.blend = 'normal'; s.transform.opacity = 1; })}>
        <Select label="Mode" value={seg.blend} options={BLEND_MODES} onChange={(v) => set((s) => { s.blend = v; })} />
        <Slider label="Opacity" unit="%" value={tv('opacity') * 100} min={0} max={100} step={1} reset={100} onChange={(v) => setT('opacity', v / 100)} kf={kf('opacity')} />
      </Section>
      {seg.kind === 'video' && (
        <Section title="Stabilize">
          <div className="seg-btns stab-btns">
            {(['low', 'medium', 'high'] as const).map((l) => (
              <button key={l} className={seg.stab?.level === l ? 'on' : ''} onClick={() => void stabilizeClips(l)} title={`Stabilize ${l === 'low' ? '(light, keeps natural movement)' : l === 'high' ? '(strongest, zooms in more)' : '(balanced)'}`}>{l[0].toUpperCase() + l.slice(1)}</button>
            ))}
            {seg.stab && <button onClick={() => unstabilizeClips()} title="Back to the original footage">Off</button>}
          </div>
          <p className="hint">{seg.stab ? `Stabilized (${seg.stab.level}). Pick another level to redo it from the original, or Off to remove it.` : 'Smooths camera shake. It zooms in a little to hide the moving edges. Trim the clip first: only the part you use (plus 2 s each side) is processed.'}{selCount > 1 ? ` Applies to all ${selCount} selected clips.` : ''}</p>
        </Section>
      )}
      {(seg.kind === 'video' || seg.kind === 'image') && seg.transitionIn.type !== 'none' && (
        <Section title={`Transition in: ${seg.transitionIn.type}`}>
          <Slider label="Duration" unit="s" value={seg.transitionIn.duration} min={0.1} max={2} step={0.05} onChange={(v) => set((s) => { s.transitionIn.duration = v; })} />
        </Section>
      )}
      {seg.kind === 'image' && (
        <Section title="Duration">
          <Slider label="Seconds" unit="s" value={seg.duration} min={0.2} max={60} step={0.1} onChange={(v) => set((s, p) => { s.duration = v; makeRoom(p, s.id); })} />
        </Section>
      )}
    </>
  );

  const ADJ_GROUPS: { title: string; keys: (keyof Segment['adjust'])[] }[] = [
    { title: 'Color', keys: ['temperature', 'tint', 'saturation', 'vibrance'] },
    { title: 'Lightness', keys: ['exposure', 'brightness', 'contrast', 'highlights', 'shadows', 'whites', 'blacks'] },
    { title: 'Effects', keys: ['sharpen', 'grain', 'fade', 'vignette'] },
  ];
  const ADJ_LABEL: Record<string, string> = { temperature: 'Temp', grain: 'Particles', highlights: 'Highlight', shadows: 'Shadow' };

  return (
    <section className="panel inspector">
      <div className="insp-tabs">{tabs.map((t) => <button key={t.id} className={active === t.id ? 'on' : ''} onClick={() => setTab(t.id)}>{t.label}</button>)}</div>
      <div className="insp-body">
        {selCount > 1 && (
          <div className="multi-note">
            <b>{targets.length} clip{targets.length > 1 ? 's' : ''}</b> {multi ? 'change together' : 'changes'} on this tab
            {selCount > targets.length && <span> ({selCount - targets.length} other selected clip{selCount - targets.length > 1 ? 's' : ''} {selCount - targets.length > 1 ? "don't" : "doesn't"} have these settings)</span>}.
            {multi && <span> Values shown are from the first clip; keyframes are per clip.</span>}
          </div>
        )}
        {active === 'text' && seg.text && <TextEditor seg={seg} set={set} />}

        {active === 'video' && (
          <>
            {seg.kind !== 'text' && (
              <div className="seg-tabs">
                <button className={videoSub === 'basic' ? 'on' : ''} onClick={() => setVideoSub('basic')}>Basic</button>
                <button className={videoSub === 'cutout' ? 'on' : ''} onClick={() => setVideoSub('cutout')}>Cutout</button>
                <button className={videoSub === 'mask' ? 'on' : ''} onClick={() => setVideoSub('mask')}>Mask</button>
              </div>
            )}
            {(videoSub === 'basic' || seg.kind === 'text') && transform}
            {videoSub === 'mask' && seg.kind !== 'text' && <MaskPanel seg={seg} set={set} />}
            {videoSub === 'cutout' && seg.kind !== 'text' && (
              <Section title="Chroma key" onReset={() => set((s) => { s.chroma = defaultChroma(); })}>
                <Toggle label="Remove a colour" value={seg.chroma.enabled} onChange={(v) => set((s) => { s.chroma.enabled = v; })} />
                <Color label="Colour" value={rgbHex(seg.chroma.color)} onChange={(v) => set((s) => { s.chroma.color = hexRgb(v); })} />
                <div className="row btns">
                  <button onClick={() => set((s) => { s.chroma.color = [0, 1, 0]; s.chroma.enabled = true; })}>Green screen</button>
                  <button onClick={() => set((s) => { s.chroma.color = [0, 0.28, 1]; s.chroma.enabled = true; })}>Blue screen</button>
                </div>
                <Slider label="Strength" value={seg.chroma.intensity} min={0} max={1} reset={0.5} onChange={(v) => set((s) => { s.chroma.intensity = v; })} />
                <Slider label="Shadow" value={seg.chroma.shadow} min={0} max={1} reset={0} onChange={(v) => set((s) => { s.chroma.shadow = v; })} />
                <Slider label="Spill" value={seg.chroma.spill} min={0} max={1} reset={0.5} onChange={(v) => set((s) => { s.chroma.spill = v; })} />
              </Section>
            )}
          </>
        )}

        {active === 'animation' && (
          <Section title="Animation" onReset={() => set((s) => { s.animIn.type = 'none'; s.animOut.type = 'none'; })}>
            <Select label="In" value={seg.animIn.type} options={ANIMS} onChange={(v) => set((s) => { s.animIn.type = v; })} />
            {seg.animIn.type !== 'none' && <Slider label="In length" unit="s" value={seg.animIn.duration} min={0.1} max={Math.max(0.2, seg.duration / 2)} step={0.05} onChange={(v) => set((s) => { s.animIn.duration = v; })} />}
            <Select label="Out" value={seg.animOut.type} options={ANIMS} onChange={(v) => set((s) => { s.animOut.type = v; })} />
            {seg.animOut.type !== 'none' && <Slider label="Out length" unit="s" value={seg.animOut.duration} min={0.1} max={Math.max(0.2, seg.duration / 2)} step={0.05} onChange={(v) => set((s) => { s.animOut.duration = v; })} />}
          </Section>
        )}

        {active === 'adjust' && (
          <>
            <div className="seg-tabs"><button className="on">Basic</button></div>
            <Section title="Adjustment" onReset={() => set((s) => { s.adjust = defaultAdjust(); })}>
              {ADJ_GROUPS.map((g) => (
                <div key={g.title}>
                  <div className="sub-title">{g.title}</div>
                  {g.keys.map((k) => (
                    <Slider key={k} label={ADJ_LABEL[k] ?? k[0].toUpperCase() + k.slice(1)} value={Math.round(seg.adjust[k] * 50)} min={k === 'sharpen' || k === 'grain' || k === 'fade' ? 0 : -50} max={50} step={1} reset={0}
                      onChange={(v) => set((s) => { s.adjust[k] = v / 50; })} />
                  ))}
                </div>
              ))}
            </Section>
            <div className="insp-foot"><button onClick={() => edit((p) => { for (const t of p.tracks) for (const g of t.segments) if (g.kind === 'video' || g.kind === 'image') g.adjust = { ...seg.adjust }; })}>Apply to all</button></div>
          </>
        )}

        {active === 'audio' && (
          <>
          <Section title="Basic" onReset={() => set((s) => { s.volume = 1; s.fadeIn = 0; s.fadeOut = 0; s.muted = false; })}>
            <Slider label="Volume" unit="dB" value={Math.round(db(seg.volume) * 10) / 10} min={-60} max={20} step={0.1} reset={0} onChange={(v) => set((s) => { s.volume = v <= -60 ? 0 : Math.pow(10, Math.min(20, v) / 20); })} />
            <Slider label="Fade-in" unit="s" value={seg.fadeIn} min={0} max={Math.min(10, seg.duration)} step={0.1} reset={0} onChange={(v) => set((s) => { s.fadeIn = v; })} />
            <Slider label="Fade-out" unit="s" value={seg.fadeOut} min={0} max={Math.min(10, seg.duration)} step={0.1} reset={0} onChange={(v) => set((s) => { s.fadeOut = v; })} />
            <Toggle label="Mute clip" value={seg.muted} onChange={(v) => set((s) => { s.muted = v; })} />
            {seg.linkedAudioId && <p className="hint">This clip's sound is on its own audio clip (Ctrl+Shift+S puts it back).</p>}
            <p className="hint">Preview plays up to 0 dB; export uses the full value.</p>
          </Section>
          <Section title="Left / right balance" onReset={() => set((s) => { s.channels = undefined; })}>
            <button className="primary wide" onClick={() => void fixBalance(targets)}>Fix left/right balance</button>
            <Select label="Sides" value={seg.channels ?? 'off'} options={[{ value: 'off', label: 'As recorded' }, { value: 'mix', label: 'Same on both sides' }, { value: 'left', label: 'Left side on both' }, { value: 'right', label: 'Right side on both' }]}
              onChange={(v) => set((s) => { s.channels = v === 'off' ? undefined : v; })} />
            <p className="hint">For sound that is louder in one ear. The button measures both sides and picks the fix; export uses it too.</p>
          </Section>
          {!multi && <Section title="Enhance voice">
            <button className="primary wide" onClick={() => void enhanceVoice(seg.id)}><Icon name="sparkle" size={15} /> Enhance with Adobe Podcast</button>
            <p className="hint">Opens Adobe Podcast Enhance (free, needs an Adobe account) inside Reel Studio. Sign in with your Adobe <b>email</b> (Google blocks its sign-in inside apps), click <b>Upload</b> and this clip's sound is filled in for you. Then click <b>Download</b>: the clean voice replaces this sound on the timeline (Ctrl+Z to undo).</p>
            <button className="ghost wide" onClick={() => void enhanceVoice(seg.id, true)}>Use my browser instead (Google sign-in)</button>
          </Section>}
          <CleanvoicePanel seg={seg} ids={targets} />
          </>
        )}

        {active === 'speed' && (
          <>
            <Section title="Normal speed">
              <Slider label="Speed" unit="x" value={seg.speed} min={0.1} max={10} step={0.05} reset={1} onChange={setSpeed} />
              <div className="row btns">{[0.5, 1, 1.5, 2, 3].map((v) => (
                <button key={v} onClick={() => setSpeed(v)}>{v}x</button>
              ))}</div>
              <p className="hint">Changing speed keeps the same part of the source and changes its length on the timeline.</p>
            </Section>
            {!multi && (
              <Section title="Curve speed">
                <SpeedCurveEditor seg={seg} />
              </Section>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function TextEditor({ seg, set }: { seg: Segment; set: (fn: (s: Segment) => void) => void }) {
  const t = seg.text!;
  const st = (fn: (x: TextStyle) => void) => set((s) => fn(s.text!));
  return (
    <>
      <Section title="Content">
        <textarea rows={3} value={t.text} onChange={(e) => st((x) => { x.text = e.target.value; })} />
        {seg.words && <p className="hint">Caption with word timing. Editing the text keeps the timing if the word count stays the same.</p>}
      </Section>
      <Section title="Font">
        <Select label="Font" value={t.font} options={FONTS} onChange={(v) => st((x) => { x.font = v; })} />
        <Slider label="Size" value={t.size} min={12} max={300} step={1} onChange={(v) => st((x) => { x.size = v; })} />
        <Color label="Colour" value={t.color} onChange={(v) => st((x) => { x.color = v; })} />
        <div className="row btns">
          <button className={t.bold ? 'on' : ''} onClick={() => st((x) => { x.bold = !x.bold; })}><b>B</b></button>
          <button className={t.italic ? 'on' : ''} onClick={() => st((x) => { x.italic = !x.italic; })}><i>I</i></button>
          <button className={t.uppercase ? 'on' : ''} onClick={() => st((x) => { x.uppercase = !x.uppercase; })}>AA</button>
          {(['left', 'center', 'right'] as const).map((a) => <button key={a} className={t.align === a ? 'on' : ''} onClick={() => st((x) => { x.align = a; })}>{a === 'left' ? '⇤' : a === 'center' ? '↔' : '⇥'}</button>)}
        </div>
        <Slider label="Line height" value={t.lineHeight} min={0.7} max={2.5} onChange={(v) => st((x) => { x.lineHeight = v; })} />
        <Slider label="Letter space" value={t.letterSpacing} min={-10} max={40} step={0.5} onChange={(v) => st((x) => { x.letterSpacing = v; })} />
        <Slider label="Max width" value={t.maxWidth} min={0.2} max={1} onChange={(v) => st((x) => { x.maxWidth = v; })} />
      </Section>
      <Section title="Stroke">
        <Color label="Colour" value={t.strokeColor} onChange={(v) => st((x) => { x.strokeColor = v; })} />
        <Slider label="Width" value={t.strokeWidth} min={0} max={30} step={0.5} onChange={(v) => st((x) => { x.strokeWidth = v; })} />
      </Section>
      <Section title="Background">
        <Color label="Colour" value={t.bgColor} onChange={(v) => st((x) => { x.bgColor = v; })} />
        <Slider label="Opacity" value={t.bgOpacity} min={0} max={1} onChange={(v) => st((x) => { x.bgOpacity = v; })} />
        <Slider label="Padding" value={t.bgPadding} min={0} max={80} step={1} onChange={(v) => st((x) => { x.bgPadding = v; })} />
        <Slider label="Corners" value={t.bgRadius} min={0} max={60} step={1} onChange={(v) => st((x) => { x.bgRadius = v; })} />
      </Section>
      <Section title="Shadow / glow">
        <Toggle label="On" value={t.shadow} onChange={(v) => st((x) => { x.shadow = v; })} />
      </Section>
      {seg.words && (
        <Section title="Word highlight">
          <Select label="Style" value={t.highlightMode} options={['none', 'color', 'box', 'scale']} onChange={(v) => st((x) => { x.highlightMode = v; })} />
          <Color label="Colour" value={t.highlightColor} onChange={(v) => st((x) => { x.highlightColor = v; })} />
          <ApplyToAllCaptions seg={seg} />
        </Section>
      )}
    </>
  );
}

function ApplyToAllCaptions({ seg }: { seg: Segment }) {
  return (
    <div className="row btns">
      <button onClick={() => edit((p) => {
        const f = findSeg(p, seg.id); if (!f) return;
        for (const s of f.track.segments) if (s.text && s.id !== seg.id) {
          const text = s.text.text;
          s.text = { ...structuredClone(f.seg.text!), text };
          s.transform = { ...f.seg.transform };
          s.animIn = { ...f.seg.animIn }; s.animOut = { ...f.seg.animOut };
        }
      })}>Apply style to all captions</button>
    </div>
  );
}

const fillScale = (cw: number, ch: number, w: number, h: number) => Math.max(cw / w, ch / h) / Math.min(cw / w, ch / h);
const rgbHex = (c: [number, number, number]) => '#' + c.map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('');
const hexRgb = (h: string): [number, number, number] => { const n = parseInt(h.slice(1), 16); return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; };

/** Cleanvoice AI: the user's API key (kept on this computer only), the clean-up options and the buttons. */
function CleanvoicePanel({ seg, ids }: { seg: Segment; ids: string[] }) {
  const project = useStore((s) => s.project);
  const [key, setKey] = useState<string | null | undefined>(undefined); // masked key, null = none
  const [editKey, setEditKey] = useState(false);
  const [o, setO] = useState<CleanvoiceOpts>(cleanvoiceOpts);
  useEffect(() => { void bridge?.cleanvoiceKey().then(setKey); }, []);
  const opt = (k: keyof CleanvoiceOpts, v: boolean) => { const n = { ...o, [k]: v }; setO(n); saveCleanvoiceOpts(n); };
  const audio = ids.map((id) => findSeg(project, id)?.seg).filter((s) => s?.kind === 'audio') as Segment[];
  const cleaned = audio.filter((s) => s.cleaned).length;
  const saveKey = async (v: string) => { const k = v.trim(); setEditKey(false); if (!k) return; await bridge?.cleanvoiceSetKey(k); setKey(await bridge!.cleanvoiceKey()); };
  return (
    <Section title="Cleanvoice AI">
      <div className="cv-key">
        {editKey || key === null ? (
          <input type="password" autoFocus={editKey} placeholder="Paste your Cleanvoice API key" onBlur={(e) => void saveKey(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') setEditKey(false); }} />
        ) : <><span>API key {key ?? '…'} <b className="ok">saved</b></span><button className="ghost" onClick={() => setEditKey(true)}>Change</button></>}
      </div>
      <Toggle label="Remove background noise" value={o.remove_noise} onChange={(v) => opt('remove_noise', v)} />
      <Toggle label="Studio sound (removes room echo)" value={o.studio_sound} onChange={(v) => opt('studio_sound', v)} />
      <Toggle label="Remove mouth clicks" value={o.mouth_sounds} onChange={(v) => opt('mouth_sounds', v)} />
      <Toggle label="Soften breaths" value={o.breath} onChange={(v) => opt('breath', v)} />
      <Toggle label="Even out loudness" value={o.normalize} onChange={(v) => opt('normalize', v)} />
      {seg.kind !== 'audio' ? <p className="hint">Works on voice (audio) clips. For a video's own sound, right-click it → Extract audio first.</p> : (
        <div className="seg-btns">
          <button className="primary" disabled={!key} onClick={() => void cleanVoiceClips(audio.map((s) => s.id), o)}>Clean {audio.length > 1 ? `${audio.length} clips` : 'voice'}</button>
          {cleaned > 0 && <button onClick={() => uncleanVoiceClips(audio.map((s) => s.id))}>Original</button>}
        </div>
      )}
      <p className="hint">Uploads the sound to Cleanvoice (uses your Cleanvoice minutes) and puts the clean voice back on the same clips. Nothing is cut out, so the voice stays in sync with the video. Clips from the same recording are cleaned in one go. Ctrl+Z to undo.{cleaned ? ` ${cleaned} of these clips ${cleaned === 1 ? 'is' : 'are'} already cleaned.` : ''}</p>
    </Section>
  );
}
