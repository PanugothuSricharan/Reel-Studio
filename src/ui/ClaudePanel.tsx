import { useEffect, useRef, useState } from 'react';
import { bridge, rebuildAssets } from '../api';
import { useStore } from '../model/store';
import { findSeg, projectDuration } from '../model/ops';
import type { Project } from '../model/types';
import { Icon } from './Icon';

interface Msg { role: 'user' | 'claude' | 'tool' | 'error' | 'info'; text: string }

const SUGGESTIONS = [
  'Remove the silences and bad takes from the main clip',
  'Add captions to the whole video',
  'Add a slow zoom-in on the selected clip',
  'Make the colours warmer on every clip',
];

// Chat history is kept per project (by its file path; unsaved projects share "untitled"), with Claude's
// session id, so reopening a project shows the conversation and Claude still remembers it.
const chatKey = (filePath: string | null) => `rs-claude-chat:${filePath ? filePath.split('\\').join('/').toLowerCase() : 'untitled'}`;
function loadChat(key: string): { msgs: Msg[]; session?: string } | null {
  try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return v && Array.isArray(v.msgs) ? v : null; } catch { return null; }
}
function saveChat(key: string, msgs: Msg[], session?: string) {
  try {
    if (!msgs.length && !session) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify({ msgs: msgs.slice(-300), session, at: Date.now() }));
  } catch { /* storage full: keep going without saving */ }
}

// ----- plan usage (Claude Code reports it with every request) -----
type Usage = { five?: { u: number; resetsAt: number }; week?: { u: number; resetsAt: number }; at: number };
const loadUsage = (): Usage | null => { try { return JSON.parse(localStorage.getItem('rs-claude-usage') || 'null'); } catch { return null; } };
function usageFrom(ev: any): Usage | null {
  const w = ev?.rate_limit_info?.unifiedWindows;
  if (!w) return null;
  const pick = (x: any) => (x && typeof x.utilization === 'number' ? { u: x.utilization, resetsAt: x.resetsAt } : undefined);
  return { five: pick(w.five_hour), week: pick(w.seven_day), at: Date.now() };
}
const resetText = (sec: number, withDay: boolean) => {
  const d = new Date(sec * 1000);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return withDay ? `${d.toLocaleDateString([], { weekday: 'short' })} ${time}` : time;
};
function UsageBar({ label, w, day }: { label: string; w?: { u: number; resetsAt: number }; day: boolean }) {
  const pct = w ? Math.round(w.u * 100) : null;
  return (
    <div className="use-row">
      <div className="use-top"><b>{label}</b><span className="muted">{w ? `Resets ${resetText(w.resetsAt, day)}` : 'Not known yet'}</span><span>{pct === null ? '–' : `${pct}%`}</span></div>
      <div className="use-bar"><div style={{ width: `${pct ?? 0}%` }} className={pct !== null && pct >= 90 ? 'hot' : ''} /></div>
    </div>
  );
}

// ----- time estimate: from how long similar requests took before -----
type Kind = 'captions' | 'cut' | 'enhance' | 'quick' | 'general';
function kindOf(text: string): Kind {
  const t = text.toLowerCase();
  if (/caption|subtitle|transcri/.test(t)) return 'captions';
  if (/silence|bad take|rough cut|retake|filler|\bums?\b|jump cut/.test(t)) return 'cut';
  if (/b-?roll|stock|music|beat/.test(t)) return 'enhance';
  if (/rename|colou?r|warm|cool|zoom|volume|speed|fade|move|delete|remove the|title|text|font|how many|how long|what/.test(t)) return 'quick';
  return 'general';
}
const loadTimes = (): Record<string, number[]> => { try { return JSON.parse(localStorage.getItem('rs-claude-times') || '{}'); } catch { return {}; } };
function estimateSecs(text: string, timelineSecs: number): number {
  const k = kindOf(text);
  const past = (loadTimes()[k] ?? []).slice(-5).sort((a, b) => a - b);
  if (past.length >= 2) return past[Math.floor(past.length / 2)];
  // first guesses, before there is any history: transcription and cutting grow with the video length
  const base: Record<Kind, number> = { quick: 35, general: 75, enhance: 120, captions: 60 + timelineSecs * 0.9, cut: 60 + timelineSecs * 0.8 };
  return Math.round(base[k]);
}
function recordTime(text: string, secs: number) {
  const all = loadTimes(); const k = kindOf(text);
  all[k] = [...(all[k] ?? []), Math.round(secs)].slice(-10);
  localStorage.setItem('rs-claude-times', JSON.stringify(all));
}
const fmtSecs = (s: number) => (s < 60 ? `${Math.max(1, Math.round(s))} s` : `${Math.floor(s / 60)} min${s % 60 >= 10 ? ` ${Math.round(s % 60)} s` : ''}`);
const fmtClock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

