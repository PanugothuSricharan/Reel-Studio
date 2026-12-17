// Runs after `npm install`. Newer npm versions skip Electron's own install script, and on newer Node.js versions that
// script stops halfway through unpacking without an error. This does the same job (checksum included) and unpacks
// with the tar.exe that comes with Windows.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');

if (process.platform !== 'win32') { console.log('Reel Studio is made for Windows: Electron was not set up.'); process.exit(0); }

const pkg = require.resolve('electron/package.json');
const dir = path.dirname(pkg), dist = path.join(dir, 'dist'), exe = 'electron.exe';
const { version } = require(pkg);
const read = (f) => { try { return fs.readFileSync(f, 'utf8').trim().replace(/^v/, ''); } catch { return ''; } };
const ready = () => read(path.join(dist, 'version')) === version && read(path.join(dir, 'path.txt')) === exe && fs.existsSync(path.join(dist, exe));

(async () => {
  if (ready()) { console.log('Electron is ready.'); return; }
  console.log(`Getting Electron ${version} (about 115 MB)...`);
  const { downloadArtifact } = createRequire(pkg)('@electron/get');
  const zip = await downloadArtifact({ version, artifactName: 'electron', platform: 'win32', arch: process.arch, checksums: require(path.join(dir, 'checksums.json')) });
  fs.rmSync(dist, { recursive: true, force: true });
  fs.mkdirSync(dist, { recursive: true });
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  const r = spawnSync(tar, ['-xf', zip, '-C', dist], { stdio: 'inherit', windowsHide: true });
  if (r.error || r.status !== 0) throw r.error || new Error(`Could not unpack ${zip}`);
  fs.writeFileSync(path.join(dir, 'path.txt'), exe);
  if (!ready()) throw new Error('Electron was unpacked but is not complete');
  console.log('Electron is ready.');
})().catch((e) => { console.error(`Electron could not be set up: ${e.message}\nCheck the internet connection, then run: npm.cmd install`); process.exit(1); });
