import { useStore } from '../model/store';
import type { Project, Segment } from '../model/types';
import { material, projectDuration, rateAt, segmentAt, segEnd, trackAudible } from '../model/ops';
import { clamp, segmentGain } from './animate';
import { Compositor, FRAME_SKIP, sourceTime, visibleAt } from './compositor';
import { pool, setChannels, source } from './mediaPool';
import { idleLoop } from './idleLoop';

/** Drives the preview: the clock, media elements and the compositor. */
class Player {
  compositor: Compositor | null = null;
  size = { w: 540, h: 960 };
  private anchorWall = 0;
  private anchorTime = 0;
  private lastTime = -1;
  private dirty = true;
  private stalled = false;
  private stallSince = 0;
  private lastTick = 0;
  private frames = 0;
  private late = 0;
  private statsFrom = 0;
  private droppedBase = 0;
  private lastRender = 0;
  private renders = 0;
  private renderMs = 0;
  private uploadsBase = 0;
  suspended = false;
  /** Playback stats of the last second: frames drawn, stalls (a gap over 50 ms), frames the video decoder dropped. */
  private loop: { wake(): void; stop(): void } | null = null;
  private idleProject: Project | null = null; private idleQuality = '';
  stats = { fps: 0, late: 0, dropped: 0, waiting: false, renders: 0, renderMs: 0, uploads: 0 };

  attach(canvas: HTMLCanvasElement) {
    this.compositor = new Compositor(canvas);
    pool.onFrame = () => { this.dirty = true; this.loop?.wake(); };
    useStore.subscribe((s, prev) => {
      if (s.project !== prev.project) this.dirty = true;
      if (s.playing !== prev.playing || s.rate !== prev.rate) this.reanchor();
      this.loop?.wake();
    });
    this.loop?.stop();
    this.loop = idleLoop(() => this.tick());
  }

  setSize(w: number, h: number) { this.size = { w, h }; this.dirty = true; this.loop?.wake(); }
  invalidate() { this.dirty = true; this.loop?.wake(); }

  private reanchor() {
    this.anchorWall = performance.now();
    this.anchorTime = useStore.getState().time;
  }

  /** One step of the loop; false when nothing changed (the loop then naps). */
  private tick(): boolean {
    if (this.suspended || !this.compositor) return false;
    const s = useStore.getState();
    let time = s.time;
    const now = performance.now();
    if (s.playing) {
      if (time !== this.lastTime && this.lastTime >= 0 && Math.abs(time - this.lastTime) > 1e-6) this.reanchor(); // user seeked
      // a clip that is still loading or seeking holds the clock for a moment, instead of the picture jumping
      // ahead once it is ready (this is what made the first seconds after opening a project stutter)
      if (this.stalled && now - this.stallSince < 1500) this.reanchor();
      time = this.anchorTime + ((now - this.anchorWall) / 1000) * s.rate;
      const end = projectDuration(s.project);
      const inOut = s.loopPlay && s.inPoint != null && s.outPoint != null && s.outPoint > s.inPoint + 0.05 && this.anchorTime < s.outPoint;
      const stop = inOut ? s.outPoint! : end;
      if (time >= stop) {
        if (s.loopPlay && stop > 0.05) { time = inOut ? s.inPoint! : 0; this.anchorWall = now; this.anchorTime = time; }
        else { time = end; s.setPlaying(false); }
      }
      if (time <= 0 && s.rate < 0) { time = 0; s.setPlaying(false); }
      s.setTime(time);
      this.frames++;
      if (this.lastTick && now - this.lastTick > 50) this.late++; // a visible stall
    }
    this.lastTick = now;
    if (now - this.statsFrom >= 1000) {
      let dropped = 0;
      for (const id of pool.ids()) { const el = pool.peek(id); if (el instanceof HTMLVideoElement) dropped += el.getVideoPlaybackQuality().droppedVideoFrames; }
      const secs = (now - this.statsFrom) / 1000;
      this.stats = { fps: s.playing ? Math.round(this.frames / secs) : 0, late: this.late, dropped: Math.max(0, dropped - this.droppedBase), waiting: this.stalled,
        renders: Math.round(this.renders / secs), renderMs: this.renders ? +(this.renderMs / this.renders).toFixed(2) : 0, uploads: Math.round((FRAME_SKIP.uploads - this.uploadsBase) / secs) };
      this.renders = 0; this.renderMs = 0; this.uploadsBase = FRAME_SKIP.uploads;
      this.droppedBase = dropped;
      this.frames = 0; this.late = 0; this.statsFrom = now;
    }
    // paused: a new playhead position means a new picture. Playing: the picture changes when a video shows a new
    // frame (it says so), or at the project's frame rate for titles and animation; a 60 Hz screen no longer
    // redraws everything twice per video frame
    if (time !== this.lastTime && (!s.playing || !FRAME_SKIP.on)) this.dirty = true;
    // paused with nothing changing (the usual state while editing): check the clips 4 times a second instead of
    // every screen refresh; any change (playhead, edit, quality, a new video frame) brings it back at once
    const same = !s.playing && !this.dirty && time === this.lastTime && s.project === this.idleProject && s.previewQuality === this.idleQuality;
    this.idleProject = s.project; this.idleQuality = s.previewQuality;
    this.lastTime = time;
    // backwards (J) can't play media in reverse: it shows frames by seeking, silently
    const stalled = syncMedia(s.project, time, s.playing && s.rate > 0, s.rate > 0 ? s.rate : 1) && s.playing;
    if (stalled && !this.stalled) this.stallSince = now;
    this.stalled = stalled;
    const due = s.playing && now - this.lastRender >= 1000 / Math.max(1, s.project.fps || 30) - 4;
    if (this.dirty || due || (s.playing && !FRAME_SKIP.on)) {
      this.dirty = false;
      this.lastRender = now;
      const r0 = performance.now();
      this.compositor.render(s.project, time, this.size.w, this.size.h);
      this.renderMs += performance.now() - r0;
      this.renders++;
    }
    if (Math.random() < 0.01) this.prune(s.project);
    return !same || stalled;
  }

