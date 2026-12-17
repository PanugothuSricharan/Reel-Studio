// Bridge to the Electron main process. In a plain browser (for quick UI checks) some features fall back or are off.
import type { Material, MaterialAssets, MediaKind } from './model/types';
import { uid } from './model/defaults';
import { useStore } from './model/store';

interface Probe { path: string; name: string; kind: MediaKind | 'unknown'; duration: number; width: number; height: number; fps: number; hasAudio: boolean; created?: number }
export interface ProjectInfo { path: string; name: string; duration: number; clips: number; width: number; height: number; size: number; modified: number; created: number; opened: number; cover: string | null }
/** A studied sample video (Copy style). card = Claude's style card, in markdown. */
export interface StyleInfo {
  id: string; dir: string; sheets: string[]; card: string | null;
  info: { from: number; seconds: number; width: number; height: number; fps: number; shape: string } | null;
  cuts: { count: number; per_minute: number; average_shot: number; shortest: number; longest: number } | null;
  colors: { main: { hex: string; share: number }[]; accents: { hex: string; share: number }[] } | null;
}
interface Bridge {
  stylePick(): Promise<string | null>;
  styleList(): Promise<{ id: string; hasCard: boolean; made: number }[]>;
  styleGet(id: string): Promise<StyleInfo>;
  styleMeasure(o: { src: string; from?: string }): Promise<StyleInfo>;
  styleRead(id: string): Promise<StyleInfo>;
  styleStop(): Promise<boolean>;
  styleOpen(id: string): Promise<string>;
  styleDelete(id: string): Promise<boolean>;
  onStyleProgress(cb: (p: { text: string; pct?: number }) => void): () => void;
  pickMedia(): Promise<string[]>;
  probe(p: string): Promise<Probe>;
  waveform(p: string): Promise<string | null>;
  pathForFile(f: File): string;
  saveProject(json: string, filePath?: string | null): Promise<string | null>;
  openProject(): Promise<{ filePath: string; json: string } | null>;
  projectsList(): Promise<ProjectInfo[]>;
  stabilize(o: { filePath: string; start: number; end: number; level: 'low' | 'medium' | 'high' }): Promise<string>;
  stabilizeCancel(): Promise<boolean>;
  onStabilizeProgress(cb: (r: { phase: 'analyse' | 'render'; pct: number }) => void): () => void;
  cleanvoiceKey(): Promise<string | null>;
  sfxSearch(q: string, kind?: SfxKind): Promise<SfxItem[]>;
  sfxFetch(item: SfxItem): Promise<string>;
  sfxCues(json: string, o: SfxOpts): Promise<{ t: number; kind: SfxKind; why: string }[]>;
  sfxAuto(json: string, o: SfxOpts): Promise<{ json: string; added: { t: number; kind: SfxKind; title: string; license: string }[]; credits: string[] }>;
  cleanvoiceSetKey(k: string): Promise<boolean>;
  cleanvoice(o: { filePath: string; start: number; end: number; opts: CleanvoiceOpts }): Promise<{ path: string; cached: boolean; length?: number | null; sent?: number }>;
  cleanvoiceCancel(): Promise<boolean>;
  onCleanvoiceProgress(cb: (r: { phase: 'prepare' | 'upload' | 'process' | 'download'; info?: string }) => void): () => void;
  projectsTouch(filePath: string, cover: string | null): Promise<boolean>;
  projectsRead(f: string): Promise<{ filePath: string; json: string; damaged?: boolean }>;
  /** Version history of a project file, newest first, and restoring one (the current file is kept as a version). */
  historyList(f: string): Promise<ProjectVersion[]>;
  historyRestore(f: string, id: string): Promise<boolean>;
  /** Crash recovery: unsaved edits journaled every few seconds, offered back after a crash. */
  recoveryWrite(f: string | null, json: string): Promise<boolean>;
  recoveryClear(f: string | null): Promise<boolean>;
  recoveryList(): Promise<{ filePath: string | null; time: number; json: string; name: string; clips: number; duration: number }[]>;
  recoveryDiscard(f: string | null, json: string): Promise<boolean>;
  /** Rough cut: loudness per 10 ms and words (seconds, file time) of part of a file; cached. */
  mediaRepair(filePath: string, kind: string): Promise<string>;
  audioBalance(filePath: string, from: number, dur: number): Promise<{ channels: number; levels: number[] }>;
  roughcutAnalyze(o: { file: string; from: number; to: number; id: string; lang?: string }): Promise<{ from: number; to: number; step: number; db: number[]; words: { text: string; start: number; end: number }[] }>;
  roughcutCancel(): Promise<boolean>;
  /** Videos from a link, saved in the B-roll folder beside the raw footage (`videos`: the project's video files). */
  linkFolder(videos: string[]): Promise<string>;
  linkOpenFolder(videos: string[]): Promise<string>;
  linkDownload(o: { url: string; videos: string[] }): Promise<string[]>;
  linkCancel(): Promise<boolean>;
  onLinkProgress(cb: (r: { pct: number; title?: string }) => void): () => void;
  onRoughcutProgress(cb: (r: { id: string; pct: number; stage: string }) => void): () => void;
  projectsCreate(base: string): Promise<{ filePath: string; name: string }>;
  projectsRename(filePath: string, name: string): Promise<{ target: string; relocated: number; from: string; to: string }>;
  projectCurrent(filePath: string | null): Promise<boolean>;
  projectsDuplicate(f: string): Promise<string>;
  projectsHide(f: string): Promise<boolean>;
  projectsTrash(f: string): Promise<boolean>;
  projectsReveal(f: string): Promise<boolean>;
  initialProject(): Promise<{ filePath: string; json: string } | null>;
  onOpenFile(cb: (r: { filePath: string; json: string }) => void): void;
  exportPickPath(name: string): Promise<string | null>;
  makeProxy(path: string, short?: number): Promise<string>;
  assetsCached(path: string): Promise<{ proxy: string | null; sharp?: string | null; repaired?: string | null; film: { data: string; frames: number; thumb: string } | null; wave: string | null }>;
  assetsSaveFilm(path: string, film: { data: string; frames: number; thumb: string }): Promise<boolean>;
  saveFrame(name: string, dataUrl: string): Promise<string | null>;
  claudeInfo(): Promise<{ exe: string | null; liveFile: string; toolsDir: string; ffmpeg: string; sfxCli?: string }>;
  claudeWriteLive(json: string): Promise<string>;
  claudeReadLive(): Promise<string | null>;
  claudeRun(o: { prompt: string; cwd?: string; sessionId?: string; systemPrompt: string }): Promise<boolean>;
  claudeStop(): Promise<boolean>;
  claudeLogin(): Promise<boolean>;
  claudeStatus(): Promise<{ exe: string | null; loggedIn: boolean }>;
  claudeUsage(): Promise<string[]>;
  claudeLoginCancel(): Promise<boolean>;
  claudeOpenUrl(url: string): Promise<boolean>;
  onClaudeLoginUrl(cb: (url: string) => void): () => void;
  onClaudeLoginDone(cb: (r: { code: number | null; out: string }) => void): () => void;
  onClaudeEvent(cb: (line: string) => void): () => void;
  onClaudeDone(cb: (r: { code: number; err: string }) => void): () => void;
  renderPath(name: string): Promise<string>;
  exportStart(o: unknown): Promise<{ encoder: string; label: string }>;
  /** Loudness of a mix (EBU R128): whole, loudest peak, and the quietest / loudest 3 seconds. */
  audioLoudness(o: { audio: unknown[]; duration: number }): Promise<Loudness>;
  exportAudio(o: { outPath: string; duration: number; audio: unknown[]; format: string }): Promise<string>;
  exportDefaultDir(): Promise<string>;
  enhancePrepare(path: string): Promise<string>;
  enhanceOpen(o: { file: string; key: string }): Promise<boolean>;
  enhanceClose(): Promise<boolean>;
  enhanceOpenBrowser(o?: { file: string; key: string }): Promise<boolean>;
  onEnhanceDone(cb: (r: { path: string; key: string | null }) => void): () => void;
  onEnhanceStatus(cb: (r: { state: 'uploaded' | 'downloading' | 'failed' | 'closed' | 'browser'; message?: string }) => void): () => void;
  exportPickDir(current?: string): Promise<string | null>;
  exportUniquePath(dir: string, title: string, ext: string): Promise<string>;
  exportFrame(buf: Uint8Array): Promise<boolean>;
  exportFinish(cancel?: boolean): Promise<{ ok: boolean; path?: string; error?: string; encoder?: string; retry?: boolean }>;
  reveal(p: string): Promise<void>;
  setDirty(d: boolean): void;
  decoderOpen(o: { id: string; path: string; srcStart: number; srcDuration: number; speed: number; fps: number; width: number; height: number }): Promise<{ fmt: 'yuv' | 'rgba' }>;
  decoderFrame(id: string, skip?: number): Promise<Uint8Array>;
  decoderClose(id: string): Promise<boolean>;
  /** Export decoding with WebCodecs: a file's video sample table, and one compressed sample. */
  demux?(path: string): Promise<import('./engine/wcDecoder').Demuxed | null>;
  readSample(path: string, offset: number, size: number): Promise<Uint8Array>;
  closeSampleFiles(): Promise<void>;
  transcribe(filePath: string, language?: string): Promise<{ text: string; startMs: number; endMs: number }[]>;
}

