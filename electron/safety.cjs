// Project file safety: crash-proof writes, version history, crash recovery and a log of file operations.
//
// - Every save goes to a temporary file that is flushed to disk before it replaces the project, so a crash or
//   power cut leaves either the old file or the new one, never half of one.
// - Before a project file is replaced, its current contents go into its version history
//   (userData/history/<id>/), at most one automatic version every 5 minutes, plus a version before anything
//   risky (most clips removed, restore, rename, delete). Identical versions are not stored twice.
// - While a project has unsaved edits, the app writes them to userData/recovery every few seconds; after a
//   crash they are offered back at the next start.
// - Deletes, renames, restores and refused saves are written to userData/logs/file-ops.log.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

module.exports = function safety(userData) {
  const dir = (...p) => { const d = path.join(userData, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const key = (f) => crypto.createHash('sha1').update(path.resolve(f).toLowerCase()).digest('hex').slice(0, 16);
  const hash = (s) => crypto.createHash('sha1').update(s).digest('hex');
  const KEEP = 60;            // versions kept per project
  const AUTO_GAP = 5 * 60e3;  // at most one automatic version per 5 minutes

  function log(msg) {
    try { fs.appendFileSync(path.join(dir('logs'), 'file-ops.log'), `${new Date().toISOString()}  ${msg}\n`); } catch {}
  }

  /** Write text to a file so that a crash never leaves a half-written file. */
  function atomicWrite(file, text) {
    const tmp = `${file}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeSync(fd, text, 0, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  }

  /** Clips and length of a project's JSON (null if it isn't a readable project). */
  function summary(json) {
    try {
      const p = JSON.parse(json);
      if (!p || p.version !== 1 || !Array.isArray(p.tracks)) return null;
      let clips = 0, duration = 0;
      for (const t of p.tracks) for (const s of t.segments || []) { clips++; duration = Math.max(duration, s.start + s.duration); }
      return { name: p.name, clips, duration };
    } catch { return null; }
  }

  const histDir = (file) => dir('history', key(file));
  function versions(file) {
    let names = [];
    try { names = fs.readdirSync(histDir(file)).filter((n) => n.endsWith('.reelproj')); } catch {}
    return names.sort().reverse(); // newest first (names start with the time)
  }

  /**
   * Keep the file's current contents as a version. reason 'auto' is skipped when the last version is less than
   * 5 minutes old; any reason is skipped when the contents equal the last version.
   */
  function snapshot(file, reason, text) {
    try {
      if (text == null) { if (!fs.existsSync(file)) return null; text = fs.readFileSync(file, 'utf8'); }
      if (!summary(text)) return null; // never keep an unreadable file as a version
      const d = histDir(file);
      const last = versions(file)[0];
      if (last) {
        const lastTime = Number(last.slice(0, 13));
        if (reason === 'auto' && Date.now() - lastTime < AUTO_GAP) return null;
        if (hash(fs.readFileSync(path.join(d, last), 'utf8')) === hash(text)) return null;
      }
      fs.writeFileSync(path.join(d, 'source.txt'), path.resolve(file));
      const name = `${Date.now()}_${reason.replace(/[^a-z-]/gi, '')}.reelproj`;
      atomicWrite(path.join(d, name), text);
      const all = versions(file);
      for (const old of all.slice(KEEP)) try { fs.unlinkSync(path.join(d, old)); } catch {}
      if (reason !== 'auto') log(`version kept (${reason}): ${file}`);
      return name;
    } catch (e) { log(`could not keep a version of ${file}: ${e.message}`); return null; }
  }

  /** A project's versions, newest first, with what each contains. */
  function history(file) {
    const d = histDir(file);
    return versions(file).map((n) => {
      const [t, reason] = n.replace('.reelproj', '').split('_');
      let info = null;
      try { info = summary(fs.readFileSync(path.join(d, n), 'utf8')); } catch {}
      return { id: n, time: Number(t), reason: reason || 'auto', ...(info || { name: '?', clips: 0, duration: 0 }) };
    });
  }

  function readVersion(file, id) {
    if (!/^\d{13}_[a-z-]*\.reelproj$/i.test(id)) throw new Error('Unknown version');
    return fs.readFileSync(path.join(histDir(file), id), 'utf8');
  }

  /** Put a version back as the project file (the current file is kept as a version first). */
  function restore(file, id) {
    const text = readVersion(file, id);
    if (!summary(text)) throw new Error('That version is damaged');
    snapshot(file, 'before-restore');
    atomicWrite(file, text);
    log(`restored ${id}: ${file}`);
  }

  /** Version history follows a project when its file is renamed. */
  function moveHistory(from, to) {
    try {
      const a = path.join(userData, 'history', key(from)), b = path.join(userData, 'history', key(to));
      if (!fs.existsSync(a)) return;
      if (fs.existsSync(b)) { for (const n of fs.readdirSync(a)) fs.renameSync(path.join(a, n), path.join(b, n)); fs.rmdirSync(a); }
      else fs.renameSync(a, b);
      fs.writeFileSync(path.join(b, 'source.txt'), path.resolve(to));
    } catch (e) { log(`could not move history ${from} -> ${to}: ${e.message}`); }
  }

  /**
   * Save project JSON over `file` safely. Refuses JSON that isn't a project. Keeps a version of what is being
   * replaced (an extra one when most of the clips would disappear).
   */
  function saveProject(file, json) {
    const next = summary(json);
    if (!next) { log(`refused to save unreadable project data: ${file}`); throw new Error('The project data is damaged, so it was not saved. Nothing on disk was changed.'); }
    if (fs.existsSync(file)) {
      const cur = fs.readFileSync(file, 'utf8');
      const before = summary(cur);
      const bigLoss = before && before.clips >= 3 && next.clips <= before.clips / 2;
      snapshot(file, bigLoss ? 'before-big-change' : 'auto', cur);
      try { fs.copyFileSync(file, `${file}.bak`); } catch {}
    }
    atomicWrite(file, json);
  }

  // ----- crash recovery: unsaved edits, written every few seconds while there are any -----
  const recFile = (file) => path.join(dir('recovery'), `${file ? key(file) : 'untitled'}.json`);
  function recoveryWrite(file, json) {
    if (!summary(json)) return false;
    atomicWrite(recFile(file), JSON.stringify({ filePath: file ? path.resolve(file) : null, time: Date.now(), json }));
    return true;
  }
  function recoveryClear(file) { try { fs.unlinkSync(recFile(file)); } catch {} }
  /** Unsaved edits left by a crash, newer than the saved file (stale ones are removed). */
  function recoveryList() {
    const out = [];
    let names = [];
    try { names = fs.readdirSync(dir('recovery')).filter((n) => n.endsWith('.json')); } catch {}
    for (const n of names) {
      const f = path.join(dir('recovery'), n);
      try {
        const r = JSON.parse(fs.readFileSync(f, 'utf8'));
        const info = summary(r.json);
        let stale = !info;
        if (!stale && r.filePath && fs.existsSync(r.filePath)) {
          const saved = fs.readFileSync(r.filePath, 'utf8');
          stale = saved === r.json || fs.statSync(r.filePath).mtimeMs > r.time;
        }
        if (stale) { fs.unlinkSync(f); continue; }
        out.push({ filePath: r.filePath, time: r.time, json: r.json, ...info });
      } catch { try { fs.unlinkSync(f); } catch {} }
    }
    return out.sort((a, b) => b.time - a.time);
  }

  return { log, atomicWrite, summary, snapshot, history, readVersion, restore, moveHistory, saveProject, recoveryWrite, recoveryClear, recoveryList };
};
