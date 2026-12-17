// One pointer drag on the timeline, done the same way for every tool (move, trim, box select, markers):
//  - a click never becomes a drag until the pointer has travelled a few pixels
//  - the timeline scrolls by itself when the pointer is held near an edge, and the drag follows the scroll
//  - it always ends: on release, when the button is found up (released outside the window), or when the window loses
//    focus; Esc puts everything back
//  - keyboard shortcuts wait until the drag is over, so nothing edits the project under it
export interface DragPoint { dx: number; dy: number; x: number; y: number; alt: boolean }
interface Handlers {
  move: (p: DragPoint) => void;
  /** moved = false: it was only a click. cancelled = Esc. */
  end: (r: { moved: boolean; cancelled: boolean }) => void;
  start?: () => void;
  scroller?: HTMLElement | null;
  head?: number;        // width of the fixed track-name column
  threshold?: number;
}
let active = false;
export const isDragging = () => active;

export function dragSession(e: { clientX: number; clientY: number; pointerId?: number }, h: Handlers) {
  const x0 = e.clientX, y0 = e.clientY, el = h.scroller ?? null;
  const sx0 = el?.scrollLeft ?? 0, sy0 = el?.scrollTop ?? 0;
  let last = { x: x0, y: y0, alt: false }, moved = false, done = false, raf = 0;
  active = true;
  const fire = () => h.move({ x: last.x, y: last.y, alt: last.alt, dx: last.x - x0 + (el ? el.scrollLeft - sx0 : 0), dy: last.y - y0 + (el ? el.scrollTop - sy0 : 0) });
  const scroll = () => {
    if (done || !el) return;
    const r = el.getBoundingClientRect(), E = 36;
    const push = (over: number) => Math.sign(over) * Math.min(22, 2 + Math.abs(over) * 0.45);
    const right = last.x - (r.right - E), left = last.x - (r.left + (h.head ?? 0) + 14);
    const down = last.y - (r.bottom - 18), up = last.y - (r.top + 30);
    const a = el.scrollLeft, b = el.scrollTop;
    if (right > 0) el.scrollLeft += push(right); else if (left < 0 && a > 0) el.scrollLeft += push(left);
    if (down > 0) el.scrollTop += push(down) / 2; else if (up < 0 && b > 0) el.scrollTop += push(up) / 2;
    if (el.scrollLeft !== a || el.scrollTop !== b) fire();
    raf = requestAnimationFrame(scroll);
  };
  const onMove = (ev: PointerEvent) => {
    if (e.pointerId !== undefined && ev.pointerId !== e.pointerId) return;
    if (ev.buttons === 0) { finish(false); return; }
    last = { x: ev.clientX, y: ev.clientY, alt: ev.altKey };
    if (!moved) {
      if (Math.hypot(last.x - x0, last.y - y0) < (h.threshold ?? 4)) return;
      moved = true;
      h.start?.();
      raf = requestAnimationFrame(scroll);
    }
    fire();
  };
  const finish = (cancelled: boolean) => {
    if (done) return;
    done = true; active = false;
    cancelAnimationFrame(raf);
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    window.removeEventListener('blur', onUp);
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('selectstart', noNative, true);
    window.removeEventListener('dragstart', noNative, true);
    h.end({ moved, cancelled });
  };
  // the browser's own text selection / text dragging would take the pointer away and end the drag early
  const noNative = (ev: Event) => ev.preventDefault();
  window.getSelection()?.removeAllRanges();
  const onUp = () => finish(false);
  const onKey = (ev: KeyboardEvent) => {
    if (['Shift', 'Control', 'Alt', 'Meta'].includes(ev.key)) return;
    ev.preventDefault(); ev.stopImmediatePropagation();
    if (ev.key === 'Escape') finish(true);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
  window.addEventListener('blur', onUp);
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('selectstart', noNative, true);
  window.addEventListener('dragstart', noNative, true);
}
