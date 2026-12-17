import { useEffect, useMemo } from 'react';
import { useStore } from '../model/store';
import { ensureProxy, ensureSharp, wantsProxy, wantsSharp } from '../api';
import { segEnd } from '../model/ops';
import type { Material, MaterialAssets, Project } from '../model/types';

type State = 'ok' | 'work' | 'bad';
const RANK: Record<State, number> = { ok: 0, work: 1, bad: 2 };
const LABEL: Record<State, string> = {
  ok: 'Ready: plays smoothly',
  work: 'Getting ready: a preview copy is being made. You can keep editing',
  bad: 'Not ready: plays from the big original file and may stutter (click to make a preview copy)',
};

/** How ready one clip's file is for smooth playback. */
function stateOf(m: Material | undefined, a: MaterialAssets | undefined, best: boolean): State {
  if (!m || m.kind !== 'video') return 'ok';
  if (best) { // full-HD files play as they are; bigger ones from their sharp copy
    if (!wantsSharp(m) || a?.sharp) return 'ok';
    return a?.sharpState === 'failed' ? 'bad' : 'work';
  }
  if (!wantsProxy(m)) return 'ok';
  if (a?.proxy && a.proxyState === 'ready') return 'ok';
  if (a?.proxyState === 'making' || a?.proxyState === 'checking') return 'work';
  return 'bad';
}

/** Parts of the timeline with their worst state, for everything that is seen at that moment. */
function spans(p: Project, assets: Record<string, MaterialAssets>, best: boolean) {
  const items: { t0: number; t1: number; s: State; mats: Material[] }[] = [];
  for (const t of p.tracks) {
    if (t.hidden || t.kind === 'audio') continue;
    for (const sg of t.segments) {
      if (sg.disabled || (sg.kind !== 'video' && sg.kind !== 'image')) continue;
      const m = p.materials.find((x) => x.id === sg.materialId);
      items.push({ t0: sg.start, t1: segEnd(sg), s: stateOf(m, m && assets[m.id], best), mats: m ? [m] : [] });
    }
  }
  const cuts = [...new Set(items.flatMap((x) => [x.t0, x.t1]))].sort((a, b) => a - b);
  const out: { t0: number; t1: number; s: State; mats: Material[] }[] = [];
  for (let i = 0; i + 1 < cuts.length; i++) {
    const a = cuts[i], b = cuts[i + 1], mid = (a + b) / 2;
    const here = items.filter((x) => x.t0 <= mid && x.t1 > mid);
    if (!here.length) continue;
    const s = here.reduce<State>((w, x) => (RANK[x.s] > RANK[w] ? x.s : w), 'ok');
    const mats = here.filter((x) => x.s !== 'ok').flatMap((x) => x.mats);
    const last = out.at(-1);
    if (last && last.s === s && Math.abs(last.t1 - a) < 1e-6) { last.t1 = b; last.mats.push(...mats); }
    else out.push({ t0: a, t1: b, s, mats });
  }
  return out;
}

/** Thin bar under the ruler: green = plays smoothly, yellow = being prepared, red = not prepared. */
export function RenderBar({ pps }: { pps: number }) {
  const p = useStore((s) => s.project);
  const assets = useStore((s) => s.assets);
  const best = useStore((s) => s.previewQuality === 'best');
  const list = useMemo(() => spans(p, assets, best), [p, assets, best]);
  // Best quality: prepare the big clips on the timeline by themselves, in the order they are seen
  useEffect(() => {
    if (!best) return;
    const used = list.flatMap((x) => (x.s === 'work' ? x.mats : []));
    for (const m of new Set(used)) ensureSharp(m);
  }, [best, list]);
  const fix = (mats: Material[]) => {
    if (best) { for (const m of new Set(mats)) { useStore.getState().setAssets(m.id, { sharpState: undefined }); ensureSharp(m); } return; }
    for (const m of new Set(mats)) {
      const a = useStore.getState().assets[m.id];
      if (a?.proxyState === 'failed') useStore.getState().setAssets(m.id, { proxyState: undefined });
      void ensureProxy(m);
    }
  };
  return (
    <div className="render-bar">
      {list.map((x) => (
        <div key={`${x.t0}-${x.s}`} className={`rb-${x.s}`} style={{ left: x.t0 * pps, width: Math.max(1, (x.t1 - x.t0) * pps) }} title={LABEL[x.s]}
          onPointerDown={(e) => { if (x.s === 'bad') { e.stopPropagation(); fix(x.mats); } }} />
      ))}
    </div>
  );
}
