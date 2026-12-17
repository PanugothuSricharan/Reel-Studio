import { pool } from '../engine/mediaPool';
import { bridge, fileUrl, materialFromPath, rebuildAssets, type CleanvoiceOpts, type SfxItem, type SfxOpts } from '../api';
import { useStore } from '../model/store';
import { defaultTextStyle, newProject, newSegment, newTrack, uid } from '../model/defaults';
import { cutPoints, orderTracks, srcOffset, findSeg, mainTrack, material, placeSegment, projectDuration, removeSegment, segEnd, segmentAt, segmentFromMaterial, settleClips, splitLinked, sortTrack, srcLength } from '../model/ops';
import { exportVideo } from '../engine/exporter';
import type { Adjust, CompoundInfo, KeyProp, Material, Project, Segment, TextStyle, Track, TransitionType } from '../model/types';
import { KEY_PROPS } from '../model/types';
import { MAX_VOLUME, keyValue } from '../engine/animate';

const S = () => useStore.getState();

export function splitSelected() {
  const st = S();
  const t = st.time;
  let ids = st.selection;
  // nothing selected: split whatever is under the playhead on unlocked tracks
  if (!ids.length) ids = st.project.tracks.filter((tr) => !tr.locked).map((tr) => segmentAt(tr, t)?.id).filter(Boolean) as string[];
  if (!ids.length) return;
  let created: string[] = [];
  st.update((p) => { created = splitLinked(p, ids, t, st.linkage); });
  if (created.length) st.select(created);
}

export function deleteSelected(ripple: boolean) {
  const st = S();
  if (!st.selection.length) return;
  // with linkage on, a video's own sound clip (extracted / voice) goes with it
  const ids = new Set(st.selection);
  if (st.linkage) for (const id of st.selection) { const f = findSeg(st.project, id); if (f?.seg.linkedAudioId) ids.add(f.seg.linkedAudioId); }
  st.update((p) => rippleRemove(p, [...ids], ripple));
  st.select([]);
}

/**
 * Remove clips (never their tracks). With ripple, each gap closes on the clip's own track and every clip
 * that moves takes its linked sound / video with it, so sync is kept. A removed clip's partner that is
 * removed too does not ripple its track a second time.
 */
export function rippleRemove(p: Project, ids: string[], ripple: boolean) {
  const gone = new Set(ids);
  const items = ids.map((id) => findSeg(p, id)).filter((f): f is NonNullable<typeof f> => !!f && !f.track.locked)
    .map((f) => ({ track: f.track, seg: f.seg }));
  for (const it of items) it.track.segments = it.track.segments.filter((s) => s.id !== it.seg.id);
  for (const t of p.tracks) for (const s of t.segments) {   // links to removed clips are dropped
    if (s.linkedAudioId && gone.has(s.linkedAudioId)) { s.linkedAudioId = undefined; }
    if (s.linkedVideoId && gone.has(s.linkedVideoId)) s.linkedVideoId = undefined;
  }
  if (!ripple) return;
  // a partner of another removed clip rides along with it: only the "leading" clip ripples
  const leaders = items.filter((it) => !(it.seg.linkedVideoId && gone.has(it.seg.linkedVideoId)))
    .sort((a, b) => b.seg.start - a.seg.start);
  for (const it of leaders) {
    shiftAfter(p, it.track, it.seg.start - 1e-6, -it.seg.duration);
  }
  p.tracks.forEach(sortTrack);
}

export function duplicateSelected() {
  const st = S();
  const src = new Set<string>();
  for (const id of withGroups(st.project, st.selection)) {
    const f = findSeg(st.project, id);
    if (!f || f.track.locked) continue;
    src.add(id);
    // a video and its linked sound are copied as a pair (the copy must not stay tied to the original's sound)
    if (st.linkage) for (const pid of [f.seg.linkedAudioId, f.seg.linkedVideoId]) if (pid && findSeg(st.project, pid)) src.add(pid);
  }
  if (!src.size) return;
  let ids: string[] = [];
  st.update((p) => {
    const segs = [...src].map((id) => findSeg(p, id)!.seg);
    ids = copyClips(p, [...src], Math.max(...segs.map(segEnd)) - Math.min(...segs.map((s) => s.start)));
    settleClips(p, new Set(ids));
  });
  st.select(ids);
}

/** Copies of clips on their own tracks, moved by `by` seconds. Links and groups between them are kept among the copies. */
export function copyClips(p: Project, src: string[], by: number): string[] {
  const idMap = new Map(src.map((id) => [id, uid()]));
  const groups = new Map<string, string>();
  for (const id of src) {
    const f = findSeg(p, id);
    if (!f) continue;
    const c = structuredClone(f.seg);
    c.id = idMap.get(id)!;
    c.start = f.seg.start + by;
    c.linkedAudioId = c.linkedAudioId && idMap.get(c.linkedAudioId);
    c.linkedVideoId = c.linkedVideoId && idMap.get(c.linkedVideoId);
    if (c.groupId) { if (!groups.has(c.groupId)) groups.set(c.groupId, uid()); c.groupId = groups.get(c.groupId); }
    if (!c.linkedAudioId && f.seg.linkedAudioId) c.muted = false; // its sound clip was not copied: play the clip's own sound
    f.track.segments.push(c);
    sortTrack(f.track);
  }
  return [...idMap.values()];
}

export function addMaterialToTimeline(materialId: string) {
  const st = S();
  let id = '';
  st.update((p) => {
    const m = p.materials.find((x) => x.id === materialId);
    if (!m) return;
    // video/image: append to the end of the main video track, like CapCut. audio: at the playhead.
    let start = st.time;
    if (m.kind !== 'audio') {
      const main = [...p.tracks].reverse().find((t) => t.kind === 'video');
      start = main && main.segments.length ? Math.max(...main.segments.map(segEnd)) : 0;
      const seg = segmentFromMaterial(m, start);
      if (main) { main.segments.push(seg); sortTrack(main); } else placeSegment(p, seg);
      id = seg.id;
      return;
    }
    const seg = segmentFromMaterial(m, start);
    placeSegment(p, seg);
    id = seg.id;
  });
  if (id) st.select([id]);
}

/** Add several materials one after another, in the given order, as one undo step.
 *  Videos and photos go to the end of the main track; audio to the end of the first audio track. */
export function addMaterialsInOrder(ids: string[]) {
  const st = S();
  if (!ids.length) { st.notify('Nothing to add'); return; }
  const added: string[] = [];
  st.update((p) => {
    for (const id of ids) {
      const m = p.materials.find((x) => x.id === id);
      if (!m) continue;
      if (m.kind === 'audio') {
        let t = p.tracks.find((x) => x.kind === 'audio');
        if (!t) { t = newTrack('audio', 'Audio 1'); p.tracks.push(t); }
        const seg = segmentFromMaterial(m, t.segments.length ? Math.max(...t.segments.map(segEnd)) : 0);
        t.segments.push(seg); sortTrack(t); added.push(seg.id);
      } else {
        const main = mainTrack(p);
        const seg = segmentFromMaterial(m, main && main.segments.length ? Math.max(...main.segments.map(segEnd)) : 0);
        if (main) { main.segments.push(seg); sortTrack(main); } else placeSegment(p, seg);
        added.push(seg.id);
      }
    }
  });
  st.select(added);
  st.notify(`Added ${added.length} clip${added.length === 1 ? '' : 's'} to the timeline in order`);
}

export function addText(style: Partial<TextStyle>, label = 'Text') {
  const st = S();
  const seg = newSegment('text', { start: st.time, duration: 3, name: label, text: { ...defaultTextStyle(label === 'Plain' ? 'Your text' : label), ...style } });
  st.update((p) => { placeSegment(p, seg); });
  st.select([seg.id]);
}

export function setTransition(type: TransitionType, duration = 0.5) {
  const st = S();
  const targets = st.selection.filter((id) => { const f = findSeg(st.project, id); return f && (f.seg.kind === 'video' || f.seg.kind === 'image'); });
  if (!targets.length) { st.notify('Select the clip that comes after the cut'); return; }
  st.update((p) => { for (const id of targets) { const f = findSeg(p, id)!; f.seg.transitionIn = { type, duration: Math.min(duration, f.seg.duration * 0.9) }; } });
}

