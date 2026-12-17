// Copy style: drop in a sample video and get a one-page style card of how it is edited. The measuring happens on this
// computer (electron/copystyle.cjs); Claude then looks at the stills and writes the card.
import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { bridge, fileUrl, type StyleInfo } from '../api';
import { useStore } from '../model/store';
import { Icon } from './Icon';

interface S {
  style: StyleInfo | null; job: { text: string; pct?: number; t0: number } | null; error: string | null; needLogin: boolean;
  link: string; from: string; list: { id: string; hasCard: boolean; made: number }[];
}
// kept outside the panel, so the work goes on while another tab is open
const useStyle = create<S>(() => ({ style: null, job: null, error: null, needLogin: false, link: '', from: '', list: [] }));
const set = useStyle.setState;
const VIDEO = /\.(mp4|mov|m4v|webm|mkv)$/i;
const message = (e: unknown) => (e as Error).message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
const refresh = async () => { if (bridge) set({ list: await bridge.styleList() }); };
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

async function work<T>(text: string, fn: () => Promise<T>): Promise<T | null> {
  set({ error: null, job: { text, t0: Date.now() } });
  const off = bridge!.onStyleProgress((p) => set((s) => (s.job ? { job: { ...s.job, text: p.text, pct: p.pct } } : s)));
  try { return await fn(); } catch (e) {
    const m = message(e);
    if (m === 'not-signed-in') set({ needLogin: true });
    else if (m !== 'cancelled') set({ error: m });
    return null;
  } finally { off(); set({ job: null }); void refresh(); }
}

async function writeCard(id: string) {
  if (useStyle.getState().job) return;
  set({ error: null, job: { text: 'Getting Claude ready', t0: Date.now() } });
  const st = await bridge!.claudeStatus().catch(() => ({ exe: null, loggedIn: false }));
  set({ job: null });
  if (!st.exe) { set({ error: 'The style card needs Claude Code, which was not found on this PC. The measurements are ready below.' }); return; }
  if (!st.loggedIn) { set({ needLogin: true }); return; }
  set({ needLogin: false });
  const s = await work('Claude is looking at the stills', () => bridge!.styleRead(id));
  if (!s) return;
  if (useStyle.getState().style?.id === id) set({ style: s });
  useStore.getState().notify('The style card is ready');
}

async function study(src: string) {
  if (!bridge || useStyle.getState().job) return;
  const from = useStyle.getState().from.trim();
  if (from && !/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(from)) { set({ error: 'Write the start time like 0:30' }); return; }
  set({ style: null, needLogin: false });
  const s = await work('Preparing the video', () => bridge!.styleMeasure({ src, from: from || undefined }));
  if (!s) return;
  set({ style: s, link: '', from: '' });
  await writeCard(s.id);
}

async function signIn(id: string) {
  const off = bridge!.onClaudeLoginDone(async () => {
    off();
    if ((await bridge!.claudeStatus()).loggedIn) void writeCard(id); else set({ error: 'Sign-in did not finish. Try again.' });
  });
  try { await bridge!.claudeLogin(); } catch (e) { off(); set({ error: message(e) }); }
}

