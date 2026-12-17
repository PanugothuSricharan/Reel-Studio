// Small line icons (our own drawings), 20px on a 24 grid.
const P: Record<string, string> = {
  media: 'M4 5h16v14H4z M4 9h16 M9 5v4 M15 5v4 M10 12.5l4 2.2-4 2.3z',
  audio: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z M10 15.5a1.6 1.6 0 1 1-3.2 0 1.6 1.6 0 0 1 3.2 0z M10 15.5V8l6-1.5v7.5 M16 14a1.6 1.6 0 1 1-3.2 0 1.6 1.6 0 0 1 3.2 0z',
  text: 'M5 6V4.5h14V6 M12 4.5V19 M9 19h6',
  sticker: 'M12 3a9 9 0 1 0 9 9h-5a4 4 0 0 1-4-4z M12 3l9 9 M8.5 10.5h.01 M9 15c1.5 1.3 3.5 1.3 5 0',
  effects: 'M12 3l1.8 4.6L18.5 9l-4.7 1.4L12 15l-1.8-4.6L5.5 9l4.7-1.4z M18 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z M6 15.5l.6 1.4 1.4.6-1.4.6L6 19.5l-.6-1.4-1.4-.6 1.4-.6z',
  transitions: 'M4 5l8 7-8 7z M20 5l-8 7 8 7z',
  filters: 'M9 8a5 5 0 1 0 0 10 5 5 0 0 0 0-10z M15 8a5 5 0 1 0 0 10 5 5 0 0 0 0-10z M12 3.5a5 5 0 1 0 0 10 5 5 0 0 0 0-10z',
  adjust: 'M4 7h9 M17 7h3 M15 5v4 M4 17h3 M11 17h9 M9 15v4 M4 12h5 M13 12h7 M11 10v4',
  play: 'M8 5v14l11-7z',
  pause: 'M7 5h3.5v14H7z M13.5 5H17v14h-3.5z',
  undo: 'M9 14L4 9l5-5 M4 9h10a6 6 0 0 1 0 12h-3',
  redo: 'M15 14l5-5-5-5 M20 9H10a6 6 0 0 0 0 12h3',
  split: 'M9 4v16 M15 4v16 M5 8l4 4-4 4 M19 8l-4 4 4 4',
  delete: 'M5 7h14 M10 7V4.5h4V7 M7 7l1 13h8l1-13 M10.5 11v5 M13.5 11v5',
  duplicate: 'M8 8h12v12H8z M4 16V4h12',
  flip: 'M12 3v18 M9 6L3 18h6z M15 6l6 12h-6z',
  rotate: 'M20 12a8 8 0 1 1-2.3-5.6 M20 4v4.5h-4.5',
  crop: 'M7 3v14h14 M3 7h14v14',
  freeze: 'M12 3v18 M4.5 7.5l15 9 M19.5 7.5l-15 9',
  magnet: 'M6 4v8a6 6 0 0 0 12 0V4h-4v8a2 2 0 0 1-4 0V4z M6 8h4 M14 8h4',
  snap: 'M4 12h6 M14 12h6 M12 4v16 M7 9l-3 3 3 3 M17 9l3 3-3 3',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1 M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  guides: 'M3 12h18 M12 3v18 M5 5h14v14H5z',
  fit: 'M4 9V4h5 M20 9V4h-5 M4 15v5h5 M20 15v5h-5 M8 12h8',
  zoomIn: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M16 16l4.5 4.5 M8 11h6 M11 8v6',
  zoomOut: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M16 16l4.5 4.5 M8 11h6',
  lock: 'M6 11h12v9H6z M8.5 11V8a3.5 3.5 0 0 1 7 0v3',
  unlock: 'M6 11h12v9H6z M8.5 11V8a3.5 3.5 0 0 1 6.8-1.2',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z M12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
  eyeOff: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z M4 20L20 4',
  volume: 'M4 9h4l5-4v14l-5-4H4z M16 9a4 4 0 0 1 0 6 M18.5 6.5a7.5 7.5 0 0 1 0 11',
  mute: 'M4 9h4l5-4v14l-5-4H4z M16 9.5l5 5 M21 9.5l-5 5',
  fullscreen: 'M4 9V4h5 M20 9V4h-5 M4 15v5h5 M20 15v5h-5',
  menu: 'M4 7h16 M4 12h16 M4 17h16',
  keyboard: 'M3 6h18v12H3z M6 9.5h1 M9.5 9.5h1 M13 9.5h1 M16.5 9.5h1 M6 13h1 M16.5 13h1 M9 15.5h6',
  export: 'M12 15V4 M8 8l4-4 4 4 M5 13v6h14v-6',
  sparkle: 'M12 2.5l2 6.2 6.5 0-5.2 3.9 2 6.3L12 15l-5.3 3.9 2-6.3L3.5 8.7h6.5z',
  diamond: 'M12 4l8 8-8 8-8-8z',
  reset: 'M4 12a8 8 0 1 0 2.4-5.7 M4 4v5h5',
  select: 'M5 3l13 8-6 1.5L9 19z',
  blade: 'M6 4l12 16 M14.5 9.5l3-3a2 2 0 0 0-3-3l-3 3 M6.5 17.5a2 2 0 1 0 0 .01',
  plus: 'M12 5v14 M5 12h14',
  close: 'M6 6l12 12 M18 6L6 18',
  chevron: 'M7 10l5 5 5-5',
  send: 'M4 12l16-8-6 16-2.5-6.5z',
  extract: 'M4 6h10v7H4z M4 16h16 M4 19h12 M17 6l3 3-3 3',
  disable: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z M5.6 5.6l12.8 12.8',
  folder: 'M3 6h6l2 2h10v11H3z',
  cover: 'M5 19l3-1 10-10-2-2L6 16z M14 6l2 2',
  compact: 'M4 6h16 M4 10h16 M4 14h16 M4 18h16',
  ripple: 'M4 6v12 M10 6v12 M10 12h9 M16 9l3 3-3 3',
  roll: 'M12 4v16 M4 12h5 M15 12h5 M6.5 9.5L4 12l2.5 2.5 M17.5 9.5L20 12l-2.5 2.5',
  slip: 'M3 7h18v10H3z M8 12h8 M10 10l-2 2 2 2 M14 10l2 2-2 2',
  slide: 'M3 8v8 M21 8v8 M7 7h10v10H7z M3 12h2 M19 12h2',
  thumbs: 'M3 6h5v5H3z M10 6h5v5h-5z M17 6h4v5h-4z M3 15h18 M3 18h12',
  style: 'M4 4h10v6H4z M14 7h5v5h-8v3 M9.5 15h3v6h-3z',
  search: 'M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13z M15.5 15.5L20 20',
  grid: 'M4 4h7v7H4z M13 4h7v7h-7z M4 13h7v7H4z M13 13h7v7h-7z',
  list: 'M4 6h16 M4 12h16 M4 18h16',
  sort: 'M7 4v16 M4 7l3-3 3 3 M17 20V4 M14 17l3 3 3-3',
  marker: 'M6 3h12v11l-6 6-6-6z',
};

export function Icon({ name, size = 18, className, title }: { name: keyof typeof P | string; size?: number; className?: string; title?: string }) {
  const d = P[name] ?? P.plus;
  const filled = name === 'play' || name === 'pause' || name === 'diamond';
  return (
    <svg className={`ico ${className ?? ''}`} width={size} height={size} viewBox="0 0 24 24" aria-hidden={title ? undefined : true}
      fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
      {title && <title>{title}</title>}
      <path d={d} />
    </svg>
  );
}
