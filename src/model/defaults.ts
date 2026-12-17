import type { Adjust, Chroma, Crop, Frame, Mask, MaskType, Project, Segment, ShapeStyle, TextStyle, Track, TrackKind, Transform } from './types';
import { ADJUST_KEYS } from './types';

export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

export const defaultTransform = (): Transform => ({ x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 });
export const defaultAdjust = (): Adjust => Object.fromEntries(ADJUST_KEYS.map((k) => [k, 0])) as Adjust;
export const defaultChroma = (): Chroma => ({ enabled: false, color: [0, 1, 0], intensity: 0.5, shadow: 0, spill: 0.5 });

export const defaultTextStyle = (text = 'Your text'): TextStyle => ({
  text, font: 'Segoe UI', size: 72, color: '#ffffff', bold: true, italic: false, uppercase: false,
  align: 'center', lineHeight: 1.15, letterSpacing: 0, maxWidth: 0.86,
  strokeColor: '#000000', strokeWidth: 0, bgColor: '#000000', bgOpacity: 0, bgPadding: 18, bgRadius: 14,
  shadow: true, shadowColor: 'rgba(0,0,0,0.6)', highlightColor: '#ffd400', highlightMode: 'none',
});

export const defaultCrop = (): Crop => ({ l: 0, t: 0, r: 0, b: 0 });
export const defaultFrame = (): Frame => ({ shape: 'rect', radius: 0, feather: 0, shadow: 0, border: 0, borderColor: '#ffffff' });
export const defaultMask = (type: MaskType = 'circle'): Mask => ({ type, x: 0, y: 0, w: 0.6, h: type === 'mirror' ? 0.4 : 0.6, rotation: 0, feather: 0, radius: 0, invert: false });
export const defaultShape = (partial: Partial<ShapeStyle> = {}): ShapeStyle => ({
  type: 'rect', w: 0.5, h: 0.2, fill: '#ffffff', fill2: '#1d3fd8', gradient: 'none', angle: 90,
  stroke: '', strokeWidth: 8, radius: 24, dash: 0, head: 46, curve: 0, texture: 0, ...partial,
});

export function newSegment(kind: Segment['kind'], partial: Partial<Segment> = {}): Segment {
  return {
    id: uid(), kind, start: 0, duration: 5, srcStart: 0, speed: 1, volume: 1, muted: false, fadeIn: 0, fadeOut: 0,
    transform: defaultTransform(), flipH: false, flipV: false, blend: 'normal', adjust: defaultAdjust(), chroma: defaultChroma(),
    keyframes: [], animIn: { type: 'none', duration: 0.4 }, animOut: { type: 'none', duration: 0.4 },
    transitionIn: { type: 'none', duration: 0.5 },
    ...partial,
  };
}

export function newTrack(kind: TrackKind, name?: string): Track {
  return { id: uid(), kind, name: name ?? kind[0].toUpperCase() + kind.slice(1), segments: [], muted: false, hidden: false, locked: false };
}

export function newProject(): Project {
  return {
    version: 1, name: 'Untitled', width: 1080, height: 1920, fps: 30, background: '#000000',
    materials: [],
    tracks: [newTrack('text', 'Text'), newTrack('video', 'Main video'), newTrack('audio', 'Audio')],
  };
}