export function applyLook(adjust: Partial<Adjust>) {
  const st = S();
  const targets = st.selection.filter((id) => { const f = findSeg(st.project, id); return f && f.seg.kind !== 'audio'; });
  if (!targets.length) { st.notify('Select a clip first'); return; }
  st.update((p) => { for (const id of targets) { const f = findSeg(p, id)!; for (const k of Object.keys(f.seg.adjust) as (keyof Adjust)[]) f.seg.adjust[k] = adjust[k] ?? 0; } });
}

/** Add (or remove) a keyframe for every transform property at the playhead. */
export function toggleKeyframe(segId: string) {
  const st = S();
  const f = findSeg(st.project, segId);
  if (!f) return;
  const local = st.time - f.seg.start;
  if (local < 0 || local > f.seg.duration) { st.notify('Move the playhead over the clip first'); return; }
  const tol = 0.5 / st.project.fps;
  st.update((p) => {
    const s = findSeg(p, segId)!.seg;
    const here = s.keyframes.filter((k) => Math.abs(k.t - local) < tol);
    if (here.length) s.keyframes = s.keyframes.filter((k) => !here.includes(k));
    else for (const prop of KEY_PROPS) s.keyframes.push({ t: local, prop, v: keyValue(s, prop, local), ease: 'ease' });
  });
}

/** Set a transform value; if the property is keyframed, write the keyframe at the playhead instead. */
export function setTransformProp(p: Project, segId: string, prop: KeyProp, v: number, time: number) {
  const f = findSeg(p, segId);
  if (!f) return;
  const s = f.seg;
  const local = time - s.start;
  const kfs = s.keyframes.filter((k) => k.prop === prop);
  if (!kfs.length) { s.transform[prop] = v; return; }
  const tol = 0.5 / p.fps;
  const hit = kfs.find((k) => Math.abs(k.t - local) < tol);
  if (hit) hit.v = v;
  else s.keyframes.push({ t: Math.max(0, Math.min(s.duration, local)), prop, v, ease: 'ease' });
}

// ---------- project files ----------
export async function saveProject(saveAs = false) {
  const st = S();
  if (st.filesMoving) return; // a rename is moving the folder (it saves by itself): writing now would bring the old folder back
  const json = JSON.stringify(st.project, null, 1);
  if (!bridge) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    a.download = `${st.project.name}.reelproj`;
    a.click();
    return;
  }
  const path = await bridge.saveProject(json, saveAs ? null : st.filePath);
  if (path) { st.setFilePath(path); st.markSaved(); st.notify('Saved'); void touchProject(path); }
}

/** A small picture of the player for the projects home screen. */
export function captureCover(): string | null {
  const c = document.querySelector('.stage canvas') as HTMLCanvasElement | null;
  if (!c || !c.width) return null;
  const t = document.createElement('canvas');
  const k = 360 / Math.max(c.width, c.height);
  t.width = Math.max(1, Math.round(c.width * k)); t.height = Math.max(1, Math.round(c.height * k));
  try { t.getContext('2d')!.drawImage(c, 0, 0, t.width, t.height); return t.toDataURL('image/jpeg', 0.8); } catch { return null; }
}
export async function touchProject(path: string) {
  try { await bridge?.projectsTouch(path, captureCover()); } catch {}
}

/** Where a file is after its folder moved (null = it was not in that folder). */
function movedPath(file: string, from: string, to: string): string | null {
  const norm = (s: string) => s.replace(/\//g, '\\');
  const a = norm(from).replace(/\\+$/, '') + '\\', b = norm(file || '');
  return from !== to && b.toLowerCase().startsWith(a.toLowerCase()) ? `${norm(to).replace(/\\+$/, '')}\\${b.slice(a.length)}` : null;
}

/** Rename the project: its name, and (once saved) its file on disk too. */
export async function renameProject(name: string) {
  const st = S();
  const clean = name.trim();
  if (!clean || clean === st.project.name) return;
  if (st.filesMoving) return;
  if (bridge && st.filePath) {
    // save what is open first, so the rename never loses changes
    const saved = await bridge.saveProject(JSON.stringify(st.project, null, 1), st.filePath);
    if (!saved) return;
    // The project's folder is renamed with it. Everything the preview has open from that folder (preview copies,
    // repaired or cleaned sound) is let go first, and looked up again in the new place afterwards.
    S().setPlaying(false);
    S().set({ filesMoving: true });
    pool.prune(new Set());
    try {
      const { target, from, to } = await bridge.projectsRename(saved, clean);
      const move = (p: Project): Project => ({ ...p, name: clean, materials: p.materials.map((m) => {
        const q = movedPath(m.path, from, to);
        return q ? { ...m, path: q, url: fileUrl(q) } : m;
      }) });
      // undo steps hold file paths too: an undo after a rename must not bring the old folder back
      const now = S();
      now.set({ project: move(now.project), past: now.past.map(move), future: now.future.map(move), filePath: target });
      if (now.project === st.project) S().markSaved(); // an edit made meanwhile stays unsaved, the next auto save takes it
      void touchProject(target);
      S().notify(`Renamed to "${clean}"`);
    } catch (e) { S().notify((e as Error).message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '')); }
    finally {
      S().set({ filesMoving: false });
      pool.prune(new Set());
      void rebuildAssets(S().project.materials);
    }
    return;
  }
  st.update((p) => { p.name = clean; });
}

/** Leave the editor for the projects home screen (saves first when the project has a file). */
export async function goHome() {
  const st = S();
  if (st.dirty) {
    if (st.filePath && bridge) { await saveProject(false); }
    else if (!confirm('This project was never saved. Leave it and lose the changes?')) return;
  } else if (st.filePath) void touchProject(st.filePath);
  st.setPlaying(false);
  st.set({ home: true });
}
export async function openProjectPath(f: string) {
  if (!bridge) return;
  try {
    const r = await bridge.projectsRead(f);
    if (r.damaged) { S().set({ historyFor: { file: r.filePath, damaged: true } }); return; }
    loadProjectJson(r.json, r.filePath); S().set({ home: false });
  }
  catch (e) { S().notify(`Could not open the project: ${(e as Error).message}`); }
}
/** New project from the home screen: saved straight away in Videos\Reel Studio\Projects so auto-save works. */
export async function createProject() {
  const p = newProject();
  if (bridge) {
    const { filePath, name } = await bridge.projectsCreate(`Project ${new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }).replace(' ', ' ')}`);
    p.name = name;
    const saved = await bridge.saveProject(JSON.stringify(p, null, 1), filePath);
    S().load(p, saved);
  } else S().load(p, null);
  S().set({ home: false });
}

export async function openProject() {
  if (!bridge) return;
  const r = await bridge.openProject();
  if (r && (r as { damaged?: boolean }).damaged) { S().set({ historyFor: { file: r.filePath, damaged: true } }); return; }
  if (r) loadProjectJson(r.json, r.filePath);
}

export function loadProjectJson(json: string, filePath: string | null) {
  const p = JSON.parse(json) as Project;
  if (p.version !== 1) throw new Error('Unknown project version');
  p.markers ??= [];
  orderTracks(p);
  // older versions let any volume be typed (+50 dB) while the editor played it at 0 dB: go back to what was heard
  const loud = p.tracks.flatMap((t) => t.segments).filter((s) => s.volume > MAX_VOLUME * 1.001);
  for (const s of loud) s.volume = 1;
  if (loud.length) setTimeout(() => S().notify(`${loud.length} clip${loud.length > 1 ? 's were' : ' was'} set far too loud (over +20 dB): volume put back to 0 dB`), 800);
  S().load(p, filePath);
  rebuildAssets(p.materials);
}

export function resetProject() {
  if (S().dirty && !confirm('Discard unsaved changes?')) return;
  S().load(newProject(), null);
}

export const endTime = () => projectDuration(S().project);

// ---------- CapCut-style editing shortcuts ----------
const selectedSegs = (p: Project) => S().selection.map((id) => findSeg(p, id)).filter((f) => f && !f.track.locked) as NonNullable<ReturnType<typeof findSeg>>[];

/** Ctrl+Shift+B: split every clip under the playhead, whatever is selected. */
export function splitAll() {
  const st = S();
  const ids = st.project.tracks.filter((tr) => !tr.locked).map((tr) => segmentAt(tr, st.time, true)?.id).filter(Boolean) as string[];
  if (!ids.length) return;
  let created: string[] = [];
  st.update((p) => { created = splitLinked(p, ids, st.time, st.linkage); });
  if (created.length) st.select(created);
}