export function StyleTab({ saved }: { saved: boolean }) {
  const { style, job, error, needLogin, link, from, list } = useStyle();
  const [over, setOver] = useState(false);
  const [, tick] = useState(0);
  const busy = !!job;
  useEffect(() => { void refresh(); }, [saved]);
  useEffect(() => { if (!busy) return; const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, [busy]);
  if (!bridge) return <p className="hint warn">Copy style needs the desktop app.</p>;
  if (saved) return <SavedStyles list={list} />;

  const drop = (e: React.DragEvent) => {
    e.preventDefault(); setOver(false); // prevented = the window does not import it as footage
    const f = [...e.dataTransfer.files];
    if (!f.length || busy) return;
    const v = f.find((x) => VIDEO.test(x.name));
    if (!v) { set({ error: 'Drop a video file (mp4, mov, webm or mkv)' }); return; }
    void study(bridge!.pathForFile(v));
  };
  const go = () => { const u = link.trim(); if (u) void study(/^https?:\/\//i.test(u) ? u : `https://${u}`); };
  return (
    <div className="sc">
      {job ? (
        <div className="sc-job">
          <span><span className="dots" /> {job.text}{job.pct ? ` ${Math.round(job.pct)}%` : '…'}</span>
          <span className="muted">{clock((Date.now() - job.t0) / 1000)}{/^Claude/.test(job.text) ? ' · this can take a few minutes. You can keep editing.' : ''}</span>
          <button className="ghost" onClick={() => void bridge!.styleStop()}>Stop</button>
        </div>
      ) : (
        <>
          <button className={`sc-drop${over ? ' over' : ''}${style ? ' small' : ''}`} onClick={async () => { const p = await bridge!.stylePick(); if (p) void study(p); }}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={drop}>
            <Icon name="style" size={style ? 18 : 26} />
            <b>{style ? 'Study another video' : 'Drop a sample video here'}</b>
            <span>{style ? 'Drop it here or click' : 'or click to choose one'}</span>
          </button>
          <div className="lk-row">
            <Icon name="link" size={14} />
            <input placeholder="Or paste a YouTube or Instagram link" value={link} spellCheck={false} onChange={(e) => set({ link: e.target.value, error: null })}
              onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') go(); }} />
            <button className="primary sm" disabled={!link.trim()} onClick={go}>Study</button>
          </div>
          <div className="row sc-from"><label>Start at</label>
            <input placeholder="0:00" value={from} onChange={(e) => set({ from: e.target.value, error: null })} onKeyDown={(e) => e.stopPropagation()} />
            <span className="muted">Up to 1 minute is studied</span>
          </div>
        </>
      )}
      {error && <p className="hint warn">{error}</p>}
      {style && <StyleView s={style} busy={busy} needLogin={needLogin} />}
      {!style && !job && <p className="hint">You get a style card: colours, fonts, motion, cutting speed, layout and signature moves. The video is measured on this computer. Stills from it are then sent to Claude, which writes the card and uses your Claude plan.</p>}
    </div>
  );
}

function SavedStyles({ list }: { list: S['list'] }) {
  const [open, setOpen] = useState<StyleInfo | null>(null);
  const { job, error, needLogin } = useStyle();
  const notify = useStore((x) => x.notify);
  if (open) return (
    <div className="sc">
      <button className="ghost sc-back" onClick={() => setOpen(null)}>‹ All styles</button>
      {job && <div className="sc-job"><span><span className="dots" /> {job.text}…</span><button className="ghost" onClick={() => void bridge!.styleStop()}>Stop</button></div>}
      {error && <p className="hint warn">{error}</p>}
      <StyleView s={open} busy={!!job} needLogin={needLogin} />
    </div>
  );
  if (!list.length) return <p className="hint">No styles yet. Study a video in “New style”.</p>;
  const show = async (id: string) => { set({ error: null }); try { setOpen(await bridge!.styleGet(id)); } catch (e) { notify(message(e)); void refresh(); } };
  const del = async (id: string) => {
    if (!confirm(`Move the style “${id}” to the Recycle Bin?`)) return;
    try { await bridge!.styleDelete(id); if (useStyle.getState().style?.id === id) set({ style: null }); } catch (e) { notify(message(e)); }
    void refresh();
  };
  return (
    <div className="sc">
      {list.map((x) => (
        <div key={x.id} className="sc-item">
          <button className="ghost" title={x.id} onClick={() => void show(x.id)}>
            <b>{x.id}</b><span>{new Date(x.made).toLocaleDateString()}{x.hasCard ? '' : ' · no style card yet'}</span>
          </button>
          <button className="ghost icon" title="Delete" disabled={!!job} onClick={() => void del(x.id)}><Icon name="delete" size={15} /></button>
        </div>
      ))}
    </div>
  );
}

function StyleView({ s: given, busy, needLogin }: { s: StyleInfo; busy: boolean; needLogin: boolean }) {
  const live = useStyle((x) => (x.style?.id === given.id ? x.style : null));
  const s = live ?? given;
  const notify = useStore((x) => x.notify);
  const swatches = [...(s.colors?.main ?? []), ...(s.colors?.accents ?? [])];
  const copy = (t: string, what: string) => void navigator.clipboard.writeText(t).then(() => notify(`${what} copied`));
  const write = () => { set({ style: s }); if (needLogin) void signIn(s.id); else void writeCard(s.id); };
  return (
    <div className="sc-view">
      <div className="sc-name" title={s.id}>{s.id}</div>
      {s.info && <div className="muted">{s.info.width}×{s.info.height} · studied {clock(s.info.from)} to {clock(s.info.from + s.info.seconds)}</div>}
      {!s.card && !busy && <button className="primary wide" onClick={write}>{needLogin ? 'Sign in to Claude to write the card' : 'Write the style card with Claude'}</button>}
      {s.card && <Card md={s.card} />}
      {s.cuts && (
        <div className="sc-nums">
          <div><b>{s.cuts.count}</b><span>cuts or big changes</span></div>
          <div><b>{s.cuts.per_minute}</b><span>per minute</span></div>
          <div><b>{s.cuts.average_shot} s</b><span>average shot</span></div>
        </div>
      )}
      {!!swatches.length && <>
        <div className="lib-title">Colours in the video <span className="muted">(click to copy)</span></div>
        <div className="sc-cols">{swatches.map((c, i) => <button key={i} title={`${c.hex} · ${c.share}% of the picture`} onClick={() => copy(c.hex, c.hex)}><i style={{ background: c.hex }} />{c.hex}</button>)}</div>
      </>}
      {s.sheets.map((f) => <img key={f} className="sc-sheet" src={fileUrl(f)} alt="Stills of the sample video" loading="lazy" />)}
      <div className="row btns">
        {s.card && <button onClick={() => copy(s.card!, 'Style card')}>Copy card</button>}
        <button onClick={() => void bridge!.styleOpen(s.id)}>Open folder</button>
      </div>
    </div>
  );
}

/** The card's simple markdown: headings, bullets, numbered lines, **bold** and `code`. Colour codes get a swatch. */
function Card({ md }: { md: string }) {
  const rich = (t: string) => t.split(/(\*\*[^*]+\*\*|`[^`]+`|#[0-9a-fA-F]{6}\b)/g).map((p, i) => {
    const plain = p.replace(/`/g, '');
    if (/^#[0-9a-fA-F]{6}$/.test(plain)) return <span key={i} className="sc-hex"><i style={{ background: plain }} />{plain}</span>;
    if (p.startsWith('**') && p.length > 4) return <b key={i}>{p.slice(2, -2)}</b>;
    if (p.startsWith('`') && p.length > 2) return <code key={i}>{plain}</code>;
    return p;
  });
  return (
    <div className="sc-card">
      {md.split(/\r?\n/).map((l, i) => {
        const h = l.match(/^(#{1,4})\s+(.*)/), b = l.match(/^\s*[-*]\s+(.*)/), n = l.match(/^\s*(\d+)\.\s+(.*)/);
        if (!l.trim()) return null;
        if (h) return h[1].length === 1 ? <h3 key={i}>{rich(h[2])}</h3> : <h4 key={i}>{rich(h[2])}</h4>;
        if (b) return <p key={i} className="li">{rich(b[1])}</p>;
        if (n) return <p key={i} className="li">{n[1]}. {rich(n[2])}</p>;
        return <p key={i}>{rich(l)}</p>;
      })}
    </div>
  );
}