function systemPrompt(info: { liveFile: string; toolsDir: string; sfxCli?: string }) {
  const tools = info.toolsDir.replace(/\\/g, '/');
  const sfx = (info.sfxCli ?? '').replace(/\\/g, '/');
  const live = info.liveFile.replace(/\\/g, '/');
  return `You are Claude Code running inside Reel Studio, the user's own CapCut-style video editor on Windows. The user chats with you from a panel in the editor while looking at the timeline.

THE TIMELINE: the open project is saved for you at: ${info.liveFile}
To change the edit, edit that JSON file (read it first, keep it valid JSON, keep "version": 1). When you finish, the editor loads your changes as one undo step (the user can press Ctrl+Z). Don't write other files unless asked.

Project format (all times in seconds):
- materials[]: {id, kind:'video'|'audio'|'image', name, path, url, duration, width, height, fps, hasAudio}. url = "media://local/" + encodeURIComponent(path with forward slashes). Read duration/size/fps with ffprobe; for phone video rotated 90 degrees, width/height are the displayed (swapped) size.
- tracks[]: {id, kind:'video'|'audio'|'text', name, segments[], muted, hidden, locked}. tracks[0] is drawn on top. The last video track is the main track.
- segment: {id, kind:'video'|'image'|'audio'|'text', materialId, start, duration, srcStart, speed, volume (1 = 0 dB), muted, fadeIn, fadeOut, transform {x, y (offset from centre as a fraction of the canvas), scale (1 = fit inside the canvas), rotation (degrees), opacity}, flipH, flipV, blend:'normal', adjust {exposure, brightness, contrast, saturation, vibrance, temperature, tint, highlights, shadows, whites, blacks, fade, sharpen, vignette, grain: each -1..1, 0 = untouched}, chroma {enabled, color [r,g,b 0..1], intensity, shadow, spill}, keyframes [{t (seconds from the clip start), prop:'x'|'y'|'scale'|'rotation'|'opacity', v, ease:'linear'|'ease'}], animIn/animOut {type:'none'|'fade'|'zoomIn'|'zoomOut'|'slideUp'|'slideDown'|'slideLeft'|'slideRight'|'pop'|'spin'|'typewriter', duration}, transitionIn {type:'none'|'dissolve'|'fadeBlack'|'fadeWhite'|'slideLeft'|'slideRight'|'slideUp'|'slideDown'|'wipeLeft'|'wipeRight'|'zoomIn'|'zoomOut'|'circle'|'blur', duration}, text?, words? [{text, start, end}] (caption word timing, relative to the clip start), name?, disabled?, linkedAudioId?, linkedVideoId?}
- Segments on one track must not overlap. srcStart + duration*speed must stay inside the material's duration. New ids: any unique short string.
- Text style: copy an existing text segment's "text" object if there is one, else {"text":"…","font":"Segoe UI","size":72,"color":"#ffffff","bold":true,"italic":false,"uppercase":false,"align":"center","lineHeight":1.15,"letterSpacing":0,"maxWidth":0.86,"strokeColor":"#000000","strokeWidth":0,"bgColor":"#000000","bgOpacity":0,"bgPadding":18,"bgRadius":14,"shadow":true,"shadowColor":"rgba(0,0,0,0.6)","highlightColor":"#ffd400","highlightMode":"none"}. Captions sit around transform.y = 0.25.

TOOLS: ffmpeg and ffprobe are on PATH.
SOUND EFFECTS (Openverse, licence-safe): node "${sfx}" auto "${live}" [--cuts] [--soft|--strong] [--no-titles|--no-transitions|--no-anims] finds the moments (transitions, titles, clips flying in, optional cuts) and places fitting sounds on an "SFX" track in one call: prefer it. One sound: node "${sfx}" search "<words>" [whoosh|swish|pop|click|impact|riser], then node "${sfx}" add "${live}" <seconds> "<words>|id:<id>" [kind] [volume]. Don't read sfx.cjs. Pass on any CREDITS NEEDED lines to the user. Word-level transcription with local Whisper: node "${tools}/transcribe.mjs" <media file> <out.json> [language] writes {"words":[{"text","startMs","endMs"}]} in source time.

THE USER'S RULES: captions have at least 3 words each and stay readable (about 1.2 s or more on screen); sound effects only from the SFX tool above and only when the user asks for them; never render or export unless asked (the user exports from the editor); with raw footage, make a plain rough cut before any styling. Reply briefly in simple English and say what you changed.`;
}

