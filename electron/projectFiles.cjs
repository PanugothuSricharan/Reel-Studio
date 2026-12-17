// Every project keeps the files the app makes for it in its own folder, so deleting a project frees that space:
//
//   Projects/My reel/My reel.reelproj      the project (new projects are made like this)
//   Projects/My reel/Cache/                preview copies (proxies), thumbnails + waveforms, rough cut analysis:
//                                          safe to delete, rebuilt when needed
//   Projects/My reel/Media/                files the project uses that the app made: stabilized clips, cleaned
//                                          or enhanced voice
//
// A project file that sits loose in a folder (older projects) gets "<name> files/" next to it instead.
// The user's own footage is never copied or moved.
const fs = require('fs');
const path = require('path');

module.exports = function projectFiles({ userData }) {
  const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  /** True when the project has a folder of its own (Projects/<name>/<name>.reelproj). */
  const ownFolder = (f) => path.basename(path.dirname(f)).toLowerCase() === path.basename(f, '.reelproj').toLowerCase();
  /** The folder holding a project's Cache and Media. */
  const dataDir = (f) => {
    if (!f) return path.join(userData, 'untitled project');
    return ownFolder(f) ? path.dirname(f) : path.join(path.dirname(f), `${path.basename(f, '.reelproj')} files`);
  };
  const sub = (f, ...parts) => { const d = path.join(dataDir(f), ...parts); fs.mkdirSync(d, { recursive: true }); return d; };

  /** Move a file (also across drives). */
  const move = (a, b) => {
    fs.mkdirSync(path.dirname(b), { recursive: true });
    try { fs.renameSync(a, b); } catch { fs.copyFileSync(a, b); fs.unlinkSync(a); }
  };

  /** In a project's JSON: materials under oldDir now live under newDir. */
  function relocate(p, oldDir, newDir) {
    const o = path.resolve(oldDir).toLowerCase() + path.sep;
    let n = 0;
    for (const m of p.materials || []) {
      if (!m.path || !path.resolve(m.path).toLowerCase().startsWith(o)) continue;
      m.path = path.join(newDir, path.resolve(m.path).slice(o.length));
      m.url = `media://local/${encodeURIComponent(m.path.replace(/\\/g, '/'))}`;
      n++;
    }
    return n;
  }

  /** Materials whose file is missing but which exist in this project's own Media folder (same place under it, else same name). */
  function relink(p, f) {
    const media = path.join(dataDir(f), 'Media');
    const lost = (p.materials || []).filter((m) => m.path && !fs.existsSync(m.path));
    if (!lost.length || !fs.existsSync(media)) return 0;
    const files = fs.readdirSync(media, { recursive: true }).map(String);
    let n = 0;
    for (const m of lost) {
      const tail = m.path.split(/[\\/]Media[\\/]/i).pop().replace(/\//g, '\\').toLowerCase(), base = path.basename(m.path).toLowerCase();
      const hit = files.find((x) => x.toLowerCase() === tail) ?? files.find((x) => path.basename(x).toLowerCase() === base);
      if (!hit) continue;
      m.path = path.join(media, hit);
      m.url = `media://local/${encodeURIComponent(m.path.replace(/\\/g, '/'))}`;
      n++;
    }
    return n;
  }

  /** Is everything in a project's own folder ours (the project, its backup, Cache, Media)? */
  function onlyOurs(dir, f) {
    const base = path.basename(f).toLowerCase();
    try { return fs.readdirSync(dir).every((x) => [base, `${base}.bak`, 'cache', 'media'].includes(x.toLowerCase())); } catch { return false; }
  }

  /** Where a new project goes: its own folder inside the projects folder. */
  function newProjectPath(projectsDir, base) {
    let n = 1, f, d;
    do { const nm = `${base}${n > 1 ? ' ' + n : ''}`; d = path.join(projectsDir, nm); f = path.join(d, `${nm}.reelproj`); n++; } while (fs.existsSync(d) || fs.existsSync(f));
    fs.mkdirSync(d, { recursive: true });
    return f;
  }

  /** Things to send to the Recycle Bin when a project is deleted. */
  function trashList(f) {
    const dir = path.dirname(f);
    if (ownFolder(f) && onlyOurs(dir, f)) return [dir];
    const out = [f];
    if (fs.existsSync(`${f}.bak`)) out.push(`${f}.bak`);
    const d = dataDir(f);
    if (ownFolder(f)) { for (const s of ['Cache', 'Media']) if (fs.existsSync(path.join(d, s))) out.push(path.join(d, s)); }
    else if (fs.existsSync(d)) out.push(d);
    return out;
  }

  /**
   * Rename a project to `clean`: the file, and its folder (own folder) or its "<name> files" folder.
   * Returns { target, oldData, newData } (data dirs differ when they moved, so material paths must follow).
   */
  function renamePlan(f, clean) {
    if (ownFolder(f)) {
      const parent = path.dirname(path.dirname(f));
      let n = 1, d;
      do { d = path.join(parent, `${clean}${n > 1 ? ' ' + n : ''}`); n++; } while (fs.existsSync(d) && !same(d, path.dirname(f)));
      return { dir: d, target: path.join(d, `${path.basename(d)}.reelproj`) };
    }
    let target = path.join(path.dirname(f), `${clean}.reelproj`);
    if (!same(target, f) && fs.existsSync(target)) { let n = 2; do { target = path.join(path.dirname(f), `${clean} ${n++}.reelproj`); } while (fs.existsSync(target)); }
    return { dir: null, target };
  }

  return { same, ownFolder, dataDir, sub, move, relocate, relink, newProjectPath, trashList, renamePlan };
};