  /** The frame at the playhead at full project size, from the original files (PNG data URL). */
  async snapshot(): Promise<string> {
    const st = useStore.getState();
    st.setPlaying(false);
    source.originals = true;
    try {
      // wait until every clip on screen has its original frame at the playhead
      const t0 = performance.now();
      while (performance.now() - t0 < 4000) {
        await new Promise((r) => setTimeout(r, 60));
        const s2 = useStore.getState();
        if (!syncMedia(s2.project, s2.time, false) && mediaReady(s2.project, s2.time)) break;
      }
      const s3 = useStore.getState();
      this.compositor!.render(s3.project, s3.time, s3.project.width, s3.project.height);
      return (this.compositor!.canvas as HTMLCanvasElement).toDataURL('image/png');
    } finally {
      source.originals = false;
      this.dirty = true;
    }
  }

  prune(p: Project) {
    const alive = new Set<string>();
    for (const t of p.tracks) for (const sg of t.segments) alive.add(sg.id);
    pool.prune(alive);
    this.compositor?.prune(alive);
  }
}

export const player = new Player();

function drive(p: Project, seg: Segment, local: number, playing: boolean, trackMuted: boolean, speed = 1) {
  const mat = material(p, seg.materialId);
  if (!mat || mat.kind === 'image') return;
  const el = pool.get(seg, mat) as HTMLMediaElement;
  const target = sourceTime(seg, mat, local);
  el.muted = trackMuted;
  // an element can only be turned down; anything above 0 dB is added by the mixer, so the editor sounds like the export
  const gain = segmentGain(seg, local);
  el.volume = clamp(gain);
  if (mat.hasAudio) setChannels(el, seg.channels, Math.max(1, gain));
  if (playing) {
    const rate = Math.min(16, Math.max(0.0625, rateAt(seg, local) * speed));
    if (Math.abs(el.playbackRate - rate) > 0.01) el.playbackRate = rate;
    if (el.paused) {
      // a pre-rolled element is already at the right frame: don't seek again, just play
      if (Math.abs(el.currentTime - target) > 0.08) el.currentTime = target;
      el.play().catch(() => {});
    } else if (Math.abs(el.currentTime - target) > 0.3) el.currentTime = target;
  } else {
    if (!el.paused) el.pause();
    if (Math.abs(el.currentTime - target) > 0.5 / p.fps && !el.seeking) el.currentTime = target;
  }
}

/** Puts every media element where it should be. Returns true while a clip on screen is not ready to show. */
export function syncMedia(p: Project, time: number, playing: boolean, speed = 1): boolean {
  const want = new Set<string>();
  const trackOf = new Map<string, boolean>();
  for (const t of p.tracks) { const silent = !trackAudible(p, t); for (const s of t.segments) trackOf.set(s.id, silent); }
  for (const item of visibleAt(p, time)) {
    for (const av of [item.a, item.b]) {
      if (!av || av.seg.kind === 'text' || av.seg.kind === 'shape') continue;
      want.add(av.seg.id);
      drive(p, av.seg, av.local, playing, trackOf.get(av.seg.id) ?? false, speed);
    }
  }
  for (const t of p.tracks) {
    if (t.kind !== 'audio') continue;
    const seg = segmentAt(t, time);
    if (!seg) continue;
    want.add(seg.id);
    drive(p, seg, time - seg.start, playing, !trackAudible(p, t), speed);
  }
  // pre-roll: clips starting in the next moment get loaded and parked on their first frame,
  // so a cut does not have to wait for a seek (this is what made playback stutter at cuts). Also while paused,
  // so pressing play right after opening or seeking starts smoothly.
  const soon = new Set<string>();
  {
    for (const t of p.tracks) {
      if (t.hidden && t.kind !== 'audio') continue;
      for (const s of t.segments) {
        if (s.disabled || s.kind === 'text' || want.has(s.id)) continue;
        if (s.start > time && s.start - time < 1.2 && segEnd(s) > time) {
          const mat = material(p, s.materialId);
          if (!mat || mat.kind === 'image') continue;
          const el = pool.get(s, mat) as HTMLMediaElement;
          soon.add(s.id);
          const first = sourceTime(s, mat, 0);
          if (!el.seeking && Math.abs(el.currentTime - first) > 0.04) el.currentTime = first;
        }
      }
    }
  }
  pool.pauseAll(want);
  pool.keepOnly(new Set([...want, ...soon]));
  let stalled = false;
  for (const id of want) {
    const el = pool.peek(id);
    if (el instanceof HTMLMediaElement && !el.ended && (!el.getAttribute('src') || el.readyState < 2 || el.seeking)) stalled = true;
  }
  return stalled;
}

function mediaReady(p: Project, time: number) {
  for (const item of visibleAt(p, time)) for (const av of [item.a, item.b]) {
    if (!av) continue;
    const el = pool.peek(av.seg.id);
    if (el instanceof HTMLImageElement && !el.complete) return false;
    if (el instanceof HTMLVideoElement && (el.readyState < 2 || el.seeking)) return false;
  }
  return true;
}