/** Split mode (B): clicking a clip cuts it there. */
export function splitAt(segId: string, time: number) {
  const st = S();
  const f = findSeg(st.project, segId);
  if (!f || f.track.locked) return;
  let r: string[] = [];
  st.update((p) => { r = splitLinked(p, [segId], time, st.linkage); });
  if (r.length) st.select([r[0]]);
}

/** [ and ]: select every clip left (or right) of the playhead, including ones under it. */
export function selectSide(dir: -1 | 1) {
  const st = S();
  const t = st.time;
  st.select(st.project.tracks.filter((tr) => !tr.locked).flatMap((tr) => tr.segments)
    .filter((s) => (dir < 0 ? s.start < t - 1e-4 : segEnd(s) > t + 1e-4)).map((s) => s.id));
}

/** V: turn the selected clips off (hidden and silent) or back on. */
export function toggleDisabled() {
  const st = S();
  const segs = selectedSegs(st.project);
  if (!segs.length) { st.notify('Select a clip first'); return; }
  const off = !segs.every((f) => f.seg.disabled);
  st.update((p) => { for (const f of selectedSegs(p)) f.seg.disabled = off; });
  st.notify(off ? 'Clip turned off' : 'Clip turned on');
}

/** Put a video's own sound on its own audio clip (the video itself goes silent). Not linked yet: the caller decides. */
function detachSound(p: Project, video: Segment): Segment | null {
  const m = material(p, video.materialId);
  if (video.kind !== 'video' || !m?.hasAudio) return null;
  const a: Segment = { ...structuredClone(video), id: uid(), kind: 'audio', linkedVideoId: undefined, linkedAudioId: undefined, groupId: undefined, mask: undefined, keyframes: [], transitionIn: { type: 'none', duration: 0.5 }, name: `${video.name ?? m.name} (audio)` };
  placeSegment(p, a);
  video.muted = true;
  return a;
}
/** A video's own sound that was unlinked earlier and still lines up with the picture. */
function detachedSound(p: Project, video: Segment): Segment | undefined {
  if (!video.muted) return undefined;
  const zero = (s: Segment) => s.start - s.srcStart / s.speed;
  return p.tracks.filter((t) => t.kind === 'audio').flatMap((t) => t.segments)
    .find((a) => a.materialId === video.materialId && !a.linkedVideoId && a.speed === video.speed && Math.abs(zero(a) - zero(video)) < 0.01 && a.start < segEnd(video) && segEnd(a) > video.start);
}

/** Ctrl+Shift+S: move a video's sound to its own audio clip, or put it back. */
export function toggleExtractAudio() {
  const st = S();
  const segs = selectedSegs(st.project);
  if (!segs.length) { st.notify('Select a video clip first'); return; }
  let made = 0, restored = 0, kept = 0, relinked = 0;
  const newIds: string[] = [];
  st.update((p) => {
    for (const f0 of selectedSegs(p)) {
      const s = f0.seg;
      const video = s.kind === 'audio' && s.linkedVideoId ? findSeg(p, s.linkedVideoId)?.seg : s;
      if (!video || video.kind !== 'video') continue;
      if (video.linkedAudioId) {
        const a = findSeg(p, video.linkedAudioId);
        // linked to a different recording (e.g. a separate voice-over): that is not this clip's own sound, never delete it
        if (a && a.seg.materialId !== video.materialId) { kept++; continue; }
        if (a) { video.volume = a.seg.volume; video.fadeIn = a.seg.fadeIn; video.fadeOut = a.seg.fadeOut; removeSegment(p, a.seg.id); }
        video.linkedAudioId = undefined; video.muted = false; restored++;
        continue;
      }
      const own = detachedSound(p, video);
      if (own) { video.linkedAudioId = own.id; own.linkedVideoId = video.id; relinked++; continue; } // already out: tie it back, never a second copy
      const a = detachSound(p, video);
      if (!a) continue;
      video.linkedAudioId = a.id; a.linkedVideoId = video.id; made++;
      newIds.push(a.id);
    }
  });
  if (newIds.length) st.select(newIds);
  st.notify(made ? 'Audio extracted' : relinked ? 'Audio linked to its video again' : restored ? 'Audio restored' : kept ? 'This clip is linked to a separate audio recording (unlink it first with Ctrl+L)' : 'No clip with sound selected');
}

/** The clip that actually plays a clip's sound: its extracted audio clip if it has one, else itself (null = no sound). */
function soundOf(p: Project, s: Segment): Segment | null {
  if (s.kind === 'video' && s.linkedAudioId) { const a = findSeg(p, s.linkedAudioId)?.seg; if (a && a.materialId === s.materialId) return a; } // its extracted sound
  if (s.kind === 'audio') return s;
  if (s.kind === 'video' && material(p, s.materialId)?.hasAudio) return s;
  return null;
}
/** Does the clip have sound that can be muted, and is it muted now? (for menus) */
export function muteState(s: Segment): { has: boolean; muted: boolean } {
  const p = S().project;
  const a = soundOf(p, s);
  return { has: !!a, muted: !!a?.muted };
}
/** Mute / unmute the sound of the selected clips (if any of them is playing sound, all get muted). */
export function toggleMuteSelected() {
  const st = S();
  const sounds = [...new Set(selectedSegs(st.project).map((f) => soundOf(st.project, f.seg)).filter(Boolean) as Segment[])];
  if (!sounds.length) { st.notify('No clip with sound selected'); return; }
  const mute = sounds.some((a) => !a.muted);
  const ids = new Set(sounds.map((a) => a.id));
  st.update((p) => { for (const t of p.tracks) for (const s of t.segments) if (ids.has(s.id)) s.muted = mute; });
  st.notify(mute ? `Muted ${ids.size} clip${ids.size > 1 ? 's' : ''}` : `Unmuted ${ids.size} clip${ids.size > 1 ? 's' : ''}`);
}

/** Ctrl+G / Ctrl+Shift+G */
export function groupSelected(on: boolean) {
  const st = S();
  if (on && st.selection.length < 2) { st.notify('Select two or more clips to group'); return; }
  const gid = uid();
  st.update((p) => { for (const f of selectedSegs(p)) f.seg.groupId = on ? gid : undefined; });
  st.notify(on ? 'Grouped' : 'Ungrouped');
}

/** Ctrl+. / Ctrl+, : volume up or down by 0.1 dB. */
export function nudgeVolume(db: number) {
  const st = S();
  const segs = selectedSegs(st.project).filter((f) => f.seg.kind === 'video' || f.seg.kind === 'audio');
  if (!segs.length) { st.notify('Select a clip with sound'); return; }
  const k = Math.pow(10, db / 20);
  let shown = 0;
  st.update((p) => { for (const f of selectedSegs(p)) if (f.seg.kind === 'video' || f.seg.kind === 'audio') { f.seg.volume = Math.min(MAX_VOLUME, Math.max(0, (f.seg.volume || 0.001) * k)); shown = f.seg.volume; } });
  st.notify(`Volume ${(20 * Math.log10(Math.max(1e-4, shown))).toFixed(1)} dB`);
}

/** Up / Down: jump to the previous or next cut point. */
export function jumpCut(dir: -1 | 1) {
  const st = S();
  const pts = cutPoints(st.project);
  const t = st.time;
  const next = dir > 0 ? pts.find((x) => x > t + 1e-3) : [...pts].reverse().find((x) => x < t - 1e-3);
  if (next !== undefined) st.setTime(next);
}

/** I / O: in and out points (export uses them). Shift+X: range of the selected clips. Alt+X: clear. */
export function setInOut(which: 'in' | 'out') {
  const st = S();
  if (which === 'in') st.set({ inPoint: st.time, outPoint: st.outPoint !== null && st.outPoint <= st.time ? null : st.outPoint });
  else st.set({ outPoint: st.time, inPoint: st.inPoint !== null && st.inPoint >= st.time ? null : st.inPoint });
}
export function rangeFromSelection() {
  const st = S();
  const segs = st.selection.map((id) => findSeg(st.project, id)?.seg).filter(Boolean) as Segment[];
  if (!segs.length) { st.notify('Select a clip first'); return; }
  st.set({ inPoint: Math.min(...segs.map((s) => s.start)), outPoint: Math.max(...segs.map(segEnd)) });
}
export const clearRange = () => S().set({ inPoint: null, outPoint: null });

