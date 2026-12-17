import type { ShapeStyle } from '../model/types';

let noiseTile: HTMLCanvasElement | null = null;
/** A small tile of paper-like noise (soft speckles + faint fibres), made once. */
function noise(): HTMLCanvasElement {
  if (noiseTile) return noiseTile;
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d')!;
  const img = g.createImageData(256, 256);
  let s = 1234567;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = 128 + (rnd() - 0.5) * 90;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  g.globalAlpha = 0.08; g.strokeStyle = '#fff';
  for (let i = 0; i < 40; i++) { g.beginPath(); const x = rnd() * 256, y = rnd() * 256; g.moveTo(x, y); g.lineTo(x + (rnd() - 0.5) * 120, y + (rnd() - 0.5) * 40); g.stroke(); }
  noiseTile = c;
  return c;
}

/**
 * Draw a shape layer into a canvas sized to it, in render pixels.
 * `scale` = render px per project px; `cw`, `ch` = canvas size in project px. `draw` = 0..1 share drawn (draw-on).
 */
export function drawShape(target: HTMLCanvasElement, sh: ShapeStyle, cw: number, ch: number, scale: number, draw: number) {
  const ctx = target.getContext('2d')!;
  const line = sh.type === 'line' || sh.type === 'arrow';
  const bg = sh.type === 'background';
  const sw = sh.strokeWidth * scale;
  const head = sh.type === 'arrow' ? sh.head * scale : 0;
  const w = Math.max(2, (bg ? cw : sh.w * cw) * scale);
  const len = w;
  const bend = sh.curve * len * 0.35;
  const h = line ? Math.max(sw, head) : Math.max(2, (bg ? ch : sh.h * ch) * scale);
  const pad = Math.ceil(bg ? 0 : line ? Math.max(sw, head) + Math.abs(bend) : sw / 2 + 2);
  const W = Math.ceil(w + pad * 2), H = Math.ceil(h + pad * 2);
  if (target.width !== W || target.height !== H) { target.width = W; target.height = H; } else ctx.clearRect(0, 0, W, H);
  ctx.save();
  ctx.translate(pad, pad);

  const paint = (): string | CanvasGradient => {
    if (sh.gradient === 'none' || !sh.fill2) return sh.fill;
    if (sh.gradient === 'radial') {
      const g = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.max(w, h) * 0.75);
      g.addColorStop(0, sh.fill); g.addColorStop(1, sh.fill2);
      return g;
    }
    const a = ((sh.angle - 90) * Math.PI) / 180, r = Math.hypot(w, h) / 2;
    const g = ctx.createLinearGradient(w / 2 - Math.cos(a) * r, h / 2 - Math.sin(a) * r, w / 2 + Math.cos(a) * r, h / 2 + Math.sin(a) * r);
    g.addColorStop(0, sh.fill); g.addColorStop(1, sh.fill2);
    return g;
  };
  const d = Math.max(0, Math.min(1, draw));

  if (line) {
    const y = h / 2;
    const x1 = 0, x2 = len - head * 0.6;
    const cx = (x1 + x2) / 2, cy = y + bend;
    // draw-on: reveal from left to right
    if (d < 1) { ctx.beginPath(); ctx.rect(-pad, -pad, pad + len * d + 1, H + pad); ctx.clip(); }
    ctx.strokeStyle = sh.stroke || sh.fill || '#ffffff';
    ctx.lineWidth = sw; ctx.lineCap = 'round';
    if (sh.dash > 0) ctx.setLineDash([sh.dash * scale, sh.dash * scale * 0.8]);
    ctx.beginPath(); ctx.moveTo(x1, y); ctx.quadraticCurveTo(cx, cy, x2, y); ctx.stroke();
    if (head > 0 && d > 0.85) {
      ctx.setLineDash([]);
      const k = Math.min(1, (d - 0.85) / 0.15 + (d >= 1 ? 1 : 0));
      const ang = Math.atan2(y - cy, x2 - cx);
      ctx.translate(len, y); ctx.rotate(ang); ctx.scale(k, k);
      ctx.fillStyle = sh.stroke || sh.fill || '#ffffff';
      ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(-head, -head * 0.55); ctx.lineTo(-head * 0.78, 0); ctx.lineTo(-head, head * 0.55); ctx.closePath(); ctx.fill();
    }
    ctx.restore();
    return;
  }

  const path = () => {
    ctx.beginPath();
    if (sh.type === 'ellipse') ctx.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    else if (bg) ctx.rect(0, 0, w, h);
    else (ctx as any).roundRect(0, 0, w, h, Math.min(sh.radius * scale, w / 2, h / 2));
  };
  if (sh.fill) {
    path();
    ctx.globalAlpha = sh.stroke && d < 1 ? d : 1; // outline draws on, fill fades in with it
    ctx.fillStyle = paint();
    ctx.fill();
    if (sh.texture > 0) {
      ctx.save(); path(); ctx.clip();
      ctx.globalCompositeOperation = 'overlay';
      ctx.globalAlpha = Math.min(1, sh.texture);
      ctx.fillStyle = ctx.createPattern(noise(), 'repeat')!;
      ctx.fillRect(0, 0, w, h);
      // gentle light falloff, like a lit sheet of paper
      ctx.globalCompositeOperation = 'source-atop';
      const v = ctx.createRadialGradient(w * 0.45, h * 0.35, 0, w / 2, h / 2, Math.max(w, h) * 0.8);
      v.addColorStop(0, 'rgba(255,255,255,0.05)'); v.addColorStop(1, `rgba(0,0,0,${0.22 * sh.texture})`);
      ctx.fillStyle = v; ctx.fillRect(0, 0, w, h);
      ctx.restore();
    }
    ctx.globalAlpha = 1;
  }
  if (sh.stroke && sw > 0) {
    path();
    ctx.strokeStyle = sh.stroke; ctx.lineWidth = sw; ctx.lineCap = 'round';
    const per = sh.type === 'ellipse' ? Math.PI * (3 * (w + h) / 2 - Math.sqrt((3 * w / 2 + h / 2) * (w / 2 + 3 * h / 2))) : 2 * (w + h);
    if (sh.dash > 0 && d >= 1) ctx.setLineDash([sh.dash * scale, sh.dash * scale * 0.8]);
    else if (d < 1) ctx.setLineDash([per * d, per + 1]);
    ctx.stroke();
  }
  ctx.restore();
}
