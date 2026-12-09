# Run Clipper on your PC with VS Code

This guide takes a Windows PC from nothing to Clipper running, debugging and testing in VS Code.

## Short answer: you need no .env file

Clipper reads none of its keys from environment variables or a `.env` file. Every key and setting goes in the app's **Setup page**:

- **Keys** (Claude API key and the MongoDB connection string) are saved encrypted with Windows' own protection (DPAPI) in `%APPDATA%\Clipper\secrets.json`.
- **Other settings** go in `%APPDATA%\Clipper\settings.json`.

Both files are outside the repo, so nothing you type can end up in a commit. (`.env*`, `secrets.json` and `settings.json` are in `.gitignore` anyway, just in case.)

## Keys and settings you'll enter

| What | Needed for | Where to get it | Where it goes |
|---|---|---|---|
| **Claude API key** | Auto-clipping (Claude judges each moment). Without it, only the hotkey clips. | console.anthropic.com > API Keys > Create key. Add a little credit under Billing; the default model, Claude Haiku 5.5, costs roughly a few cents per hour of stream. | Setup > 2. Claude API key |
| **YouTube channel or live link** | Link mode | Your channel's address, e.g. `https://www.youtube.com/@yourchannel` | Setup > 1. YouTube channel |
| **MongoDB connection string** | Saving the clip list and reviews | For MongoDB Atlas: Connect > Drivers shows the `mongodb+srv://...` string. For a local MongoDB, the default `mongodb://127.0.0.1:27017/clipper` works. | Setup > 3. Database (Connect and save) |
| Paths to `ffmpeg.exe`, `ffprobe.exe`, `yt-dlp.exe`, `whisper-cli.exe` and the whisper model | Cutting clips, link mode, speech | The installs below. Clipper finds them by itself on PATH and in `C:\tools` (for example `C:\tools\whisper\whisper-cli.exe` and `C:\tools\whisper\ggml-base.en.bin`). | Setup > Advanced, only if Clipper can't find them |

Keys only for publishing releases (not for running locally): `GH_TOKEN`, plus `CSC_LINK` and `CSC_KEY_PASSWORD` if you sign the installer. These go in the GitHub repo under Settings > Secrets and variables > Actions, never in a file.

## 1. Install the tools

All of these are free.

1. **Git** from git-scm.com.
2. **Node.js 22 LTS** from nodejs.org (the Windows installer). Check in a new terminal: `node -v`.
3. **VS Code** from code.visualstudio.com.
4. **ffmpeg** (includes ffprobe): from gyan.dev, download "ffmpeg-release-essentials.zip" and unzip to `C:\tools\ffmpeg`. Add `C:\tools\ffmpeg\bin` to your PATH (Start > "Edit the system environment variables" > Environment Variables > Path > New). Check: `ffmpeg -version`.
5. **yt-dlp** (for link mode): download `yt-dlp.exe` from the releases page of github.com/yt-dlp/yt-dlp into `C:\tools` and add `C:\tools` to PATH. Check: `yt-dlp --version`. Update it now and then with `yt-dlp -U`.
   Also install **Deno** (free), which newer yt-dlp needs to read YouTube video streams: `winget install DenoLand.Deno`, then open a new terminal and check `deno --version`. Clipper also finds a `deno.exe` placed next to `yt-dlp.exe`.
6. **MongoDB Community Server** from mongodb.com/try/download/community (MSI). Keep "Install MongoD as a Service" ticked so it starts with Windows. MongoDB Compass comes with it if you want to look at the data.
7. **whisper.cpp** (optional, for speech): from the releases page of github.com/ggml-org/whisper.cpp, download the Windows zip that contains `whisper-cli.exe`. Get the model file `ggml-base.en.bin` from the whisper.cpp models page on Hugging Face. Put both in `C:\tools\whisper`.

Open a new terminal after changing PATH so it picks up the change.

## 2. Get the code

```
git clone https://github.com/iutkarsh077/clipper.git
cd clipper
code .
```

The repo is private, so Git asks you to sign in to GitHub the first time (a browser window opens).

When VS Code opens, accept "Install recommended extensions": Vitest (run and debug tests) and MongoDB for VS Code (browse the database).

In VS Code's terminal (Ctrl+`):

```
npm install
```

## 3. Run it

```
npm run dev
```

The Clipper window opens. Changes to the window's code reload by themselves; changes to the main process restart the app.