/** Alt+G: render the selected clips into one clip. Alt+Shift+G brings the originals back. */
export async function createCompound() {
  const st = S();
  if (!bridge) { st.notify('Compound clips need the desktop app'); return; }
  const segs = selectedSegs(st.project);
  if (segs.length < 2) { st.notify('Select two or more clips'); return; }
  const start = Math.min(...segs.map((f) => f.seg.start));
  const ids = new Set(segs.map((f) => f.seg.id));
  const sub: Project = structuredClone(st.project);
  for (const t of sub.tracks) {
    t.segments = t.segments.filter((x) => ids.has(x.id));
    t.hidden = false; t.muted = false;
    for (const x of t.segments) x.start -= start;
  }
  const out = await bridge.renderPath('compound');
  st.setBusy('Making compound clip…');
  try {
    const r = await exportVideo({ width: sub.width, height: sub.height, fps: sub.fps, crf: 14, outPath: out, project: sub },
      (d, n) => st.setBusy(`Making compound clip… ${Math.round((100 * d) / Math.max(1, n))}%`));
    if (!r) return;
    const m = await materialFromPath(r);
    m.name = 'Compound clip';
    const info: CompoundInfo = { start, items: segs.map((f) => ({ trackId: f.track.id, trackKind: f.track.kind, trackName: f.track.name, seg: structuredClone(f.seg) })) };
    const top = segs.filter((f) => f.track.kind === 'video').sort((a, b) => a.ti - b.ti)[0]?.track.id;
    let newId = '';
    S().update((p) => {
      p.materials.push(m);
      for (const id of ids) removeSegment(p, id);
      const seg = segmentFromMaterial(m, start);
      seg.name = 'Compound clip';
      seg.compound = info;
      placeSegment(p, seg, top);
      newId = seg.id;
    });
    rebuildAssets([m]); // previews only: the material was added in the same undo step
    S().select([newId]);
    S().notify('Compound clip made');
  } catch (e) {
    st.notify(`Compound clip failed: ${(e as Error).message}`);
  } finally { S().setBusy(null); }
}

export function undoCompound() {
  const st = S();
  const segs = selectedSegs(st.project).filter((f) => f.seg.compound);
  if (!segs.length) { st.notify('Select a compound clip'); return; }
  const back: string[] = [];
  st.update((p) => {
    for (const f0 of selectedSegs(p)) {
      const c = f0.seg.compound;
      if (!c) continue;
      const shift = f0.seg.start - c.start;
      removeSegment(p, f0.seg.id);
      for (const it of c.items) {
        const seg = structuredClone(it.seg);
        seg.start += shift;
        let tr = p.tracks.find((t) => t.id === it.trackId);
        if (!tr) placeSegment(p, seg);
        else if (tr.segments.every((x) => segEnd(x) <= seg.start + 1e-4 || x.start >= segEnd(seg) - 1e-4)) { tr.segments.push(seg); sortTrack(tr); }
        else placeSegment(p, seg);
        back.push(seg.id);
      }
    }
  });
  st.select(back);
}

/** Every clip that should move with the given ones: group members, linked audio and (with linkage on) titles and
 *  overlays sitting on a main-track clip. Sound that is not linked (music, an unlinked voice) always stays where it is. */
export function companions(p: Project, ids: string[], linkage: boolean, overlays = true): Set<string> {
  const out = new Set(ids);
  const main = mainTrack(p);
  let grew = true;
  while (grew) {
    grew = false;
    const add = (id?: string) => { if (id && !out.has(id) && findSeg(p, id)) { out.add(id); grew = true; } };
    for (const id of [...out]) {
      const f = findSeg(p, id);
      if (!f) continue;
      if (f.seg.groupId) for (const t of p.tracks) for (const s of t.segments) if (s.groupId === f.seg.groupId) add(s.id);
      if (linkage) {
        add(f.seg.linkedAudioId); add(f.seg.linkedVideoId);
        if (overlays && f.track === main && ids.includes(id)) {
          for (const t of p.tracks) if (t !== main && !t.locked && t.kind !== 'audio') for (const s of t.segments)
            if (s.start >= f.seg.start - 1e-4 && s.start < segEnd(f.seg) - 1e-4) add(s.id);
        }
      }
    }
  }
  return out;
}

/** Group members are picked together. */
export function withGroups(p: Project, ids: string[]): string[] {
  const groups = new Set(ids.map((id) => findSeg(p, id)?.seg.groupId).filter(Boolean));
  if (!groups.size) return ids;
  const out = new Set(ids);
  for (const t of p.tracks) for (const s of t.segments) if (s.groupId && groups.has(s.groupId)) out.add(s.id);
  return [...out];
}

/** A clip and, when its own sound sits on a linked clip, that one too: a speed change must reach both or they drift apart. */
export function withOwnSound(p: Project, s: Segment): Segment[] {
  const id = s.linkedAudioId ?? s.linkedVideoId;
  const q = id ? findSeg(p, id)?.seg : undefined;
  return q && q.materialId === s.materialId ? [s, q] : [s];
}

/** Keep the source length when a speed curve is applied: the clip's timeline length follows the curve's average. */
export function applySpeedCurve(segId: string, curve: { t: number; v: number }[] | null, name?: string) {
  const st = S();
  st.update((p) => {
    const f = findSeg(p, segId);
    if (!f) return;
    const avg = curve ? curve.reduce((a, q, i) => (i ? a + ((q.v + curve[i - 1].v) / 2) * (q.t - curve[i - 1].t) : a), 0) : 1;
    for (const s of withOwnSound(p, f.seg)) {
      const len = srcLength(s);
      s.speedCurve = curve ? curve.map((q) => ({ ...q })) : undefined;
      s.curveName = curve ? name : undefined;
      s.duration = len / (curve ? Math.max(0.01, avg) : s.speed);
    }
    for (const s of withOwnSound(p, f.seg)) makeRoom(p, s.id);
  });
}

/** The diamond next to one property: add or remove a keyframe for just that property at the playhead. */
export function toggleKeyframeProp(segId: string, prop: KeyProp) {
  const st = S();
  const f = findSeg(st.project, segId);
  if (!f) return;
  const local = st.time - f.seg.start;
  if (local < 0 || local > f.seg.duration) { st.notify('Move the playhead over the clip first'); return; }
  const tol = 0.5 / st.project.fps;
  st.update((p) => {
    const s = findSeg(p, segId)!.seg;
    const hit = s.keyframes.find((k) => k.prop === prop && Math.abs(k.t - local) < tol);
    if (hit) s.keyframes = s.keyframes.filter((k) => k !== hit);
    else s.keyframes.push({ t: local, prop, v: keyValue(s, prop, local), ease: 'ease' });
  });
}

// ----- Enhance voice with Adobe Podcast -----
// The clip's sound is opened in Adobe Podcast Enhance (inside Reel Studio). When the user downloads the result,
// it replaces that sound everywhere the same file is used, as one undo step.
let enhancePending: { key: string; materialId: string } | null = null;

export async function enhanceVoice(segId: string, inBrowser = false) {
  const st = S();
  const f = findSeg(st.project, segId);
  if (!f || !bridge) return;
  const m = material(st.project, f.seg.materialId);
  if (!m?.path || !m.hasAudio) { st.notify('This clip has no sound to enhance'); return; }
  if (m.duration > 30 * 60) st.notify('Adobe\'s free plan takes up to 30 minutes per file; this one is longer');
  st.setBusy('Getting the sound ready for Adobe Podcast…');
  try {
    const file = await bridge.enhancePrepare(m.path);
    const key = uid();
    enhancePending = { key, materialId: m.id };
    if (inBrowser) await bridge.enhanceOpenBrowser({ file, key });
    else {
      await bridge.enhanceOpen({ file, key });
      st.notify('In the Adobe window, sign in with your Adobe email, click Upload and then Download. The new sound comes back here by itself.');
    }
  } catch (e) { st.notify((e as Error).message); }
  finally { st.setBusy(null); }
}

