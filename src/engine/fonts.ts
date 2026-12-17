// Web fonts for titles and captions (Inter, Cormorant Garamond, Bodoni Moda; all SIL Open Font License).
// They come with the app (electron/assets/fonts), so nothing is downloaded. If a file is missing the text falls back to a close Windows font (see FONT_FALLBACK).
import { bridge, fileUrl } from '../api';

/** Bumps when a font finishes loading, so cached text pictures are redrawn with the real font. */
export let fontVersion = 0;

const FILES: { family: string; weight: string; style?: string; file: string }[] = [
  { family: 'Inter', weight: '400', file: 'inter-latin-400-normal.woff2' },
  { family: 'Inter', weight: '500', file: 'inter-latin-500-normal.woff2' },
  { family: 'Inter', weight: '500', style: 'italic', file: 'inter-latin-500-italic.woff2' },
  { family: 'Inter', weight: '600', file: 'inter-latin-600-normal.woff2' },
  { family: 'Inter', weight: '700', file: 'inter-latin-700-normal.woff2' },
  { family: 'Inter', weight: '800', file: 'inter-latin-800-normal.woff2' },
  { family: 'Inter', weight: '900', file: 'inter-latin-900-normal.woff2' },
  { family: 'Cormorant Garamond', weight: '400', file: 'cormorant-garamond-latin-400-normal.woff2' },
  { family: 'Cormorant Garamond', weight: '700', file: 'cormorant-garamond-latin-700-normal.woff2' },
  { family: 'Bodoni Moda', weight: '400', file: 'bodoni-moda-latin-400-normal.woff2' },
  { family: 'Bodoni Moda', weight: '700', file: 'bodoni-moda-latin-700-normal.woff2' },
];

let started = false;
export async function loadFonts(onLoaded?: () => void) {
  if (started || typeof document === 'undefined') return;
  started = true;
  let dir = '';
  try { dir = bridge ? (await bridge.claudeInfo()).toolsDir : ''; } catch { /* browser mode */ }
  if (!dir) return;
  const base = dir.replace(/\\/g, '/') + '/assets/fonts/';
  await Promise.all(FILES.map(async (f) => {
    try {
      const face = new FontFace(f.family, `url("${fileUrl(base + f.file)}")`, { weight: f.weight, style: f.style ?? 'normal' });
      await face.load();
      document.fonts.add(face);
      fontVersion++;
    } catch { /* missing file: the fallback font is used */ }
  }));
  onLoaded?.();
}
