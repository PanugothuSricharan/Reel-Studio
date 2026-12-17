# Reel Studio

A desktop video editor for vertical reels (1080 × 1920), made for Windows. It has a multi-track timeline, captions, masks, keyframes, transitions, speed curves, automatic rough cuts, voice clean-up, a loudness bar and fast export.

Your videos and projects stay on your own computer. Only the online tools you choose to use (listed in step 8) send anything out.

---

## What you need

| | |
|---|---|
| Computer | Windows 10 or 11, 64-bit |
| Memory | 8 GB works, 16 GB is better for 4K phone footage |
| Free space | About 1.5 GB for the editor and its tools. Add 0.6 GB for captions, or about 2 GB with the NVIDIA version |
| Graphics card | Not required. With an NVIDIA, Intel or AMD GPU, export is faster |
| Internet | For the setup, and later only for the online tools |

Setup has 5 main steps. Steps 6 to 8 are optional extras.

**How to type the commands:** press Start, type `PowerShell`, open it, then paste one command at a time and press Enter. Wait for each one to finish.

---

## Setup

### Step 1: Install the tools

```powershell
winget install -e --id Git.Git
```
```powershell
winget install -e --id OpenJS.NodeJS.LTS
```
```powershell
winget install -e --id Gyan.FFmpeg
```

- **Git** downloads this code.
- **Node.js** builds and runs the app.
- **FFmpeg** reads, converts and exports the videos.

If Windows asks for permission, choose Yes.

**Now close PowerShell and open it again.** It does not see the new tools until you do.

Check that all three work. Each command should print a version number:

```powershell
git --version
```
```powershell
node --version
```
```powershell
ffmpeg -version
```