async function applyEnhanced(r: { path: string; key: string | null }) {
  const st = S();
  const pend = enhancePending;
  if (!pend || (r.key && r.key !== pend.key)) return;
  const old = material(st.project, pend.materialId);
  if (!old) return;
  let m2;
  try { m2 = await materialFromPath(r.path); } catch (e) { st.notify((e as Error).message); return; }
  if (m2.kind !== 'audio') { st.notify('The downloaded file is not audio'); return; }
  m2.name = `${old.name.replace(/\.[^.]+$/, '')} (enhanced)`;
  if (Math.abs(m2.duration - old.duration) > 1) st.notify(`Note: the enhanced file is ${m2.duration.toFixed(1)} s long, the original ${old.duration.toFixed(1)} s`);
  let swapped = 0;
  st.update((p) => {
    p.materials.push(m2!);
    for (const t of p.tracks) for (const s of [...t.segments]) {
      if (s.materialId !== old.id) continue;
      if (s.kind === 'audio') { s.cleaned ??= { materialId: s.materialId, srcStart: s.srcStart }; s.materialId = m2!.id; s.name = s.name ?? 'Voice'; swapped++; continue; }
      if (s.kind !== 'video') continue;
      // a video with its own sound: the enhanced sound goes on a linked audio clip and the video is muted
      const linked = s.linkedAudioId ? findSeg(p, s.linkedAudioId)?.seg : undefined;
      if (linked) { if (linked.materialId === old.id) { linked.cleaned ??= { materialId: linked.materialId, srcStart: linked.srcStart }; linked.materialId = m2!.id; swapped++; } continue; }
      const a: Segment = { ...structuredClone(s), id: uid(), kind: 'audio', materialId: m2!.id, linkedVideoId: s.id, linkedAudioId: undefined, keyframes: [], transitionIn: { type: 'none', duration: 0.5 }, name: 'Voice (enhanced)' };
      placeSegment(p, a);
      s.linkedAudioId = a.id; s.muted = true; swapped++;
    }
  });
  rebuildAssets([m2]);
  enhancePending = null;
  st.notify(`Enhanced voice is in: ${swapped} clip${swapped === 1 ? '' : 's'} updated (Ctrl+Z to undo)`);
  void bridge?.enhanceClose();
}

bridge?.onEnhanceDone((r) => void applyEnhanced(r));
bridge?.onEnhanceStatus((r) => {
  if (r.state === 'uploaded') S().notify('Your clip\'s sound was added to Adobe Podcast');
  else if (r.state === 'downloading') S().notify('Getting the enhanced voice…');
  else if (r.state === 'failed') S().notify(r.message ?? 'Download failed');
  else if (r.state === 'browser') S().notify('Adobe Podcast opened in your browser. Upload the file shown in the folder, then Download: Reel Studio picks it up from Downloads.');
});

// ----- Copy / cut / paste clips (Ctrl+C / Ctrl+X / Ctrl+V) -----
// Linked sound and grouped clips come along. Paste puts the clips at the playhead on the same tracks;
// on the main track it makes room by pushing later clips to the right.
type ClipItem = { seg: Segment; trackId: string; trackKind: string };
let clipboard: { items: ClipItem[]; materials: Material[] } | null = null;

export function copySelected(): boolean {
  const st = S();
  if (!st.selection.length) { st.notify('Select a clip to copy'); return false; }
  const p = st.project;
  const ids = new Set(withGroups(p, st.selection));
  for (const id of [...ids]) { const f = findSeg(p, id); if (f?.seg.linkedAudioId && findSeg(p, f.seg.linkedAudioId)) ids.add(f.seg.linkedAudioId); }
  const items: ClipItem[] = [];
  for (const id of ids) {
    const f = findSeg(p, id);
    if (f) items.push({ seg: structuredClone(f.seg), trackId: f.track.id, trackKind: f.track.kind });
  }
  const mids = new Set(items.map((i) => i.seg.materialId).filter(Boolean));
  clipboard = { items, materials: structuredClone(p.materials.filter((m) => mids.has(m.id))) };
  st.notify(`Copied ${items.length} clip${items.length === 1 ? '' : 's'}`);
  return true;
}

export function cutSelected() {
  if (copySelected()) { deleteSelected(false); S().notify('Cut: press Ctrl+V to paste'); }
}

export function pasteClips() {
  const st = S();
  if (!clipboard?.items.length) { st.notify('Nothing to paste: copy a clip first (Ctrl+C)'); return; }
  const cb = clipboard;
  const t0 = Math.min(...cb.items.map((i) => i.seg.start));
  const at = st.time;
  const idMap = new Map(cb.items.map((i) => [i.seg.id, uid()]));
  const groupMap = new Map<string, string>();
  const newIds: string[] = [];
  st.update((p) => {
    for (const m of cb.materials) if (!p.materials.some((x) => x.id === m.id)) p.materials.push(structuredClone(m));
    const main = mainTrack(p);
    // room on the main track: insert at the end of the clip under the playhead
    const mainItems = cb.items.filter((i) => i.trackId === main?.id || (i.trackKind === 'video' && !p.tracks.some((t) => t.id === i.trackId)));
    let insertAt = at;
    if (main && mainItems.length) {
      const under = main.segments.find((s) => s.start < at - 1e-6 && segEnd(s) > at + 1e-6);
      if (under) insertAt = segEnd(under);
      const span = Math.max(...mainItems.map((i) => i.seg.start + i.seg.duration)) - Math.min(...mainItems.map((i) => i.seg.start));
      const later = main.segments.filter((s) => s.start >= insertAt - 1e-6);
      for (const s of later) {
        s.start += span;
        const a = s.linkedAudioId ? findSeg(p, s.linkedAudioId) : null;
        if (a) a.seg.start += span;
      }
      p.tracks.forEach(sortTrack);
    }
    const offset = (mainItems.length ? insertAt : at) - t0;
    for (const it of cb.items) {
      const c = structuredClone(it.seg);
      c.id = idMap.get(it.seg.id)!;
      c.start = Math.max(0, it.seg.start + offset);
      c.linkedAudioId = c.linkedAudioId && idMap.get(c.linkedAudioId);
      c.linkedVideoId = c.linkedVideoId && idMap.get(c.linkedVideoId);
      if (c.groupId) { if (!groupMap.has(c.groupId)) groupMap.set(c.groupId, uid()); c.groupId = groupMap.get(c.groupId); }
      if (!c.linkedAudioId && it.seg.linkedAudioId) c.muted = false; // its sound clip was not copied: play the clip's own sound
      const target = p.tracks.find((t) => t.id === it.trackId && t.kind === trackKindForSeg(c));
      if (target && target === main) { main.segments.push(c); sortTrack(main); }
      else placeSegment(p, c, target?.id);
      newIds.push(c.id);
    }
  });
  st.select(newIds);
  st.notify(`Pasted ${newIds.length} clip${newIds.length === 1 ? '' : 's'}`);
}
/** Right-click on an empty spot between clips: close that gap (linked sound follows). */
export function closeGap(trackId: string, at: number) {
  S().update((p) => {
    const t = p.tracks.find((x) => x.id === trackId);
    const next = t?.segments.filter((s) => s.start > at).sort((a, b) => a.start - b.start)[0];
    if (!t || t.locked || !next) return;
    const from = t.segments.filter((s) => segEnd(s) <= at + 1e-6).reduce((m, s) => Math.max(m, segEnd(s)), 0);
    shiftAfter(p, t, next.start - 1e-6, from - next.start);
  });
}
/** A clip got longer in place (slower speed, longer photo): later clips on its track move just enough to make room. */
export function makeRoom(p: Project, id: string) {
  const f = findSeg(p, id);
  if (!f) return;
  const next = f.track.segments.filter((s) => s.id !== id && s.start > f.seg.start + 1e-6).sort((a, b) => a.start - b.start)[0];
  const over = next ? segEnd(f.seg) - next.start : 0;
  if (over > 1e-6) shiftAfter(p, f.track, next.start - 1e-6, over, new Set([id, f.seg.linkedAudioId ?? '', f.seg.linkedVideoId ?? '']));
}
const trackKindForSeg = (s: Segment) => (s.kind === 'image' ? 'video' : s.kind);


