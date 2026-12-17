// Where the speech-to-text engine (whisper.cpp and its model) lives. It is about 600 MB or more, so it is not in the
// repository; README.md says how to add it. Looked for in this order: RS_ENGINE_DIR, the shared _engine folder next to
// the app folder, then engine/ inside the app folder.
const path = require('node:path');
const fs = require('node:fs');

const own = path.resolve(__dirname, '..', 'engine');
const places = [process.env.RS_ENGINE_DIR, path.resolve(__dirname, '..', '..', '_engine'), own].filter(Boolean);
const whisperIn = (d) => path.join(d, 'whisper', 'bin', 'Release', 'whisper-cli.exe');
const ENGINE_DIR = places.find((d) => fs.existsSync(whisperIn(d))) || own;
const WHISPER = whisperIn(ENGINE_DIR);
const MODEL = path.join(ENGINE_DIR, 'whisper', 'models', 'ggml-large-v3-turbo-q5_0.bin');

/** Throws a message the user can act on when the engine or its model is missing. */
function needWhisper() {
  for (const f of [WHISPER, MODEL]) if (!fs.existsSync(f)) throw new Error(`Speech-to-text is not set up: ${f} is missing. See "Captions and rough cut" in README.md`);
}
module.exports = { ENGINE_DIR, WHISPER, MODEL, needWhisper };
