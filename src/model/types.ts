// Project model. Same idea as CapCut's draft: media is stored once as "materials";
// tracks hold "segments" that point at a material with a source range and a timeline range.
// Times are in seconds.

export type MediaKind = 'video' | 'audio' | 'image';
export type TrackKind = 'video' | 'audio' | 'text';

export interface Material {
  id: string;
  kind: MediaKind;
  name: string;
  path: string;        // file path on disk ('' in browser mode)
  url: string;         // what <video>/<img> loads
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  created?: number;   // when it was shot (camera time, else file time), ms
  imported?: number;  // when it was imported, ms
  derived?: boolean;  // made by the app (e.g. a stabilized copy): not listed in the media panel
  credit?: string;    // licence credit to show when the sound/picture is used (e.g. CC BY sound effects)
}

// Generated previews, kept outside the project so undo history stays light.
export interface MaterialAssets {
  filmstrip?: string; filmstripFrames?: number; waveform?: string; thumb?: string;
  proxy?: string; proxyState?: 'checking' | 'making' | 'ready' | 'failed'; // light preview copy of big videos
  sharp?: string; sharpState?: 'making' | 'ready' | 'failed'; // full-HD, high-quality copy of a bigger video, for "Best quality"
  playable?: string; repairState?: 'making' | 'ready' | 'failed'; // clean copy when the preview can't decode the file's sound
}

export interface Transform {
  x: number;        // offset from centre, fraction of canvas width
  y: number;        // offset from centre, fraction of canvas height
  scale: number;    // 1 = fit inside canvas
  rotation: number; // degrees
  opacity: number;  // 0..1
  blur?: number;    // 0..1 (lens blur, 1 = very soft)
}

export const ADJUST_KEYS = [
  'exposure', 'brightness', 'contrast', 'saturation', 'vibrance', 'temperature', 'tint',
  'highlights', 'shadows', 'whites', 'blacks', 'fade', 'sharpen', 'vignette', 'grain',
] as const;
export type AdjustKey = (typeof ADJUST_KEYS)[number];
export type Adjust = Record<AdjustKey, number>; // each -1..1, 0 = untouched

export interface Chroma {
  enabled: boolean;
  color: [number, number, number]; // 0..1
  intensity: number; // 0..1
  shadow: number;    // 0..1
  spill: number;     // 0..1
}

export type BlendMode = 'normal' | 'multiply' | 'screen' | 'overlay' | 'darken' | 'lighten' | 'colorDodge' | 'colorBurn' | 'softLight' | 'hardLight' | 'difference' | 'add';
export const BLEND_MODES: BlendMode[] = ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'colorDodge', 'colorBurn', 'softLight', 'hardLight', 'difference', 'add'];

export type KeyProp = 'x' | 'y' | 'scale' | 'rotation' | 'opacity' | 'blur';
export const KEY_PROPS: KeyProp[] = ['x', 'y', 'scale', 'rotation', 'opacity', 'blur'];
/** How a keyframe is reached from the one before it. 'hold' = jump (punch-in cut). */
export type Ease = 'linear' | 'ease' | 'easeIn' | 'easeOut' | 'smooth' | 'back' | 'hold';
export const EASES: Ease[] = ['linear', 'ease', 'easeIn', 'easeOut', 'smooth', 'back', 'hold'];
export interface Keyframe { t: number; prop: KeyProp; v: number; ease: Ease }

export type AnimType = 'none' | 'fade' | 'zoomIn' | 'zoomOut' | 'slideUp' | 'slideDown' | 'slideLeft' | 'slideRight' | 'pop' | 'spin' | 'typewriter'
  | 'blurIn' | 'rise' | 'settle' | 'wipeRight' | 'wipeLeft' | 'wipeUp' | 'wipeDown' | 'words' | 'drawOn';
export interface Anim { type: AnimType; duration: number }

export type TransitionType = 'none' | 'dissolve' | 'fadeBlack' | 'fadeWhite' | 'slideLeft' | 'slideRight' | 'slideUp' | 'slideDown' | 'wipeLeft' | 'wipeRight' | 'zoomIn' | 'zoomOut' | 'circle' | 'blur'
  | 'invert' | 'colorFlash' | 'whipLeft' | 'whipRight' | 'whipUp' | 'whipDown' | 'zoomBlur' | 'glitch' | 'wipeUp' | 'wipeDown' | 'boxReveal' | 'lumaFade';
export interface Transition { type: TransitionType; duration: number; color?: string /* colorFlash */ }

/** Crop: fractions cut from each side of the source (0..0.95). */
export interface Crop { l: number; t: number; r: number; b: number }
/** Shape of the visible picture: rounded rectangle or ellipse, soft edge, drop shadow, border. */
export interface Frame {
  shape: 'rect' | 'ellipse';
  radius: number;      // corner radius, fraction of the shorter side (0..0.5)
  feather: number;     // soft edge, fraction of the shorter side (0..0.3)
  shadow: number;      // drop shadow strength 0..1
  border: number;      // border width, px at 1080 wide
  borderColor: string;
}

/** CapCut-style mask: only what is inside the shape is shown. Sizes are fractions of the clip's shorter side on screen,
 *  the position a fraction of the clip's own width / height from its centre, so the mask stays put when the clip moves. */
