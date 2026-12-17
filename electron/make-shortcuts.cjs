// Makes the Start menu and desktop shortcuts for Reel Studio (run: electron.exe electron/make-shortcuts.cjs).
const { app, shell } = require('electron');
const path = require('path');
const root = path.join(__dirname, '..');
app.whenReady().then(() => {
  const link = {
    target: process.execPath,                       // node_modules/electron/dist/electron.exe
    args: `"${root}" --prod`,
    cwd: root,
    description: 'Reel Studio video editor',
    icon: path.join(__dirname, 'assets', 'icon.ico'), iconIndex: 0,
    appUserModelId: 'TechyBoyCharan.ReelStudio',   // same ID as the window, so they share one taskbar button
  };
  const places = [
    path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Reel Studio.lnk'),
    path.join(app.getPath('desktop'), 'Reel Studio.lnk'),
  ];
  for (const p of places) console.log(shell.writeShortcutLink(p, 'create', link) ? 'made' : 'FAILED', p);
  app.quit();
});