// ----- Link / unlink (Ctrl+L) -----
export function toggleLink() {
  const st = S();
  const segs = st.selection.map((id) => findSeg(st.project, id)?.seg).filter(Boolean) as Segment[];
  if (!segs.length) { st.notify('Select clips first'); return; }
  if (segs.some((s) => s.linkedAudioId || s.linkedVideoId)) {
    st.update((p) => {
      for (const id of st.selection) {
        const f = findSeg(p, id); if (!f) continue;
        for (const pid of [f.seg.linkedAudioId, f.seg.linkedVideoId]) { const q = pid ? findSeg(p, pid) : null; if (q) { q.seg.linkedAudioId = undefined; q.seg.linkedVideoId = undefined; } }
        f.seg.linkedAudioId = undefined; f.seg.linkedVideoId = undefined;
      }
    });
    st.notify('Unlinked: the clips now move and trim on their own');
    return;
  }
  const v = segs.filter((s) => s.kind === 'video' || s.kind === 'image');
  const a = segs.filter((s) => s.kind === 'audio');
  // a video's own sound is part of the clip (linked) from the start: unlinking puts it on its own free audio clip,
  // doing it again ties that clip back
  if (!a.length && v.some((s) => s.kind === 'video' && material(st.project, s.materialId)?.hasAudio)) {
    let out = 0, back = 0;
    st.update((p) => {
      for (const s of v) {
        const f = findSeg(p, s.id);
        if (!f || f.track.locked || f.seg.kind !== 'video') continue;
        const own = detachedSound(p, f.seg);
        if (own) { f.seg.linkedAudioId = own.id; own.linkedVideoId = f.seg.id; back++; }
        else if (detachSound(p, f.seg)) out++;
      }
    });
    st.notify(out ? 'Audio unlinked: it is now its own clip. Ctrl+L links it again' : back ? 'Audio linked to its video again' : 'This track is locked');
    return;
  }
  if (v.length !== 1 || a.length !== 1) { st.notify('To link, select one video clip and one audio clip'); return; }
  st.update((p) => {
    const fv = findSeg(p, v[0].id)!, fa = findSeg(p, a[0].id)!;
    fv.seg.linkedAudioId = fa.seg.id; fa.seg.linkedVideoId = fv.seg.id;
    if (fv.seg.materialId && fv.seg.materialId === fa.seg.materialId) fv.seg.muted = true; // same sound: play it once
  });
  st.notify('Linked: they now move, trim and delete together');
}

// ----- Ripple trim to the playhead (Q / W) -----
/** Q trims the start of the clip under the playhead to the playhead, W trims its end; later clips close up. */
export function rippleTrimToPlayhead(side: 'start' | 'end') {
  const st = S();
  const t = st.time;
  const p0 = st.project;
  const pick = st.selection.map((id) => findSeg(p0, id)).find((f) => f && f.seg.start < t && segEnd(f.seg) > t)
    ?? (() => { const m = mainTrack(p0); const s = m?.segments.find((x) => x.start < t - 1e-6 && segEnd(x) > t + 1e-6); return s ? findSeg(p0, s.id) : null; })();
  if (!pick) { st.notify('Put the playhead over a clip first'); return; }
  st.update((p) => {
    const f = findSeg(p, pick.seg.id)!;
    const cut = side === 'start' ? t - f.seg.start : segEnd(f.seg) - t;
    const partner = st.linkage && f.seg.linkedAudioId ? findSeg(p, f.seg.linkedAudioId) : null;
    for (const g of [f, partner]) {
      if (!g || Math.abs(g.seg.start - f.seg.start) > 1e-3 && g !== f) continue;
      if (side === 'start') trimFront(g.seg, cut);
      g.seg.duration -= cut;
    }
    // close the gap after it on its track (and keep linked clips in sync)
    const at = side === 'start' ? f.seg.start + f.seg.duration + cut : segEnd(f.seg) + cut;
    shiftAfter(p, f.track, at - 1e-6, -cut, new Set([f.seg.id, partner?.seg.id ?? '']));
  });
  st.setTime(side === 'start' ? pick.seg.start : t);
}
/** Cut d seconds off the front of a clip without moving its start (source, keyframes and words follow). */
export function trimFront(s: Segment, d: number) {
  if (s.kind === 'video' || s.kind === 'audio') s.srcStart += srcOffset(s, d);
  s.keyframes = s.keyframes.map((k) => ({ ...k, t: k.t - d })).filter((k) => k.t >= -1e-6);
  if (s.words) s.words = s.words.map((w) => ({ ...w, start: w.start - d, end: w.end - d })).filter((w) => w.end > 0);
}
/** Move every clip on a track that starts at or after `at` by d, and their linked partners with them. */
export function shiftAfter(p: Project, track: { segments: Segment[] }, at: number, d: number, skip = new Set<string>()) {
  const moved = new Set<string>(skip);
  const partnerTracks = new Set<Track>();
  for (const s of track.segments) if (!moved.has(s.id) && s.start >= at) { s.start = Math.max(0, s.start + d); moved.add(s.id); }
  for (const s of [...track.segments]) {
    if (!moved.has(s.id)) continue;
    for (const pid of [s.linkedAudioId, s.linkedVideoId]) {
      const q = pid ? findSeg(p, pid) : null;
      if (q && !moved.has(q.seg.id)) { q.seg.start = Math.max(0, q.seg.start + d); moved.add(q.seg.id); partnerTracks.add(q.track); }
    }
  }
  // sync lock: on a track whose linked clips moved, later clips without a link move too, so nothing overlaps or drifts
  for (const t of partnerTracks) {
    if (t === track || t.locked) continue;
    for (const s of t.segments) if (!moved.has(s.id) && s.start >= at) { s.start = Math.max(0, s.start + d); moved.add(s.id); }
  }
  p.tracks.forEach(sortTrack);
}

// ----- Tracks -----
export function addTrack(kind: 'video' | 'audio' | 'text', nearId?: string) {
  S().update((p) => {
    const t = newTrack(kind, `${kind[0].toUpperCase() + kind.slice(1)} ${p.tracks.filter((x) => x.kind === kind).length + 1}`);
    const near = p.tracks.findIndex((x) => x.id === nearId);
    if (kind === 'audio') { const last = p.tracks.map((x) => x.kind).lastIndexOf('audio'); p.tracks.splice(near >= 0 && p.tracks[near].kind === 'audio' ? near + 1 : last + 1 || p.tracks.length, 0, t); }
    else p.tracks.splice(near >= 0 && p.tracks[near].kind !== 'audio' ? near : 0, 0, t);
  });
}
export function deleteTrack(id: string) {
  const st = S();
  const p0 = st.project;
  const t = p0.tracks.find((x) => x.id === id);
  if (!t) return;
  if (t === mainTrack(p0) && p0.tracks.filter((x) => x.kind === 'video').length === 1) { st.notify('The main video track can\'t be deleted'); return; }
  if (t.segments.length && !confirm(`Delete "${t.name}" and its ${t.segments.length} clip${t.segments.length === 1 ? '' : 's'}?`)) return;
  st.update((p) => { const tr = p.tracks.find((x) => x.id === id)!; rippleRemove(p, tr.segments.map((s) => s.id), false); p.tracks = p.tracks.filter((x) => x.id !== id); });
  st.select(st.selection.filter((sid) => findSeg(S().project, sid)));
}
/** Up / down among tracks of its own group (visual tracks above, audio tracks below). */
export function moveTrack(id: string, dir: -1 | 1) {
  S().update((p) => {
    const i = p.tracks.findIndex((x) => x.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= p.tracks.length) return;
    if ((p.tracks[i].kind === 'audio') !== (p.tracks[j].kind === 'audio')) return;
    [p.tracks[i], p.tracks[j]] = [p.tracks[j], p.tracks[i]];
  });
}
export function setTrack(id: string, patch: Partial<{ name: string; solo: boolean; height: number | undefined; muted: boolean; hidden: boolean; locked: boolean }>) {
  S().update((p) => { const t = p.tracks.find((x) => x.id === id); if (t) Object.assign(t, patch); });
}