export const bridge: Bridge | undefined = (window as any).reelstudio;
export const isDesktop = !!bridge;

export const fileUrl = (p: string) => `media://local/${encodeURIComponent(p.replace(/\\/g, '/'))}`;

const kindFromName = (n: string): MediaKind | 'unknown' => {
  const e = n.toLowerCase().split('.').pop() || '';
  if (['mp4', 'mov', 'm4v', 'webm', 'mkv'].includes(e)) return 'video';
  if (['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac'].includes(e)) return 'audio';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'].includes(e)) return 'image';
  return 'unknown';
};

/** Read size/duration in the browser (fallback when there is no ffprobe). */
function probeInBrowser(url: string, kind: MediaKind): Promise<{ duration: number; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    if (kind === 'image') {
      const img = new Image();
      img.onload = () => resolve({ duration: 5, width: img.naturalWidth, height: img.naturalHeight });
      img.onerror = () => reject(new Error('Cannot read image'));
      img.src = url;
      return;
    }
    const el = document.createElement(kind === 'video' ? 'video' : 'audio') as HTMLVideoElement;
    el.preload = 'metadata';
    el.onloadedmetadata = () => resolve({ duration: el.duration, width: el.videoWidth || 0, height: el.videoHeight || 0 });
    el.onerror = () => reject(new Error('Cannot read media'));
    el.src = url;
  });
}