> No `winget`? Install "App Installer" from the Microsoft Store, or download the tools from [git-scm.com](https://git-scm.com), [nodejs.org](https://nodejs.org) and [gyan.dev](https://www.gyan.dev/ffmpeg/builds/).

### Step 2: Download Reel Studio

This puts it in a `Reel-Studio` folder inside your user folder:

```powershell
cd $HOME
```
```powershell
git clone https://github.com/PanugothuSricharan/Reel-Studio.git
```
```powershell
cd Reel-Studio
```

All the commands below must be run inside this folder. If you open a new PowerShell window later, run `cd $HOME\Reel-Studio` first.

### Step 3: Install the app's parts

```powershell
npm.cmd install
```

This can take a few minutes. Warnings are normal, also the ones about "install scripts". Only lines that say `npm error` are a problem.

It also gets Electron, the window the app runs in. Near the end you should see `Electron is ready.` To check it, this should say `True`:

```powershell
Test-Path node_modules\electron\dist\electron.exe
```

> Type `npm.cmd`, not `npm`. On a new Windows PC, PowerShell blocks plain `npm` with a "running scripts is disabled" error.

### Step 4: Build it

```powershell
npm.cmd run build
```

It should end with `✓ built in …`.

### Step 5: Start it

```powershell
npm.cmd start
```

The Reel Studio window opens. Keep PowerShell open while you use the app this way.

**Make a desktop icon**, so you never need PowerShell to start it:

```powershell
npx.cmd electron electron/make-shortcuts.cjs
```

This adds **Reel Studio** to the desktop and the Start menu. Don't move or rename the `Reel-Studio` folder after this. If you do, run the command again.

The editor is now ready. You can import, cut, add text and export.

---

## Optional extras

### Step 6: Captions and rough cut

**Auto captions** and **Rough cut** listen to your voice with Whisper. It runs on your own computer, free and offline. It is too big for GitHub, so you add it once.

**6a.** Install the Microsoft runtime that Whisper needs:

```powershell
winget install -e --id Microsoft.VCRedist.2015+.x64
```

**6b.** Make the folders (run this inside the `Reel-Studio` folder):

```powershell
mkdir engine\whisper\bin, engine\whisper\models
```

**6c.** Download Whisper. Choose **one**.

Any computer (9 MB, uses the processor, slower):

```powershell
curl.exe -L -o engine\whisper.zip https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip
```

Computers with an NVIDIA graphics card (736 MB, much faster):

```powershell
curl.exe -L -o engine\whisper.zip https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-win-cuda-12.4.0-x64.zip
```

**6d.** Unpack it:

```powershell
tar.exe -xf engine\whisper.zip -C engine\whisper\bin
```

**6e.** Download the speech model (574 MB):

```powershell
curl.exe -L -o engine\whisper\models\ggml-large-v3-turbo-q5_0.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin
```

**6f.** Check it. Both lines should say `True`:

```powershell
Test-Path engine\whisper\bin\Release\whisper-cli.exe
```
```powershell
Test-Path engine\whisper\models\ggml-large-v3-turbo-q5_0.bin
```

The folder must look like this:

```
Reel-Studio
└─ engine
   └─ whisper
      ├─ bin
      │  └─ Release
      │     └─ whisper-cli.exe  (and many other files)
      └─ models
         └─ ggml-large-v3-turbo-q5_0.bin
```

You can delete `engine\whisper.zip` now. Close Reel Studio and open it again.

### Step 7: Download videos from a link

To paste a link and bring the video in as B-roll:

```powershell
winget install -e --id yt-dlp.yt-dlp
```

Only download videos you are allowed to use. Private posts, and some Instagram posts, do not work.

### Step 8: Online tools

Each person uses **their own** account. Nobody's key or login is in this repository, and you should never add yours to it.

| Tool | What it does | What you need |
|---|---|---|
| Adobe Podcast Enhance | Removes echo and noise from a voice | A free Adobe account. Sign in with email, because Google sign-in is blocked inside apps |
| Cleanvoice AI | Cleans a voice automatically | Your own API key from [cleanvoice.ai](https://cleanvoice.ai), pasted in the **Audio** tab |
| Sound effects | Finds free sounds on Openverse | Only internet |
| Claude panel | Edits the timeline when you ask in chat | A Claude plan that includes Claude Code, and `winget install -e --id Anthropic.ClaudeCode`. Then sign in from the panel |
| Copy style | Studies a sample video and writes a style card | The same Claude sign-in |

Adobe Podcast and Cleanvoice upload the sound of the clip you choose. The Claude panel sends your message and the project details to Claude. Copy style sends stills of the sample video to Claude.

---

## Your first reel

1. Open Reel Studio and create a new project.
2. Drag your video into the media panel, then down to the timeline.
3. Optional: click **✂ Rough cut** above the timeline to cut long pauses and repeated takes.
4. Press `Ctrl+B` to split a clip at the playhead. Press `Shift+Del` to delete a piece and close the gap.
5. For captions, open **Text → Auto captions → Generate captions**.
6. Check the volume bar beside the timeline. **Set whole video to -14** gives a good level for Instagram and YouTube.
7. Press `Ctrl+E` to export.

### Copy the style of a video you like

1. Open the **Copy style** tab.
2. Drop a sample video in the box, or paste its link. Up to 1 minute of it is studied. Use **Start at** to pick the part.
3. The cuts, colours and stills appear first. They are measured on your computer.
4. Claude then looks at the stills and writes the style card: colours, fonts, motion, pace, layout and signature moves. This takes a few minutes.

Every style is kept under **Saved styles**. Copy style reads a style. It does not change your timeline.

### Useful shortcuts

| Key | Action |
|---|---|
| `Space` | Play or pause |
| `Ctrl+B` | Split at the playhead |
| `Q` / `W` | Trim the start / end to the playhead |
| `Del` | Delete |
| `Shift+Del` | Delete and close the gap |
| `Ctrl+Z` / `Ctrl+Y` | Undo / redo |
| `Ctrl+L` | Link or unlink video and sound |
| `Ctrl+M` | Mute a clip |
| `Alt` + drag | Copy a clip |
| `Ctrl` + scroll | Zoom the timeline |
| `Ctrl+E` | Export |
| `?` | Show every shortcut |

---

## Where your files are

| What | Where |
|---|---|
| Projects | `Videos\Reel Studio\Projects` |
| Exports | `Videos\Reel Studio`, unless you choose another folder |
| Settings and API keys | `%APPDATA%\Reel Studio` |

Never share the settings folder, because it can contain your API keys.

Projects point to your original videos. If you move or delete an original, the project cannot show it.

---

## Update to a newer version

Close Reel Studio, then run these one by one:

```powershell
cd $HOME\Reel-Studio
```
```powershell
git pull
```
```powershell
npm.cmd install
```
```powershell
npm.cmd run build
```

Your projects and settings are not touched.

---

## Fix common problems

| Problem | Fix |
|---|---|
| `'git'`, `'node'` or `'ffmpeg'` is not recognized | Close PowerShell and open it again. If it still fails, restart the computer |
| "running scripts is disabled on this system" | Type `npm.cmd` and `npx.cmd`, not `npm` and `npx` |
| `npm.cmd install` or the Electron download fails | Check the internet, VPN or antivirus. Delete the `node_modules` folder and do step 3 again |
| "Electron failed to install correctly" | Run `node tools\install-electron.cjs`, then start again |
| The window is blank | The build is missing. Run `npm.cmd run build` |
| Videos don't import or export fails | Run `ffmpeg -version`. If it fails, do step 1 again |
| "Speech-to-text is not set up" | Do step 6. The message shows which file is missing |
| Captions fail straight away | Do step 6a. On an NVIDIA PC, also update the graphics driver, or use the "any computer" download |
| Captions are very slow | Normal without an NVIDIA card. Try a short clip first |
| Export says `CPU` and is slow | Update your graphics driver. The app uses the processor when the GPU encoder does not work |
| 4K preview is not smooth | Choose a lower preview quality. This does not change the export |
| "The downloader (yt-dlp) is not installed" | Do step 7 |
| The desktop icon stopped working | The folder was moved. Run the shortcut command from step 5 again |

---

## For developers

```powershell
npm.cmd run dev
```

This starts the editor with live reload.

| Folder | What is in it |
|---|---|
| `electron/` | Main process: files, FFmpeg, export, Whisper, online tools. Plain `.cjs`, no build needed |
| `src/ui/` | The screens: timeline, inspector, panels |
| `src/engine/` | WebGL preview, playback, text drawing, export frames |
| `src/model/` | Project data, editing actions, undo |
| `tools/` | Setup script that `npm install` runs |

Built with Electron, React, zustand, WebGL2 and FFmpeg.

Optional environment variables: `RS_PROJECTS_DIR` (projects folder) and `RS_ENGINE_DIR` (the folder that contains `whisper`).

## Credits

The fonts Inter, Cormorant Garamond and Bodoni Moda are under the SIL Open Font License. The licence texts are in `electron/assets/fonts`. Speech-to-text uses [whisper.cpp](https://github.com/ggml-org/whisper.cpp). Copy style uses [claude-copy-style](https://github.com/jasonc00person/claude-copy-style) by Jason Cooperson (MIT, see `electron/copystyle/LICENSE`).