export function ClaudePanel({ onClose }: { onClose: () => void }) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [auth, setAuth] = useState<'checking' | 'in' | 'out' | 'signing'>('checking');
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const pending = useRef<string | null>(null);
  const sendRef = useRef<(t?: string, resend?: boolean) => Promise<void>>(async () => {});
  const [missing, setMissing] = useState(false);
  const session = useRef<string | undefined>(undefined);
  const sent = useRef<{ json: string; project: Project } | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const add = (m: Msg) => setMsgs((x) => [...x, m]);
  const filePath = useStore((s) => s.filePath);
  const [usage, setUsage] = useState<Usage | null>(loadUsage);
  const [showUsage, setShowUsage] = useState(false);
  const [usageBusy, setUsageBusy] = useState(false);
  const run = useRef<{ text: string; t0: number; est: number } | null>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (!busy) return; const t = setInterval(() => setNow(Date.now()), 500); return () => clearInterval(t); }, [busy]);
  const timelineSecs = useStore((s) => projectDuration(s.project));
  const keepUsage = (u: Usage | null) => { if (!u) return; setUsage(u); localStorage.setItem('rs-claude-usage', JSON.stringify(u)); };
  const refreshUsage = async () => {
    if (!bridge || usageBusy) return;
    setUsageBusy(true);
    try { const lines = await bridge.claudeUsage(); for (const l of lines) { try { keepUsage(usageFrom(JSON.parse(l))); } catch {} } }
    finally { setUsageBusy(false); }
  };
  const key = chatKey(filePath);
  const keyRef = useRef(key);
  const loaded = useRef(false);

  // load this project's chat; a project that was just saved for the first time keeps its untitled chat
  useEffect(() => {
    const prev = keyRef.current;
    keyRef.current = key;
    const stored = loadChat(key);
    if (stored) { setMsgs(stored.msgs); session.current = stored.session; }
    else if (loaded.current && prev === chatKey(null) && key !== prev) { localStorage.removeItem(prev); }
    else { setMsgs([]); session.current = undefined; }
    loaded.current = true;
  }, [key]);
  useEffect(() => { if (loaded.current) saveChat(keyRef.current, msgs, session.current); }, [msgs]);

  useEffect(() => {
    void bridge?.claudeStatus().then((r) => { setMissing(!r.exe); setAuth(r.loggedIn ? 'in' : 'out'); });
    if (!bridge) return;
    const offUrl = bridge.onClaudeLoginUrl((u) => setLoginUrl(u));
    const offDone = bridge.onClaudeLoginDone(async (r) => {
      const st = await bridge!.claudeStatus();
      setLoginUrl(null);
      if (st.loggedIn) {
        setAuth('in');
        add({ role: 'info', text: 'Signed in to Claude.' });
        const t = pending.current; pending.current = null;
        if (t) void sendRef.current(t, true);
      } else {
        setAuth('out');
        if (r.code !== null) add({ role: 'error', text: 'Sign-in did not finish. Try again.' });
      }
    });
    return () => { offUrl(); offDone(); };
  }, []);
  const signIn = () => { setAuth('signing'); setLoginUrl(null); void bridge?.claudeLogin().catch((e) => { setAuth('out'); add({ role: 'error', text: (e as Error).message }); }); };
  useEffect(() => { list.current?.scrollTo({ top: list.current.scrollHeight }); }, [msgs]);

  useEffect(() => {
    if (!bridge) return;
    const off1 = bridge.onClaudeEvent((line) => {
      let ev: any;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.session_id && ev.session_id !== session.current) { session.current = ev.session_id; setMsgs((x) => { saveChat(keyRef.current, x, session.current); return x; }); }
      if (ev.type === 'rate_limit_event') { keepUsage(usageFrom(ev)); return; }
      if (ev.type === 'assistant') {
        for (const c of ev.message?.content ?? []) {
          if (c.type === 'text' && c.text?.trim() && !/^not logged in/i.test(c.text.trim())) add({ role: 'claude', text: c.text.trim() });
          else if (c.type === 'tool_use') add({ role: 'tool', text: toolLine(c.name, c.input) });
        }
      } else if (ev.type === 'result' && ev.is_error) {
        const t = String(ev.result ?? 'Claude stopped with an error');
        if (/not logged in|\/login/i.test(t)) { setAuth('out'); return; }
        add({ role: 'error', text: t });
      }
    });
    const off2 = bridge.onClaudeDone(async (r) => {
      setBusy(false);
      const rn = run.current; run.current = null;
      if (rn) {
        const secs = (Date.now() - rn.t0) / 1000;
        if (r.code === 0) recordTime(rn.text, secs);
        add({ role: 'info', text: `${r.code === 0 ? 'Finished' : 'Stopped'} in ${fmtSecs(secs)}${r.code === 0 ? ` (estimate was about ${fmtSecs(rn.est)})` : ''}.` });
      }
      if (r.code !== 0 && r.err.trim() && !/not logged in/i.test(r.err)) add({ role: 'error', text: r.err.trim().split('\n').slice(-4).join('\n') });
      await applyChanges();
    });
    return () => { off1(); off2(); };
  }, []);

  /** Load what Claude wrote into the live file, as one undo step. */
  const applyChanges = async () => {
    const before = sent.current;
    sent.current = null;
    if (!bridge || !before) return;
    const json = await bridge.claudeReadLive();
    if (!json || json === before.json) return;
    let next: Project;
    try {
      next = JSON.parse(json);
      if (next.version !== 1 || !Array.isArray(next.tracks) || !Array.isArray(next.materials)) throw new Error('not a Reel Studio project');
    } catch (e) { add({ role: 'error', text: `Claude's change could not be loaded: ${(e as Error).message}` }); return; }
    const st = useStore.getState();
    if (st.project !== before.project && !confirm('You changed the timeline while Claude was working. Replace it with Claude\'s version?')) return;
    const known = new Set(st.project.materials.map((m) => m.id));
    st.update((p) => { Object.assign(p, next); });
    rebuildAssets(next.materials.filter((m) => !known.has(m.id)));
    add({ role: 'info', text: 'Timeline updated. Press Ctrl+Z to undo it.' });
  };

  const send = async (textIn?: string, resend = false) => {
    const text = (textIn ?? input).trim();
    if (!text || busy || !bridge) return;
    setInput('');
    if (!resend) add({ role: 'user', text });
    const status = await bridge.claudeStatus();
    if (!status.exe) { setMissing(true); return; }
    if (!status.loggedIn) { pending.current = text; setAuth('out'); signIn(); return; }
    const st = useStore.getState();
    const info = await bridge.claudeInfo();
    if (!info.exe) { setMissing(true); add({ role: 'error', text: 'Claude Code was not found on this PC.' }); return; }
    const json = JSON.stringify(st.project, null, 1);
    await bridge.claudeWriteLive(json);
    sent.current = { json, project: st.project };
    const sel = st.selection.map((id) => findSeg(st.project, id)?.seg).filter(Boolean)
      .map((s) => `${s!.id} (${s!.kind}${s!.name ? ` "${s!.name}"` : ''}, ${s!.start.toFixed(2)}–${(s!.start + s!.duration).toFixed(2)} s)`);
    const context = `\n\n[Editor state] Playhead: ${st.time.toFixed(2)} s. Timeline length: ${projectDuration(st.project).toFixed(2)} s. ` +
      `Selected: ${sel.length ? sel.join(', ') : 'nothing'}. In/out range: ${st.inPoint ?? '-'} to ${st.outPoint ?? '-'}. ` +
      `Project file on disk: ${st.filePath ?? 'not saved yet'}. Edit the timeline in ${info.liveFile}.`;
    const cwd = st.filePath ? st.filePath.replace(/[\\/][^\\/]+$/, '') : undefined;
    setBusy(true);
    run.current = { text, t0: Date.now(), est: estimateSecs(text, projectDuration(st.project)) };
    setNow(Date.now());
    try { await bridge.claudeRun({ prompt: text + context, cwd, sessionId: session.current, systemPrompt: systemPrompt(info) }); }
    catch (e) { setBusy(false); sent.current = null; add({ role: 'error', text: (e as Error).message }); }
  };

  sendRef.current = send;

  return (
    <div className="claude">
      <div className="claude-head">
        <Icon name="sparkle" size={16} /> <b>Claude</b><span className="muted"> · edits this timeline</span>
        <span className="grow" />
        <button className={`ghost use-pill${usage?.five && usage.five.u >= 0.9 ? ' hot' : ''}`} title="Plan usage limits" onClick={() => setShowUsage((v) => !v)}>
          {usage?.five ? `${Math.round(usage.five.u * 100)}%` : 'Usage'}
        </button>
        <button className="ghost" title="New conversation" onClick={() => { if (msgs.length && !confirm('Start a new conversation? The chat for this project will be cleared.')) return; session.current = undefined; setMsgs([]); }}>New</button>
        <button className="ghost icon" title="Close" onClick={onClose}><Icon name="close" size={16} /></button>
      </div>
      {showUsage && (
        <div className="use-pop">
          <div className="use-head"><span className="muted">Plan usage limits</span>
            <button className="ghost" disabled={usageBusy} onClick={() => void refreshUsage()}>{usageBusy ? 'Checking…' : 'Refresh'}</button>
          </div>
          <UsageBar label="5-hour limit" w={usage?.five} day={false} />
          <UsageBar label="Weekly · all models" w={usage?.week} day />
          <div className="use-foot muted">{usage ? `Updated ${new Date(usage.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. Updates with every request.` : 'Shows after your first request, or press Refresh.'}</div>
        </div>
      )}
      <div className="claude-list" ref={list}>
        {!bridge && <div className="msg error">Claude needs the desktop app.</div>}
        {missing && <div className="msg error">Claude Code was not found. Install the Claude desktop app or the Claude Code CLI, then reopen Reel Studio.</div>}
        {!msgs.length && !missing && (
          <div className="claude-empty">
            <p>Ask Claude to edit for you. It reads and changes this timeline directly. Every change is one undo step.</p>
            {SUGGESTIONS.map((s) => <button key={s} className="suggest" onClick={() => void send(s)}>{s}</button>)}
          </div>
        )}
        {msgs.map((m, i) => <div key={i} className={`msg ${m.role === 'claude' ? 'bot' : m.role}`}>{m.role === 'claude' ? richText(m.text) : m.text}</div>)}
        {(auth === 'out' || auth === 'signing') && !missing && (
          <div className="msg login">
            {auth === 'out' ? (
              <>
                Sign in to Claude once on this PC to let it edit for you.
                <button className="primary" onClick={signIn}>Sign in</button>
              </>
            ) : (
              <>
                <span><span className="dots" /> Waiting for sign-in…</span>
                <span className="muted">Finish signing in on the Claude page that opened. Reel Studio carries on by itself{pending.current ? ' and sends your message' : ''}.</span>
                <div className="row btns">
                  {loginUrl && <button onClick={() => void bridge?.claudeOpenUrl(loginUrl)}>Open the page again</button>}
                  <button className="ghost" onClick={() => { void bridge?.claudeLoginCancel(); setAuth('out'); }}>Cancel</button>
                </div>
              </>
            )}
          </div>
        )}
        {busy && run.current && (
          <div className="msg info working">
            <span><span className="dots" /> Claude is working… {fmtClock((now - run.current.t0) / 1000)}</span>
            <span className="muted">Usually about {fmtSecs(run.current.est)}</span>
            <div className="use-bar"><div style={{ width: `${Math.min(97, (100 * (now - run.current.t0)) / 1000 / Math.max(1, run.current.est))}%` }} /></div>
          </div>
        )}
      </div>
      {input.trim() && !busy && <div className="claude-est muted">Estimated time: about {fmtSecs(estimateSecs(input, timelineSecs))}</div>}
      <div className="claude-input">
        <textarea rows={3} placeholder="Tell Claude what to change…  (Enter to send, Shift+Enter for a new line)" value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }} />
        {busy
          ? <button onClick={() => void bridge?.claudeStop()}>Stop</button>
          : <button className="primary icon" disabled={!input.trim()} onClick={() => void send()} title="Send"><Icon name="send" size={16} /></button>}
      </div>
    </div>
  );
}

/** **bold** and `code` from Claude's replies, without other markdown. */
function richText(t: string) {
  return t.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, i) =>
    part.startsWith('**') && part.endsWith('**') ? <b key={i}>{part.slice(2, -2)}</b>
      : part.startsWith('`') && part.endsWith('`') ? <code key={i}>{part.slice(1, -1)}</code> : part);
}

function toolLine(name: string, input: any): string {
  const f = (p?: string) => (p ? String(p).split(/[\\/]/).pop() : '');
  if (name === 'Bash') return `▸ Running: ${String(input?.command ?? '').slice(0, 140)}`;
  if (name === 'Edit' || name === 'Write') return `▸ Editing ${f(input?.file_path)}`;
  if (name === 'Read') return `▸ Reading ${f(input?.file_path)}`;
  return `▸ ${name}`;
}