/** Grab frames across a video for the timeline filmstrip. */
async function makeFilmstrip(url: string, duration: number, w: number, h: number): Promise<{ data: string; frames: number; thumb: string }> {
  const frames = Math.min(60, Math.max(4, Math.ceil(duration / 2)));
  const th = 72, tw = Math.max(24, Math.round((w / Math.max(1, h)) * th));
  const canvas = document.createElement('canvas');
  canvas.width = tw * frames; canvas.height = th;
  const ctx = canvas.getContext('2d')!;
  const v = document.createElement('video');
  v.crossOrigin = 'anonymous'; v.muted = true; v.preload = 'auto'; v.src = url;
  await new Promise<void>((r, j) => { v.onloadeddata = () => r(); v.onerror = () => j(new Error('filmstrip load failed')); });
  for (let i = 0; i < frames; i++) {
    const t = Math.min(duration - 0.05, ((i + 0.5) / frames) * duration);
    await new Promise<void>((r) => { const done = () => { v.removeEventListener('seeked', done); r(); }; v.addEventListener('seeked', done); v.currentTime = Math.max(0, t); setTimeout(done, 1500); });
    ctx.drawImage(v, i * tw, 0, tw, th);
  }
  const thumb = document.createElement('canvas');
  thumb.width = tw; thumb.height = th;
  thumb.getContext('2d')!.drawImage(canvas, Math.floor(frames / 3) * tw, 0, tw, th, 0, 0, tw, th);
  v.removeAttribute('src'); v.load();
  return { data: canvas.toDataURL('image/jpeg', 0.7), frames, thumb: thumb.toDataURL('image/jpeg', 0.8) };
}

/** Videos that get a light preview copy: big camera files always; in "Smooth playback" also anything over 720p. */
export const wantsProxy = (m: Material) =>
  m.kind === 'video' && !!bridge && !!m.path && m.width * m.height > (useStore.getState().previewQuality === 'best' ? 1920 * 1080 : 1280 * 720);

// Background work, one job at a time. Thumbnails and waveforms also wait while the preview plays, so they never
// take the decoder away from playback. Proxies don't wait: they are what makes playback smooth.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function queue(pauseWhilePlaying: boolean) {
  const jobs: (() => Promise<void>)[] = [];
  let running = false;
  const pump = async () => {
    if (running) return;
    running = true;
    while (jobs.length) {
      while (pauseWhilePlaying && useStore.getState().playing) await sleep(250);
      try { await jobs.shift()!(); } catch (e) { console.warn('preview build failed', e); }
    }
    running = false;
  };
  return (job: () => Promise<void>) => { jobs.push(job); void pump(); };
}
const proxyQueue = queue(false), lightQueue = queue(true);
const proxyWaits = new Map<string, Promise<void>>();
const proxyTries = new Map<string, number>(); // failed attempts per material (it tries again twice)

