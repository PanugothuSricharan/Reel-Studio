// FFmpeg helpers shared by the main process (audio export, probing) and the window's export engine (preload).
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

// ---------- FFmpeg lookup ----------
function findTool(name) {
  const probe = spawnSync(name, ['-version'], { windowsHide: true });
  if (!probe.error && probe.status === 0) return name;
  const base = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
  try {
    for (const pkg of fs.readdirSync(base).filter((d) => d.startsWith('Gyan.FFmpeg'))) {
      for (const sub of fs.readdirSync(path.join(base, pkg))) {
        const exe = path.join(base, pkg, sub, 'bin', `${name}.exe`);
        if (fs.existsSync(exe)) return exe;
      }
    }
  } catch {}
  return name;
}
const FFMPEG = findTool('ffmpeg');
// FFmpeg 7+ reads a filter graph from a file with -/filter_complex; older builds use -filter_complex_script
const FF_MAJOR = (() => { try { return parseInt(String(spawnSync(FFMPEG, ['-version'], { windowsHide: true }).stdout).match(/version n?(\d+)/)?.[1] ?? '7', 10); } catch { return 7; } })();
const FFPROBE = findTool('ffprobe');

/** FFmpeg inputs + filter graph that mixes every audio piece into [aout]. firstInput = index of the first audio input. */
function audioGraph(audio, firstInput) {
  const inputs = [], filters = [], labels = [];
  // one input per file; asplit feeds every clip (or curve-speed chunk) that uses it
  const paths = [...new Set(audio.map((a) => a.path))];
  // read each file only up to the last moment that is used (a 1 s piece of a long recording must not decode all of it)
  paths.forEach((pth) => inputs.push('-t', (Math.max(...audio.filter((a) => a.path === pth).map((a) => a.srcStart + a.srcDuration)) + 1).toFixed(3), '-i', pth));
  const uses = paths.map((pth) => audio.filter((a) => a.path === pth).length);
  const branch = paths.map(() => 0);
  paths.forEach((_, pi) => {
    if (uses[pi] > 1) filters.push(`[${pi + firstInput}:a]asplit=${uses[pi]}${Array.from({ length: uses[pi] }, (_, k) => `[s${pi}_${k}]`).join('')}`);
  });
  audio.forEach((a, i) => {
    const pi = paths.indexOf(a.path);
    const src = uses[pi] > 1 ? `[s${pi}_${branch[pi]++}]` : `[${pi + firstInput}:a]`;
    const chain = [`atrim=start=${a.srcStart.toFixed(6)}:duration=${a.srcDuration.toFixed(6)}`, 'asetpts=PTS-STARTPTS'];
    // left/right fix (mono files are made stereo first, so both sides exist)
    const PAN = { mix: 'pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0+0.5*c1', left: 'pan=stereo|c0=c0|c1=c0', right: 'pan=stereo|c0=c1|c1=c1' };
    if (PAN[a.channels]) chain.push('aformat=channel_layouts=stereo', PAN[a.channels]);
    let sp = a.speed;
    while (sp > 2) { chain.push('atempo=2'); sp /= 2; }
    while (sp < 0.5) { chain.push('atempo=0.5'); sp /= 0.5; }
    if (Math.abs(sp - 1) > 1e-4) chain.push(`atempo=${sp.toFixed(5)}`);
    if (a.fadeIn > 0) chain.push(`afade=t=in:st=0:d=${a.fadeIn}`);
    if (a.fadeOut > 0) chain.push(`afade=t=out:st=${Math.max(0, a.tgtDuration - a.fadeOut).toFixed(4)}:d=${a.fadeOut}`);
    chain.push(`volume=${a.volume.toFixed(4)}`);
    const ms = Math.max(0, Math.round(a.tgtStart * 1000));
    chain.push(`adelay=${ms}|${ms}`);
    filters.push(`${src}${chain.join(',')}[a${i}]`);
    labels.push(`[a${i}]`);
  });
  if (!labels.length) return null;
  // alimiter: boosted or overlapping clips can add up to more than full volume; hold the peaks instead of clipping them
  // asetpts: FFmpeg 9.1's amix gives broken timestamps after adelay on file inputs (the file's audio ends up
  // unplayable); the mix is one continuous stream from 0, so numbering its samples is exact
  filters.push(`${labels.join('')}amix=inputs=${labels.length}:normalize=0:dropout_transition=0,alimiter=limit=0.89:attack=5:release=50:level=0:latency=1,asetpts=N/SR/TB,apad[aout]`);
  // long graphs (curve speed makes many chunks) go in a file to stay under the command-line limit
  const script = path.join(os.tmpdir(), `reelstudio-audio-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`);
  fs.writeFileSync(script, filters.join(';\n'));
  return { inputs, script, args: [FF_MAJOR >= 7 ? '-/filter_complex' : '-filter_complex_script', script] };
}
const AUDIO_CODEC = { mp3: ['-c:a', 'libmp3lame', '-b:a', '320k'], wav: ['-c:a', 'pcm_s16le'], aac: ['-c:a', 'aac', '-b:a', '256k'], m4a: ['-c:a', 'aac', '-b:a', '256k'] };

module.exports = { findTool, FFMPEG, FFPROBE, FF_MAJOR, audioGraph, AUDIO_CODEC };