// ----- Clip labels -----
export const LABEL_COLORS = ['#e2574c', '#f08c3a', '#e9c341', '#4caf6a', '#2fb6b0', '#3d8bd9', '#8a62d6', '#d660a8'];
export function setClipColor(color: string | undefined) {
  const st = S();
  if (!st.selection.length) { st.notify('Select clips first'); return; }
  st.update((p) => { for (const id of st.selection) { const f = findSeg(p, id); if (f) f.seg.color = color; } });
}
export function renameClip(id: string, name: string) {
  S().update((p) => { const g = findSeg(p, id); if (g) g.seg.name = name.trim() || undefined; });
}

// ----- Markers (M) -----
export function addMarker(t = S().time) {
  const st = S();
  let id = '';
  st.update((p) => {
    p.markers ??= [];
    if (p.markers.some((m) => Math.abs(m.t - t) < 0.5 / p.fps)) return;
    id = uid();
    p.markers.push({ id, t, name: `Marker ${p.markers.length + 1}`, color: LABEL_COLORS[5] });
    p.markers.sort((a, b) => a.t - b.t);
  });
  if (id) st.notify('Marker added (double-click it to rename or recolour)');
  return id;
}
export function updateMarker(id: string, patch: Partial<{ t: number; name: string; color: string }> | null) {
  S().update((p) => {
    p.markers ??= [];
    if (patch === null) p.markers = p.markers.filter((m) => m.id !== id);
    else { const m = p.markers.find((x) => x.id === id); if (m) Object.assign(m, patch); p.markers.sort((a, b) => a.t - b.t); }
  });
}
export function jumpMarker(dir: -1 | 1) {
  const st = S();
  const ms = (st.project.markers ?? []).map((m) => m.t);
  const t = dir > 0 ? ms.find((x) => x > st.time + 1e-4) : [...ms].reverse().find((x) => x < st.time - 1e-4);
  if (t !== undefined) st.setTime(t);
}


// ----- Stabilize (FFmpeg vid.stab, two passes) -----
/** Stabilise the selected video clips: the used part (plus 2 s each side for trimming) is processed and swapped in.
 *  The original stays in the project, so "Turn off" or Ctrl+Z brings it straight back. */
export async function stabilizeClips(level: 'low' | 'medium' | 'high', ids?: string[]) {
  const st = S();
  if (!bridge) { st.notify('Stabilize needs the desktop app'); return; }
  const want = (ids ?? st.selection).filter((id) => findSeg(st.project, id)?.seg.kind === 'video');
  if (!want.length) { st.notify('Select a video clip first'); return; }
  let cancelled = false, i = 0;
  const label = (phase: string, pct: number) => `Stabilizing ${want.length > 1 ? `clip ${i + 1} of ${want.length} · ` : ''}${phase === 'analyse' ? 'tracking the shake' : 'smoothing'} ${Math.round(pct * 100)}%`;
  const off = bridge.onStabilizeProgress((r) => S().setBusy(label(r.phase, r.pct)));
  st.set({ busyCancel: () => { cancelled = true; void bridge!.stabilizeCancel(); } });
  st.setPlaying(false);
  const done: { id: string; m: Material; srcStart: number; stab: NonNullable<Segment['stab']> }[] = [];
  try {
    for (i = 0; i < want.length && !cancelled; i++) {
      S().setBusy(label('analyse', 0));
      const p0 = S().project;
      const f = findSeg(p0, want[i]);
      if (!f) continue;
      const s = f.seg;
      const orig = material(p0, s.stab ? s.stab.materialId : s.materialId);
      const origSrc = s.stab ? s.stab.srcStart : s.srcStart;
      if (!orig?.path) continue;
      const a = Math.max(0, origSrc - 2);
      const b = Math.min(orig.duration, origSrc + srcLength(s) + 2);
      const out = await bridge.stabilize({ filePath: orig.path, start: a, end: b, level });
      const same = S().project.materials.find((x) => x.path === out);
      const m = same ?? await materialFromPath(out);
      m.name = `${orig.name.replace(/\.[^.]+$/, '')} (stabilized ${level})`;
      m.derived = true;
      done.push({ id: s.id, m, srcStart: origSrc - a, stab: { level, materialId: orig.id, srcStart: origSrc } });
    }
  } catch (e) {
    if (!cancelled) S().notify(`Stabilize failed: ${(e as Error).message}`);
  } finally {
    off(); S().setBusy(null); S().set({ busyCancel: null });
  }
  if (!done.length) { if (cancelled) S().notify('Stabilize cancelled'); return; }
  S().update((p) => {
    for (const d of done) {
      const f = findSeg(p, d.id);
      if (!f) continue;
      if (!p.materials.some((x) => x.id === d.m.id)) p.materials.push(d.m);
      f.seg.materialId = d.m.id; f.seg.srcStart = d.srcStart; f.seg.stab = d.stab;
    }
  });
  rebuildAssets(done.map((d) => d.m).filter((m, k, all) => all.findIndex((x) => x.id === m.id) === k));
  S().notify(`${done.length} clip${done.length === 1 ? '' : 's'} stabilized (${level})${cancelled ? ', then cancelled' : ''}. Ctrl+Z to undo`);
}
/** Back to the original, unstabilised footage. */
export function unstabilizeClips(ids?: string[]) {
  const st = S();
  st.update((p) => {
    for (const id of ids ?? st.selection) {
      const f = findSeg(p, id);
      if (!f?.seg.stab) continue;
      f.seg.materialId = f.seg.stab.materialId; f.seg.srcStart = f.seg.stab.srcStart; f.seg.stab = undefined;
    }
  });
  st.notify('Stabilization turned off');
}

// ---------- Cleanvoice AI (voice clean-up in the cloud, with the user's own API key) ----------
export const CV_DEFAULTS: CleanvoiceOpts = { remove_noise: true, studio_sound: false, normalize: true, mouth_sounds: true, breath: false };
export function cleanvoiceOpts(): CleanvoiceOpts {
  try { return { ...CV_DEFAULTS, ...JSON.parse(localStorage.getItem('rs-cleanvoice') ?? '{}') }; } catch { return { ...CV_DEFAULTS }; }
}
export function saveCleanvoiceOpts(o: CleanvoiceOpts) { localStorage.setItem('rs-cleanvoice', JSON.stringify(o)); }

/**
 * Clean the voice of the selected audio clips with Cleanvoice. Clips cut from the same recording are sent as ONE job
 * (the part from the first clip to the last), so a voice track split into many clips costs one upload.
 */