/** Start a proxy for a material (if it needs one and has none yet). */
export function ensureProxy(m: Material) {
  const a = useStore.getState().assets[m.id];
  if (!wantsProxy(m) || a?.proxy || a?.proxyState === 'making' || proxyWaits.has(m.id)) return proxyWaits.get(m.id);
  const { setAssets } = useStore.getState();
  setAssets(m.id, { proxyState: 'making' });
  const done = new Promise<void>((resolve) => proxyQueue(async () => {
    try { const p = await bridge!.makeProxy(m.path); setAssets(m.id, { proxy: fileUrl(p), proxyState: 'ready' }); }
    catch {
      setAssets(m.id, { proxyState: 'failed' });
      const n = (proxyTries.get(m.id) ?? 0) + 1;
      proxyTries.set(m.id, n);
      if (n < 3) setTimeout(() => { useStore.getState().setAssets(m.id, { proxyState: undefined }); void ensureProxy(m); }, 3000 * n);
    }
    finally { proxyWaits.delete(m.id); resolve(); }
  }));
  proxyWaits.set(m.id, done);
  return done;
}

/** Videos that are too big to play smoothly as they are: "Best quality" plays a sharp full-HD copy of them instead. */
export const wantsSharp = (m: Material) => m.kind === 'video' && !!bridge && !!m.path && m.width * m.height > 1920 * 1080;

const SHARP = 1080; // short side: the size of a finished reel, so nothing visible is lost in the preview
const sharpQueue = queue(false);
/** Start the sharp copy of a big video (if it needs one and has none yet). */
export function ensureSharp(m: Material) {
  const { assets, setAssets } = useStore.getState(), a = assets[m.id];
  if (!wantsSharp(m) || a?.sharp || a?.sharpState || a?.proxyState === 'checking') return;
  setAssets(m.id, { sharpState: 'making' });
  sharpQueue(async () => {
    // switched back to Smooth playback, or the clip is gone: don't spend minutes on it
    const now = useStore.getState();
    if (now.previewQuality !== 'best' || !now.project.materials.some((x) => x.id === m.id)) { setAssets(m.id, { sharpState: undefined }); return; }
    try { const f = await bridge!.makeProxy(m.path, SHARP); setAssets(m.id, { sharp: fileUrl(f), sharpState: 'ready' }); }
    catch { setAssets(m.id, { sharpState: 'failed' }); }
    const st = useStore.getState();
    if (!st.project.materials.some((x) => st.assets[x.id]?.sharpState === 'making') && st.previewQuality === 'best')
      st.notify(st.project.materials.some((x) => st.assets[x.id]?.sharpState === 'failed') ? 'Some clips could not be prepared: click the red part of the bar to try again' : 'Best quality is ready: the whole timeline plays sharp and smooth');
  });
}

async function buildAssets(m: Material) {
  const { setAssets } = useStore.getState();
  try {
    if (m.kind === 'image') { setAssets(m.id, { thumb: m.url }); return; }
    // 1. what is already on disk from an earlier session: instant, no decoding
    const c = bridge && m.path ? await bridge.assetsCached(m.path).catch(() => null) : null;
    // start clean: a copy found for this file earlier may be gone (project renamed, cache emptied, other project)
    const patch: Partial<MaterialAssets> = { proxyState: undefined, proxy: undefined, sharp: undefined, sharpState: undefined, playable: undefined, repairState: undefined };
    if (c?.sharp) Object.assign(patch, { sharp: fileUrl(c.sharp), sharpState: 'ready' });
    if (c?.repaired) Object.assign(patch, { playable: fileUrl(c.repaired), repairState: 'ready' });
    if (c?.proxy) Object.assign(patch, { proxy: fileUrl(c.proxy), proxyState: 'ready' });
    if (c?.film) Object.assign(patch, { filmstrip: c.film.data, filmstripFrames: c.film.frames, thumb: c.film.thumb });
    if (c?.wave) patch.waveform = c.wave;
    setAssets(m.id, patch);
    // 2. what is missing, in the background
    const proxyDone = ensureProxy(m);
    if (m.kind === 'video' && !c?.film) {
      lightQueue(async () => {
        await proxyDone; // the light copy is much quicker to scan than a 4K original
        const a = useStore.getState().assets[m.id];
        const f = await makeFilmstrip(a?.proxy ?? m.url, m.duration, m.width, m.height);
        setAssets(m.id, { filmstrip: f.data, filmstripFrames: f.frames, thumb: f.thumb });
        if (bridge && m.path) void bridge.assetsSaveFilm(m.path, f).catch(() => {});
      });
    }
    if (m.hasAudio && bridge && m.path && !c?.wave) {
      lightQueue(async () => { const w = await bridge!.waveform(m.path); if (w) setAssets(m.id, { waveform: w }); });
    }
  } catch (e) { console.warn('preview build failed', e); }
}