export type MaskType = 'none' | 'linear' | 'mirror' | 'circle' | 'rect' | 'heart' | 'star';
export const MASK_TYPES: MaskType[] = ['none', 'linear', 'mirror', 'circle', 'rect', 'heart', 'star'];
export interface Mask {
  type: MaskType;
  x: number; y: number;
  w: number; h: number;   // linear ignores both, mirror (a strip) ignores w
  rotation: number;       // degrees
  feather: number;        // soft edge 0..1
  radius: number;         // rect: corner roundness 0..1
  invert: boolean;        // show what is outside instead
}

/** Vector graphics layer (kind 'shape'): drawn crisp at any size, animatable like any clip. */
export interface ShapeStyle {
  type: 'rect' | 'ellipse' | 'line' | 'arrow' | 'background';
  w: number; h: number;     // size as fractions of the canvas width / height (background ignores)
  fill: string;             // '' = no fill
  fill2: string;            // second gradient colour
  gradient: 'none' | 'linear' | 'radial';
  angle: number;            // linear gradient angle, degrees
  stroke: string;           // '' = no outline
  strokeWidth: number;      // px at 1080 wide
  radius: number;           // rect corner radius, px at 1080 wide
  dash: number;             // dash length px (0 = solid)
  head: number;             // arrow head size px
  curve: number;            // line / arrow bend, -1..1
  texture: number;          // paper grain 0..1 (also see adjust.grain for moving grain)
}

export interface CaptionWord { text: string; start: number; end: number } // relative to segment start

export interface TextStyle {
  text: string;
  font: string;
  size: number;          // px at 1080 wide canvas
  color: string;
  bold: boolean;
  italic: boolean;
  uppercase: boolean;
  align: 'left' | 'center' | 'right';
  lineHeight: number;
  letterSpacing: number;
  maxWidth: number;      // fraction of canvas width
  strokeColor: string;
  strokeWidth: number;
  bgColor: string;
  bgOpacity: number;     // 0 = no box
  bgPadding: number;
  bgRadius: number;
  shadow: boolean;
  shadowColor: string;
  highlightColor: string; // active word colour for captions
  highlightMode: 'none' | 'color' | 'box' | 'scale';
  weight?: number;        // 100..900, overrides bold when set
  /** How each word appears when it is spoken (captions with word timing, or the 'words' animation).
   *  'none' = all words visible from the start. */
  wordAnim?: 'none' | 'fade' | 'rise' | 'blur' | 'pop' | 'settle';
  wordAnimDur?: number;   // seconds per word appearance (default 0.25)
  upcoming?: number;      // opacity of words not spoken yet (0 = hidden, default 0)
  // Emphasis: words wrapped in *stars* in the text use these (e.g. "in the *limbic system*")
  emFont?: string;
  emWeight?: number;
  emItalic?: boolean;
  emColor?: string;
  emScale?: number;       // size multiplier
}

export interface Segment {
  id: string;
  kind: 'video' | 'image' | 'audio' | 'text' | 'shape';
  materialId?: string;
  start: number;     // timeline position
  duration: number;  // timeline length
  srcStart: number;  // where in the source it begins
  stab?: { level: 'low' | 'medium' | 'high'; materialId: string; srcStart: number }; // stabilised: the original material and start, to turn it off again
  cleaned?: { materialId: string; srcStart: number }; // sound replaced (Cleanvoice / Adobe enhance): the original, for Restore audio
  sfxAt?: number;     // sound effect: the moment it was placed for
  speed: number;
  volume: number;
  /** Left/right fix: 'mix' = both sides get the same blend, 'left'/'right' = that side's sound on both sides. Unset = as recorded. */
  channels?: 'mix' | 'left' | 'right';
  muted: boolean;
  fadeIn: number;
  fadeOut: number;
  transform: Transform;
  flipH: boolean;
  flipV: boolean;
  blend: BlendMode;
  adjust: Adjust;
  chroma: Chroma;
  keyframes: Keyframe[];
  animIn: Anim;
  animOut: Anim;
  transitionIn: Transition; // blends from the previous clip on the same track
  text?: TextStyle;
  shape?: ShapeStyle;
  crop?: Crop;
  frame?: Frame;
  mask?: Mask;
  bgFill?: 'none' | 'blur'; // fill the empty canvas around a fitted clip with a blurred copy (16:9 on 9:16)
  words?: CaptionWord[];
  name?: string;
  color?: string;            // clip label colour on the timeline
  disabled?: boolean;        // V: hidden and silent, still on the timeline
  groupId?: string;          // Ctrl+G
  linkedAudioId?: string;    // extracted audio segment (Ctrl+Shift+S)
  linkedVideoId?: string;    // on the extracted audio: its video
  speedCurve?: SpeedPoint[]; // curve speed; replaces `speed` while set
  curveName?: string;
  compound?: CompoundInfo;   // pre-rendered compound clip, with what it was made from
}

export interface SpeedPoint { t: number; v: number } // t: 0..1 along the clip, v: speed
export interface CompoundInfo { start: number; items: { trackId: string; trackKind: TrackKind; trackName: string; seg: Segment }[] }

export interface Track {
  id: string;
  kind: TrackKind;
  name: string;
  segments: Segment[];
  muted: boolean;
  hidden: boolean;
  locked: boolean;
  solo?: boolean;    // only soloed tracks are heard (preview and export)
  height?: number;   // row height in px (normal view); default by kind
}

export interface Marker { id: string; t: number; name: string; color: string }

export interface Project {
  version: 1;
  name: string;
  width: number;
  height: number;
  fps: number;
  background: string;
  materials: Material[];
  tracks: Track[]; // index 0 = top row in the timeline = drawn on top
  markers?: Marker[]; // named, coloured points on the timeline
}