export const TEXT_PRESETS: { name: string; style: Partial<TextStyle> }[] = [
  { name: 'Plain', style: {} },
  { name: 'Bold title', style: { size: 110, font: 'Segoe UI Black', uppercase: true, strokeWidth: 0, shadow: true } },
  { name: 'Outline', style: { size: 90, font: 'Impact', strokeColor: '#000000', strokeWidth: 10, shadow: false } },
  { name: 'Box', style: { size: 64, color: '#111111', bgColor: '#ffffff', bgOpacity: 1, shadow: false } },
  { name: 'Yellow pop', style: { size: 96, font: 'Segoe UI Black', color: '#ffd400', strokeColor: '#000000', strokeWidth: 8 } },
  { name: 'Neon', style: { size: 88, color: '#7cf8ff', shadow: true, shadowColor: 'rgba(0,220,255,0.95)' } },
  { name: 'Lower third', style: { size: 48, align: 'left', bgColor: '#e63946', bgOpacity: 0.95, shadow: false, bold: true } },
  { name: 'Serif', style: { size: 80, font: 'Georgia', italic: true, bold: false } },
  // editorial / documentary look: quiet sans lines + one huge serif keyword
  { name: 'Editorial line', style: { text: 'quiet line of words', size: 46, font: 'Inter', weight: 500, bold: false, letterSpacing: -0.6, shadow: true, shadowColor: 'rgba(0,0,0,0.35)', wordAnim: 'settle', wordAnimDur: 0.3 } },
  { name: 'Serif keyword', style: { text: 'keyword', size: 150, font: 'Cormorant Garamond', weight: 500, bold: false, letterSpacing: -4, lineHeight: 0.9, shadow: true, shadowColor: 'rgba(0,0,0,0.35)' } },
  { name: 'Emphasis line', style: { text: 'in the *limbic system*', size: 46, font: 'Inter', weight: 400, bold: false, letterSpacing: -0.6, emWeight: 700, shadow: true, shadowColor: 'rgba(0,0,0,0.3)', wordAnim: 'fade' } },
  { name: 'Quote', style: { text: '“All I did was roll my eyes.”', size: 84, font: 'Cormorant Garamond', weight: 500, bold: false, letterSpacing: -2, lineHeight: 1, shadow: false, wordAnim: 'blur', wordAnimDur: 0.35 } },
  { name: 'Blue on paper', style: { text: 'hate each *other.*', size: 96, font: 'Cormorant Garamond', weight: 500, bold: false, color: '#1d3fd8', letterSpacing: -3, lineHeight: 0.95, shadow: false, emColor: '#5b7cff' } },
];

export const CAPTION_STYLES: { name: string; style: Partial<TextStyle> }[] = [
  { name: 'Clean', style: { size: 64, font: 'Segoe UI', bold: true, strokeWidth: 6, strokeColor: '#000000', shadow: false, highlightMode: 'none' } },
  { name: 'Word pop', style: { size: 74, font: 'Segoe UI Black', uppercase: true, strokeWidth: 8, highlightColor: '#ffd400', highlightMode: 'color' } },
  { name: 'Highlight box', style: { size: 66, font: 'Segoe UI Black', strokeWidth: 0, shadow: true, highlightColor: '#7c3aed', highlightMode: 'box' } },
  { name: 'Bounce', style: { size: 72, font: 'Impact', strokeWidth: 8, highlightColor: '#22d3ee', highlightMode: 'scale' } },
  { name: 'Subtitle bar', style: { size: 52, font: 'Segoe UI', bold: false, bgOpacity: 0.65, bgColor: '#000000', shadow: false, highlightMode: 'none' } },
  // words appear one by one as they are spoken, *key words* in bold (documentary style)
  { name: 'Word reveal', style: { size: 46, font: 'Inter', weight: 500, bold: false, letterSpacing: -0.6, strokeWidth: 0, shadow: true, shadowColor: 'rgba(0,0,0,0.35)', highlightMode: 'none', wordAnim: 'settle', wordAnimDur: 0.28, upcoming: 0, emWeight: 700 } },
  { name: 'Soft reveal', style: { size: 48, font: 'Inter', weight: 500, bold: false, letterSpacing: -0.5, strokeWidth: 0, shadow: true, shadowColor: 'rgba(0,0,0,0.35)', highlightMode: 'none', wordAnim: 'fade', wordAnimDur: 0.3, upcoming: 0.28, emWeight: 700 } },
];

export const FONTS = ['Inter', 'Cormorant Garamond', 'Bodoni Moda', 'Segoe UI', 'Segoe UI Variable Display', 'Segoe UI Black', 'Segoe UI Semibold', 'Sitka Banner', 'Sitka Heading', 'Sitka Display', 'Constantia', 'Arial', 'Arial Black', 'Impact', 'Bahnschrift', 'Georgia', 'Times New Roman', 'Trebuchet MS', 'Verdana', 'Tahoma', 'Comic Sans MS', 'Consolas', 'Cambria', 'Calibri', 'Candara', 'Franklin Gothic Medium', 'Nirmala UI'];
/** Fallbacks used when a bundled web font is not available on this PC. */
export const FONT_FALLBACK: Record<string, string> = { 'Inter': 'Segoe UI Variable Display', 'Cormorant Garamond': 'Sitka Banner', 'Bodoni Moda': 'Sitka Banner' };
