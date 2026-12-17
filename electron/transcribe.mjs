// Word-level transcription for captions.
// Usage: node transcribe.mjs <video-or-audio> <out.json> [language, default auto]
// Output: {"words":[{"text","startMs","endMs"}]}.
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import engine from './engine.cjs';

const [input, output, language = 'auto'] = process.argv.slice(2);
if (!input || !output) {
  console.error('Usage: node transcribe.mjs <video-or-audio> <out.json> [language]');
  process.exit(1);
}

engine.needWhisper();
const {WHISPER: whisper, MODEL: model} = engine;
const tmp = mkdtempSync(join(tmpdir(), 'transcribe-'));

const run = (cmd, args) => {
  const r = spawnSync(cmd, args, {encoding: 'utf8', maxBuffer: 1 << 28});
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} failed (${r.status}):\n${r.stderr.slice(-2000)}`);
  return r.stderr;
};

try {
  const wav = join(tmp, 'audio.wav');
  run('ffmpeg', ['-y', '-i', input, '-vn', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav]);

  // Pauses, so a word after a pause starts when speech resumes.
  const log = run('ffmpeg', ['-i', wav, '-af', 'silencedetect=n=-40dB:d=0.25', '-f', 'null', '-']);
  const speechStarts = [...log.matchAll(/silence_end: ([\d.]+)/g)].map((m) => Math.round(m[1] * 1000));

  // -dtw gives accurate token end times; it needs flash attention off (-nfa).
  run(whisper, ['-m', model, '-f', wav, '-l', language, '-nfa', '-dtw', 'large.v3.turbo', '-ojf', '-of', join(tmp, 'out')]);

  // Tokens can split a multi-byte character (Hindi, Telugu...), so join raw bytes before decoding.
  const json = JSON.parse(readFileSync(join(tmp, 'out.json'), 'latin1'));
  const decode = (s) => Buffer.from(s, 'latin1').toString('utf8');
  const words = [];
  for (const segment of json.transcription) {
    for (const token of segment.tokens) {
      if (token.text.startsWith('[_')) continue;
      const last = words.at(-1);
      const punctuation = /^\s*[.,!?;:'"…-]+$/.test(token.text);
      if (!last || (token.text.startsWith(' ') && !punctuation)) {
        words.push({raw: token.text, endMs: token.t_dtw * 10});
      } else {
        last.raw += token.text;
        if (!punctuation) last.endMs = token.t_dtw * 10;
      }
    }
  }

  let previousEnd = 0;
  const result = words.map(({raw, endMs}) => {
    const resumed = speechStarts.filter((s) => s > previousEnd && s < endMs).at(-1);
    const word = {text: decode(raw).trim(), startMs: resumed ?? previousEnd, endMs};
    previousEnd = endMs;
    return word;
  });

  writeFileSync(output, JSON.stringify({words: result}, null, 2));
  console.log(`${result.length} words -> ${output}`);
} finally {
  rmSync(tmp, {recursive: true, force: true});
}
