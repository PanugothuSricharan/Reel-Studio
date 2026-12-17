// Rough cut analysis: how loud each 10 ms of a clip is, and every spoken word with its time (Whisper on the
// graphics card). The editor decides from these which pauses, retakes and filler sounds to cut.
// Results are cached per file, range and file date in userData/roughcut, so a second run is instant.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

module.exports = function roughcut({ FFMPEG, userData, cacheDir: projectCache, adopt }) {
  const { WHISPER: whisper, MODEL: model, needWhisper } = require('./engine.cjs');
  // results live in the open project's Cache folder (older results in userData/roughcut are moved there)
  const cacheDir = projectCache || (() => { const d = path.join(userData, 'roughcut'); fs.mkdirSync(d, { recursive: true }); return d; });
  let current = null; // the running child process, for cancel

  const exec = (cmd, args, onErr) => new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
    current = p;
    let err = '';
    p.stderr.on('data', (d) => { const s = d.toString(); err += s; if (err.length > 200000) err = err.slice(-100000); onErr?.(s); });
    p.stdout.on('data', (d) => onErr?.(d.toString()));
    p.on('error', reject);
    p.on('close', (c) => { current = null; c === 0 ? resolve(err) : reject(new Error(p.killed ? 'cancelled' : `${path.basename(cmd)} failed (${c}): ${err.slice(-800)}`)); });
  });

  /**
   * Analyse [from, to] seconds of a file. onProgress(0..1, stage). Returns
   * { from, to, step: 0.01, db: number[] (loudness per 10 ms), words: [{ text, start, end }] (seconds, file time) }.
   */
  async function analyze(file, from, to, onProgress = () => {}, lang = 'en') {
    lang = /^[a-z]{2,4}$/.test(lang || '') ? lang : 'en';
    const st = fs.statSync(file);
    from = Math.max(0, Math.floor(from * 100) / 100); to = Math.ceil(to * 100) / 100;
    const key = crypto.createHash('sha1').update(`${path.resolve(file)}|${st.size}|${st.mtimeMs}|${from}|${to}|v6${lang === 'en' ? '' : '|' + lang}`).digest('hex').slice(0, 20);
    const cached = path.join(cacheDir(), `${key}.json`);
    if (adopt) adopt(path.join(userData, 'roughcut', `${key}.json`), cached);
    if (fs.existsSync(cached)) { onProgress(1, 'cached'); return JSON.parse(fs.readFileSync(cached, 'utf8')); }

    needWhisper();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-roughcut-'));
    try {
      onProgress(0.02, 'sound');
      const wav = path.join(tmp, 'a.wav');
      await exec(FFMPEG, ['-y', '-v', 'error', '-ss', String(from), '-t', String(to - from), '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav]);
      // loudness per 10 ms (160 samples at 16 kHz)
      const buf = fs.readFileSync(wav);
      const data = buf.subarray(44);
      const n = Math.floor(data.length / 2), N = 160, db = [];
      for (let i = 0; i + N <= n; i += N) {
        let e = 0;
        for (let j = 0; j < N; j++) { const v = data.readInt16LE((i + j) * 2) / 32768; e += v * v; }
        db.push(Math.round(10 * Math.log10(e / N + 1e-10) * 10) / 10);
      }
      onProgress(0.08, 'words');
      // words with Whisper (-dtw for accurate word ends, needs flash attention off), progress from -pp
      const listen = async (file, base, onPct) => {
        await exec(whisper, ['-m', model, '-f', file, '-l', lang, '-nfa', '-dtw', 'large.v3.turbo', '-pp', '-ojf', '-of', base], (s) => {
          const m = [...s.matchAll(/progress\s*=\s*(\d+)%/g)].pop();
          if (m && onPct) onPct(+m[1] / 100);
        });
        const json = JSON.parse(fs.readFileSync(`${base}.json`, 'latin1'));
        const raw = [];
        for (const seg of json.transcription || []) for (const tok of seg.tokens || []) {
          if (tok.text.startsWith('[_')) continue;
          const last = raw.at(-1);
          const punct = /^\s*[.,!?;:'"…-]+$/.test(tok.text);
          if (!last || (tok.text.startsWith(' ') && !punct)) raw.push({ raw: tok.text, end: tok.t_dtw / 100 });
          else { last.raw += tok.text; if (!punct) last.end = tok.t_dtw / 100; }
        }
        return raw.map((w) => ({ text: Buffer.from(w.raw, 'latin1').toString('utf8').trim(), end: w.end })).filter((w) => w.text);
      };
      let raw = await listen(wav, path.join(tmp, 'out'), (k) => onProgress(0.08 + 0.8 * k, 'words'));

      // Whisper on a long recording leaves out repeated takes, and its word times can drift so a few words are
      // squeezed or dropped (one word "lasting" well over a second while the voice goes on) ("but if you want a clear video... but if you want a
      // clear video feed...") and writes the line once: there the voice goes on for seconds with hardly any
      // words. Listen to each such stretch again on its own, where every take is written down.
      // "voiced" is measured against this recording's own levels (a quiet phone or WhatsApp voice never reaches a fixed -38 dB)
      const sorted = [...db].sort((x, y) => x - y), pc = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? -90;
      const vthr = Math.min(-38, Math.max(pc(0.1) + 8, Math.min(pc(0.1) + 15, pc(0.9) - 18)));
      const voicedFrac = (t0, t1) => { let v = 0, n = 0; for (let i = Math.max(0, Math.round(t0 * 100)); i < Math.min(db.length, Math.round(t1 * 100)); i++, n++) if (db[i] > vthr) v++; return n ? v / n : 0; };
      const regions = [];
      for (let k = 0; k + 1 < raw.length; k++) {
        const g0 = raw[k].end, g1 = raw[k + 1].end;
        if (g1 - g0 > 1.2 && voicedFrac(g0, g1) > 0.45) {
          // the longest quiet moment inside (150 ms+): a second take usually begins after it. Whisper hears two takes
          // of a line as one even on a short clip, so each side of that pause is listened to on its own.
          let best = 0, cut = 0;
          for (let i = Math.round(g0 * 100) + 1, run = 0; i < Math.round(g1 * 100) && i < db.length; i++) {
            run = db[i] <= vthr ? run + 1 : 0;
            if (run > best) { best = run; cut = (i - run / 2) / 100; }
          }
          const r = [Math.max(0, g0 - 1.2), Math.min(to - from, g1 + 0.4), best >= 15 ? cut : 0];
          const last = regions.at(-1);
          if (last && r[0] <= last[1] + 0.5) last[1] = r[1]; else regions.push(r);
        }
      }
      for (let i = 0; i < regions.length; i++) {
        const [r0, r1, cut] = regions[i];
        try {
          const again = [];
          const pieces = cut > r0 + 0.3 && cut < r1 - 0.3 ? [[r0, cut], [cut, r1]] : [[r0, r1]];
          for (let j = 0; j < pieces.length; j++) {
            const [a, b] = pieces[j], part = path.join(tmp, `r${i}-${j}.wav`);
            await exec(FFMPEG, ['-y', '-v', 'error', '-ss', String(a), '-t', String(b - a), '-i', wav, '-c:a', 'pcm_s16le', part]);
            again.push(...(await listen(part, path.join(tmp, `r${i}-${j}`))).map((w) => ({ text: w.text, end: a + w.end })));
          }
          // the inner part of the stretch takes the new words if they say more (the edges overlap the words around)
          // the new words replace the old ones over exactly the span they cover (the two listens can disagree by a
          // few ms on a word at the edge, which must then be kept once, not lost or doubled)
          const add = again.filter((w) => w.end > r0 + 1.0 && w.end <= r1 - 0.2);
          const top = add.length ? add[add.length - 1].end + 0.05 : 0;
          const inner = (w) => w.end > r0 + 1.0 && w.end <= top;
          if (add.length > raw.filter(inner).length) raw = [...raw.filter((w) => !inner(w)), ...add].sort((x, y) => x.end - y.end);
        } catch (e) { if (/cancelled/.test(String(e))) throw e; }
        onProgress(0.88 + 0.1 * ((i + 1) / regions.length), 'words');
      }

      // a word starts where the sound comes back after the previous word (first 10 ms louder than -40 dB)
      const words = [];
      let prev = 0;
      for (const w of raw) {
        let s = prev;
        for (let i = Math.round(prev * 100); i < Math.round(w.end * 100) && i < db.length; i++) if (db[i] > -40) { s = i / 100; break; }
        words.push({ text: w.text, start: +(from + s).toFixed(2), end: +(from + Math.max(s + 0.05, w.end)).toFixed(2) });
        prev = w.end;
      }
      const out = { from, to, step: 0.01, db, words };
      fs.writeFileSync(cached, JSON.stringify(out));
      onProgress(1, 'done');
      return out;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  function cancel() { if (current) { try { current.kill(); } catch {} } }
  return { analyze, cancel };
};