export async function materialFromPath(p: string): Promise<Material> {
  const info = await bridge!.probe(p);
  if (info.kind === 'unknown') throw new Error(`Not a supported media file: ${info.name}`);
  return { id: uid(), kind: info.kind, name: info.name, path: p, url: fileUrl(p), duration: info.duration, width: info.width, height: info.height, fps: info.fps, hasAudio: info.hasAudio, created: info.created, imported: Date.now() };
}

export async function materialFromFile(f: File): Promise<Material> {
  if (bridge) {
    const p = bridge.pathForFile(f);
    if (p) return materialFromPath(p);
  }
  const kind = kindFromName(f.name);
  if (kind === 'unknown') throw new Error(`Not a supported media file: ${f.name}`);
  const url = URL.createObjectURL(f);
  const info = await probeInBrowser(url, kind);
  return { id: uid(), kind, name: f.name, path: '', url, duration: info.duration, width: info.width, height: info.height, fps: 30, hasAudio: kind !== 'image', created: f.lastModified, imported: Date.now() };
}

/**
 * Add materials to the project and start building their previews. A file that is already in the media list
 * (same path) is not added again: the existing item is used. Returns the items to use, in the same order.
 */
export function registerMaterials(ms: Material[]): Material[] {
  const st = useStore.getState();
  const key = (m: Material) => (m.path ? m.path.replace(/\\/g, '/').toLowerCase() : `url:${m.url}`);
  const have = new Map(st.project.materials.filter((m) => !(m as { derived?: unknown }).derived).map((m) => [key(m), m] as const));
  const fresh: Material[] = [], out: Material[] = [];
  let dup = 0;
  for (const m of ms) {
    const hit = have.get(key(m));
    if (hit) { out.push(hit); dup++; continue; }
    have.set(key(m), m); fresh.push(m); out.push(m);
  }
  const now = Date.now();
  fresh.forEach((m, i) => { m.imported = now + i; }); // keeps the order they were picked in
  if (fresh.length) { st.update((p) => { p.materials.push(...fresh); }); void rebuildAssets(fresh); }
  if (dup) st.notify(dup === 1 && !fresh.length ? 'Already in your media: using the same item' : `${dup} file${dup > 1 ? 's were' : ' was'} already in your media: using the same item${dup > 1 ? 's' : ''}`);
  return out;
}

/** Rebuild previews after opening a project. */
export function rebuildAssets(ms: Material[]) {
  // until the disk cache answers, big videos are not loaded at all (so the preview never starts on the 4K file
  // and then has to switch to the light copy)
  for (const m of ms) if (wantsProxy(m)) useStore.getState().setAssets(m.id, { proxyState: 'checking' });
  return Promise.all(ms.map((m) => buildAssets(m)));
}

export interface Loudness { i: number; peak: number; lra: number; low: { t: number; v: number } | null; high: { t: number; v: number } | null }

/** Cleanvoice options the app offers (all keep the timing). */
export interface CleanvoiceOpts { remove_noise: boolean; studio_sound: boolean; normalize: boolean; mouth_sounds: boolean; breath: boolean }

/** Sound effects (Openverse). */
export type SfxKind = 'whoosh' | 'swish' | 'pop' | 'click' | 'impact' | 'riser';
export interface SfxItem { id: string; title: string; url: string; dur: number; license: string; cc0: boolean; credit: string; ext: string }
export interface SfxOpts { transitions: boolean; titles: boolean; anims: boolean; cuts: boolean; level: 'soft' | 'normal' | 'strong' }

export interface ProjectVersion { id: string; time: number; reason: string; name: string; clips: number; duration: number }