Then fill in the Setup page:

1. **YouTube channel:** paste your channel link and press Check.
2. **Claude API key:** paste it and press Check and save. Clipper checks the key with a free request (it lists models) before saving it.
3. **Database:** paste your MongoDB Atlas connection string and press Connect and save. Clipper connects first, then saves the string encrypted and starts using it.
4. **Clips:** the clips folder and the hotkey, if you want to change them.
5. Press **Save settings**.

Tool paths are filled in by themselves when Clipper starts. If the page warns that a tool wasn't found, open **Advanced** and set its full path there. Advanced also has the clip length and the trigger and score thresholds.

In link mode, Clipper checks the link every minute. Once the channel is live, the Dashboard shows "Recording" and clips appear on the Clips page. The hotkey Ctrl+Shift+C clips the last 60 seconds at any time.

### YouTube Shorts

Every clip is also saved as a 9:16 (1080x1920) Short next to it, as `name.short.mp4`; the 16:9 clip stays. Claude picks the layout from the frames it already looked at: the facecam on top and the gameplay below when a webcam is visible, a 9:16 slice around the action, or the whole frame on a blurred background. The title shows at the top for the first 4 seconds and the streamer's speech (from Whisper) runs as captions. On the Clips page, switch between **Short (9:16)** and **Original (16:9)**, and copy the title and description (with hashtags) for YouTube. After a rename, **Remake Short** burns the new title in. Turn Shorts off under Setup > 4. Clips.

For auto clips the layout, title and description come in the same answer that picked the clip, so they cost nothing extra. A manual clip asks Claude once more with 6 frames, about $0.0004 on Claude Haiku 5.5. Without a Claude key, manual clips get the blurred whole-frame layout and no description. Captions need whisper-cli and its model.

## 4. Debug in VS Code

The repo includes `.vscode/launch.json`. In the Run and Debug panel (Ctrl+Shift+D):

- **Debug All** starts the app with breakpoints working in both the main process (`src/main`) and the window (`src/renderer`).
- **Debug Main Process** only the main process.
- **Debug current test file** runs the test file you have open, with breakpoints.

App logs print in the terminal and the Debug Console.

## 5. Test

```
npm test           # all tests (about a minute)
npm run typecheck  # TypeScript check
```

The tests need `ffmpeg` and `ffprobe` on PATH. They don't need MongoDB, OBS, YouTube or a Claude key, and they spend nothing. You can also run single tests from the Vitest panel (the flask icon).

Handy extras:

- `npm run mock-obs` starts a fake OBS, so you can try OBS mode without OBS.
- `npm run replay -- <path to signals.jsonl>` replays a saved stream's signals to tune the trigger (see the README).

## 6. Build an installer (optional)

```
npm run dist:win
```

The installer lands in `dist\`. Without a code-signing certificate Windows SmartScreen warns on first run; press "More info" > "Run anyway".

## If something's wrong

- **"Could not reach MongoDB"**: open Services (Win+R, `services.msc`) and start "MongoDB Server". Then restart Clipper.
- **Link says "isn't live"** while you are live: run `yt-dlp -U`, then press Check again. If yt-dlp says YouTube wants a sign-in, wait a while and try again.
- **"The channel is live now, but yt-dlp couldn't get the video stream"**: install Deno as in step 5, restart Clipper, and press Check again. If it still fails, run `yt-dlp -U`.
- **A Short says "no title or captions"**: your ffmpeg build can't draw subtitles. Use a full build such as the gyan.dev "full" or "essentials" build, which include libass.
- **No automatic clips**: the Live page lists every moment the trigger picked, with Claude's score and reason, or why Claude wasn't asked (for example no Claude key). A moment is clipped when Claude's score reaches "Claude score needed to cut". When the score stays above the trigger line, moments 20 s apart are merged into one, so Claude is asked about every 2 minutes.
- **Chat per minute stays at 0**: look at the "Chat:" line under the status pills. It says how many chat messages were read and how late they arrive. If it says no messages after a minute, the VS Code terminal has a "No chat messages after 60 s" line with what yt-dlp reported; run `yt-dlp -U` and restart Clipper.
- **"Could not run yt-dlp" or "ffmpeg not found"**: put the full path to the .exe on the Setup page, or fix PATH and reopen VS Code.
- **Claude key rejected**: make sure the key is from console.anthropic.com and that the account has credit.