export async function cleanVoiceClips(ids?: string[], opts: CleanvoiceOpts = cleanvoiceOpts()) {
  const st = S();
  if (!bridge) { st.notify('Cleanvoice needs the desktop app'); return; }
  if (!(await bridge.cleanvoiceKey())) { st.notify('Add your Cleanvoice API key first (Audio tab → Cleanvoice AI)'); return; }
  const segs = (ids ?? st.selection).map((id) => findSeg(st.project, id)?.seg).filter((s): s is Segment => !!s && s.kind === 'audio');
  if (!segs.length) { st.notify('Select a voice (audio) clip first. For a video, use Extract audio first.'); return; }
  // group by the original recording
  const groups = new Map<string, { orig: Material; items: { id: string; src: number; len: number }[] }>();
  for (const s of segs) {
    const orig = material(st.project, s.cleaned ? s.cleaned.materialId : s.materialId);
    if (!orig?.path) continue;
    const g = groups.get(orig.id) ?? { orig, items: [] };
    g.items.push({ id: s.id, src: s.cleaned ? s.cleaned.srcStart : s.srcStart, len: srcLength(s) });
    groups.set(orig.id, g);
  }
  let cancelled = false, n = 0;
  const total = groups.size;
  const label = (phase: string, info?: string) => `Cleanvoice${total > 1 ? ` (${n + 1} of ${total})` : ''}: ${phase === 'prepare' ? 'preparing the sound' : phase === 'upload' ? 'uploading' : phase === 'download' ? 'downloading the clean voice' : `cleaning in the cloud${info ? ` · ${info}` : ''}`}`;
  const off = bridge.onCleanvoiceProgress((r) => S().setBusy(label(r.phase, r.info)));
  st.set({ busyCancel: () => { cancelled = true; void bridge!.cleanvoiceCancel(); } });
  st.setPlaying(false);
  const done: { id: string; m: Material; srcStart: number; cleaned: NonNullable<Segment['cleaned']> }[] = [];
  let warn = '';
  try {
    for (const g of groups.values()) {
      if (cancelled) break;
      S().setBusy(label('prepare'));
      const a = Math.max(0, Math.min(...g.items.map((x) => x.src)) - 0.5);
      const b = Math.min(g.orig.duration, Math.max(...g.items.map((x) => x.src + x.len)) + 0.5);
      const r = await bridge.cleanvoice({ filePath: g.orig.path, start: a, end: b, opts });
      if (r.length && r.sent && Math.abs(r.length - r.sent) > 0.25) warn = ` Note: the cleaned sound is ${(r.length - r.sent).toFixed(2)} s ${r.length > r.sent ? 'longer' : 'shorter'}, check the sync.`;
      const same = S().project.materials.find((x) => x.path === r.path);
      const m = same ?? await materialFromPath(r.path);
      m.name = `${g.orig.name.replace(/\.[^.]+$/, '')} (Cleanvoice)`;
      m.derived = true;
      for (const it of g.items) done.push({ id: it.id, m, srcStart: it.src - a, cleaned: { materialId: g.orig.id, srcStart: it.src } });
      n++;
    }
  } catch (e) {
    if (!cancelled) S().notify(`Cleanvoice failed: ${(e as Error).message}`);
  } finally {
    off(); S().setBusy(null); S().set({ busyCancel: null });
  }
  if (!done.length) { if (cancelled) S().notify('Cleanvoice cancelled'); return; }
  S().update((p) => {
    for (const d of done) {
      const f = findSeg(p, d.id);
      if (!f) continue;
      if (!p.materials.some((x) => x.id === d.m.id)) p.materials.push(d.m);
      f.seg.materialId = d.m.id; f.seg.srcStart = d.srcStart; f.seg.cleaned = d.cleaned;
    }
  });
  rebuildAssets(done.map((d) => d.m).filter((m, k, all) => all.findIndex((x) => x.id === m.id) === k));
  S().notify(`Voice cleaned on ${done.length} clip${done.length === 1 ? '' : 's'}${cancelled ? ' (then cancelled)' : ''}. Ctrl+Z to undo.${warn}`);
}
/** Back to the original (uncleaned) sound. */
export function uncleanVoiceClips(ids?: string[]) {
  const st = S();
  let n = 0;
  st.update((p) => {
    for (const id of ids ?? st.selection) {
      const f = findSeg(p, id);
      if (!f?.seg.cleaned) continue;
      f.seg.materialId = f.seg.cleaned.materialId; f.seg.srcStart = f.seg.cleaned.srcStart; f.seg.cleaned = undefined; n++;
    }
  });
  st.notify(n ? `Original sound back on ${n} clip${n === 1 ? '' : 's'}` : 'No cleaned clip selected');
}

// ---------- sound effects (Openverse) ----------
/** The "SFX" audio track (made at the bottom if there is none). */
function sfxTrackOf(p: Project): Track {
  let t = p.tracks.find((x) => x.kind === 'audio' && /^sfx/i.test(x.name));
  if (!t) { t = newTrack('audio', 'SFX'); p.tracks.push(t); }
  return t;
}
/** Put one downloaded sound effect on the SFX track at time t (the playhead by default). */
export async function insertSfx(item: SfxItem, file: string, t = S().time) {
  const st = S();
  const same = st.project.materials.find((m) => m.path === file);
  const m = same ?? await materialFromPath(file);
  m.name = `SFX · ${item.title}`; m.derived = true;
  if (!item.cc0) m.credit = item.credit;
  let id = '';
  st.update((p) => {
    if (!p.materials.some((x) => x.id === m.id)) p.materials.push(m);
    const tr = sfxTrackOf(p);
    const seg = newSegment('audio', { materialId: m.id, start: t, duration: Math.min(m.duration, 6), name: item.title, volume: 0.5, fadeOut: Math.min(0.15, m.duration / 3), sfxAt: t });
    placeSegment(p, seg, tr.id);
    id = seg.id;
  });
  if (!same) rebuildAssets([m]);
  if (id) S().select([id]);
  S().notify(`Added "${item.title}"${item.cc0 ? '' : ' (needs a credit: Copy credits in Sound effects)'}`);
}
/** Find the moments that want a sound and fill them with the best-fitting effects, as one undo step. */
export async function autoSfx(o: SfxOpts) {
  const st = S();
  if (!bridge) return;
  st.setBusy('Finding sound effects…');
  try {
    const r = await bridge.sfxAuto(JSON.stringify(st.project), o);
    if (!r.added.length) { st.notify('No moments found for sound effects (try "Plain cuts")'); return; }
    const next = JSON.parse(r.json) as Project;
    const known = new Set(S().project.materials.map((m) => m.id));
    S().update((p) => { Object.assign(p, next); for (const m of p.materials) if (!known.has(m.id)) m.derived = true; orderTracks(p); });
    rebuildAssets(next.materials.filter((m) => !known.has(m.id)));
    S().notify(`Added ${r.added.length} sound effect${r.added.length === 1 ? '' : 's'} on the SFX track${r.credits.length ? ` (${r.credits.length} need a credit)` : ''}. Ctrl+Z to undo`);
  } catch (e) { st.notify(`Sound effects failed: ${(e as Error).message}`); }
  finally { S().setBusy(null); }
}
/** Credits for the CC BY sounds used in the project (copied to the clipboard). */
export function sfxCredits(): string[] {
  const p = S().project;
  const used = new Set(p.tracks.flatMap((t) => t.segments.map((s) => s.materialId)));
  return p.materials.filter((m) => m.credit && used.has(m.id)).map((m) => m.credit!);
}

/** Right-click "Restore audio": the original sound file (if it was cleaned or enhanced) and plain volume, fades and mute. */
export function restoreAudio(ids?: string[]) {
  const st = S();
  let n = 0;
  st.update((p) => {
    for (const id of ids ?? st.selection) {
      const f = findSeg(p, id);
      if (!f || f.seg.kind !== 'audio') continue;
      const s = f.seg;
      if (s.cleaned) { s.materialId = s.cleaned.materialId; s.srcStart = s.cleaned.srcStart; s.cleaned = undefined; }
      s.volume = 1; s.fadeIn = 0; s.fadeOut = 0; s.muted = false;
      n++;
    }
  });
  st.notify(n ? `Original audio restored on ${n} clip${n === 1 ? '' : 's'} (Ctrl+Z to undo)` : 'Select an audio clip');
}

/**
 * Fix sound that is louder on one side (a mic plugged into one channel, a phone's stereo recording): measures each
 * side of every chosen clip and picks the fix. One side much quieter -> the good side plays on both; otherwise both
 * sides get the same blend. One undo step. Export uses the same setting.
 */
export async function fixBalance(ids: string[]) {
  const st = S();
  if (!bridge) { st.notify('Needs the desktop app'); return; }
  const p = st.project;
  const plan: { id: string; mode: 'mix' | 'left' | 'right'; note: string }[] = [];
  let mono = 0;
  st.setBusy('Checking left and right…');
  try {
    for (const id of ids) {
      const f = findSeg(p, id), m = f && material(p, f.seg.materialId);
      if (!f || !m?.path || !m.hasAudio) continue;
      const { channels, levels } = await bridge.audioBalance(m.path, f.seg.srcStart, srcLength(f.seg));
      if (channels < 2) { mono++; continue; }
      const [l, r] = levels, d = l - r;
      const mode = Math.abs(d) >= 9 ? (d > 0 ? 'left' : 'right') : 'mix';
      plan.push({ id, mode, note: `left ${l.toFixed(1)} dB, right ${r.toFixed(1)} dB` });
    }
  } catch (e) { st.setBusy(null); st.notify(`Couldn't check the sound: ${(e as Error).message}`); return; }
  st.setBusy(null);
  if (!plan.length) { S().notify(mono ? 'This sound is mono: both sides already play the same' : 'No sound to fix in the selection'); return; }
  S().update((q) => { for (const x of plan) { const f = findSeg(q, x.id); if (f) f.seg.channels = x.mode; } });
  const what = (m: string) => (m === 'mix' ? 'both sides now play the same' : `the ${m} side was much louder, so it now plays on both sides`);
  S().notify(plan.length === 1 ? `Balanced (${plan[0].note}): ${what(plan[0].mode)} · Ctrl+Z to undo` : `Balanced ${plan.length} clips · Ctrl+Z to undo`);
}
