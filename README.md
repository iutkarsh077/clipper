# Clipper

![Clipper: auto-clip your livestreams](docs/thumbnail.png)

A Windows app that runs next to OBS while you stream to YouTube. It watches the screen, your mic, game audio and chat, asks Claude whether a moment is worth clipping, and cuts finished MP4 clips from OBS's replay buffer. A hotkey cuts a clip by hand at any time.

Built from the "Auto-clipper technical design (OBS, YouTube Live, Windows)" doc. Electron + React + TypeScript.

## Set up on your PC (Windows, about 15 minutes)

You need a YouTube channel link and a Claude API key. Everything else is free.

**1. Install these** (open a new terminal afterwards):

- **Git** from git-scm.com and **Node.js 22 LTS** from nodejs.org.
- **ffmpeg** from gyan.dev ("ffmpeg-release-essentials.zip"). Unzip it to `C:\tools\ffmpeg` and add `C:\tools\ffmpeg\bin` to your PATH.
- **yt-dlp.exe** from github.com/yt-dlp/yt-dlp (Releases). Put it in `C:\tools`. Then install Deno, which yt-dlp needs: `winget install DenoLand.Deno`.
- **MongoDB Community Server** from mongodb.com/try/download/community, with "Install MongoD as a Service" ticked. (Optional: without it, the clip list resets when Clipper closes. A MongoDB Atlas connection string works too.)

**2. Get the code and start it:**

```
git clone https://github.com/iutkarsh077/clipper.git
cd clipper
npm install
npm run dev
```

**3. Fill in the Setup tab:**

1. **YouTube channel:** paste your channel link, like `https://www.youtube.com/@yourchannel`, and press **Check**.
2. **Claude API key:** create one at console.anthropic.com > API Keys (it needs a little credit under Billing), paste it, and press **Check and save**.
3. **Database:** leave it for a local MongoDB, or paste an Atlas connection string and press **Connect and save**.
4. Press **Save settings**.

**4. Go live.** Clipper checks your link every minute. When the channel is live, the **Live** tab shows "Recording", and clips plus their 9:16 Shorts, with a title and description to copy, appear in the **Clips** tab. **Stop recording** on the Live tab stops it; **Ctrl+Shift+C** clips the last minute by hand.

Speech in clips (whisper.cpp), VS Code debugging and troubleshooting are in [docs/LOCAL_SETUP.md](docs/LOCAL_SETUP.md).

## What you need on the PC

1. **Node.js 20 or newer** (nodejs.org, LTS installer).
2. **OBS Studio 30 or newer.**
3. **ffmpeg and ffprobe** for Windows (gyan.dev "release essentials" build). Unzip somewhere, e.g. `C:\tools\ffmpeg\bin`.
4. **whisper.cpp** Windows release (`whisper-cli.exe`) and the model file **ggml-base.en.bin** (from the whisper.cpp Hugging Face repo). Optional: without it, speech isn't used.
5. **A Claude API key** from your own Claude Console account (console.anthropic.com > API Keys). Optional: without it, only the hotkey clips. The default model is Claude Haiku 5.5, which costs roughly a few cents per hour of stream.
6. **A Google Cloud OAuth client** for reading YouTube chat. Optional: without it, chat isn't used.
7. **MongoDB Community Server** (free, mongodb.com/try/download/community). Install it with "Install MongoDB as a Service" ticked, so it starts with Windows. Clipper connects to `mongodb://127.0.0.1:27017/clipper` by default; change it on the Setup page (section 6) if yours is elsewhere, then restart Clipper.

### Where things are stored

- **Clip videos and thumbnails** are files in your clips folder (default `Videos\Clipper`), one folder per stream. They never leave your PC.
- **The clip list, titles, your keep/delete reviews and Claude's decisions** are in MongoDB, in the `clipper` database (collections `sessions`, `candidates`, `clips`).
- If MongoDB isn't running when Clipper starts, Clipper still cuts clips into the folder, shows a warning, and keeps the list in memory until you close it.

## Two ways to use it

- **Link mode** (default): paste a YouTube channel link (like `https://www.youtube.com/@yourchannel`) or a live video link on the Setup page. Clipper checks the link every minute; when it's live, Clipper records the stream and reads its live chat on this PC, runs the same trigger and Claude judge, and cuts MP4 clips into your clips folder. No OBS, no Google sign-in. It works on any PC, not just the one streaming.
- **OBS mode** (hidden): Clipper runs next to OBS and cuts clips from OBS's Replay Buffer. The Setup page no longer shows it. To use it, set `"sourceMode": "obs"` in `%APPDATA%\Clipper\settings.json`; its settings are described below.

### Link mode setup

1. Download **yt-dlp.exe** (free, open source) from the releases page of github.com/yt-dlp/yt-dlp and put it somewhere, e.g. `C:\tools\yt-dlp.exe`. Clipper finds it on PATH or in `C:\tools` by itself; otherwise set its path under Setup > Advanced. YouTube changes often, so update it now and then with `yt-dlp -U`. Newer yt-dlp also needs **Deno** (free) to read YouTube video streams: `winget install DenoLand.Deno`, or put `deno.exe` next to `yt-dlp.exe`.
2. ffmpeg is needed as in OBS mode. whisper.cpp is optional: with it, Claude also knows what's being said on stream.
3. Paste the channel link, press **Check**, then **Save settings**.

How it works: yt-dlp finds the live stream's address; one ffmpeg process reads it in real time and keeps the last 6 minutes as 10-second pieces in your temp folder, saves a small picture every 2 s for Claude, 5-second audio pieces for whisper, and a loudness feed. yt-dlp also follows the live chat. Clips are cut from the recorded pieces with the same frame-exact cut as OBS mode, and the pieces are deleted when the stream ends.

Things to know:
- Clips start a few seconds behind the real stream, like any viewer's player. Chat lines up with the video by itself, so the "stream latency" setting is only used in OBS mode.
- Only public live streams work (not members-only or private ones).
- Downloading streams you don't own can break YouTube's terms. It's safest to use link mode on your own channel, or with the creator's permission.

## OBS settings (once)

- Tools > WebSocket Server Settings: enable, port 4455, enable authentication, copy the password.
- Settings > Output > Replay Buffer: enable, Maximum Replay Time **300 s**.
- Settings > Output > Recording: format **MKV** (or Hybrid MP4). In Advanced mode, Recording encoder "(Use stream encoder)" so the buffer costs no extra encoding.
- Settings > Output > Streaming: keyframe interval 2 s.

The Setup page checks these once OBS is connected and tells you what to change.

## Google Cloud (for YouTube chat)

1. console.cloud.google.com > new project > APIs & Services > enable **YouTube Data API v3**.
2. OAuth consent screen: External, add your own Google account under **Test users**.
3. Credentials > Create credentials > OAuth client ID > **Desktop app**. Copy the client ID and secret into Clipper's Setup page and press Connect YouTube.

While the consent screen is in "Testing", Google expires the sign-in after 7 days, so you'll need to press Connect again weekly (or publish the app in the consent screen).

## Run it

```
npm install
npm run dev
```

Then open the Setup page: YouTube channel link, Claude API key, MongoDB connection string. Tool paths are found by themselves (Advanced has them if not). When the channel goes live, Clipper starts a session by itself. The hotkey (default Ctrl+Shift+C) saves the last 60 s; Ctrl+Shift+M marks a moment for later tuning.

Clips go to `Videos\Clipper\<session>\` as MP4 + JPG thumbnail. The Clips page lets you watch, rename, trim, keep, rate and delete them.

## Tune the trigger on a real stream

With "Save each stream's signals" on (Setup page), each session writes `signals.jsonl` next to its clips: mic levels, chat, speech and your marks, but no video. Press **Ctrl+Shift+M** during a stream whenever something clip-worthy happens. Afterwards:

```
npm run replay -- "C:\Users\you\Videos\Clipper\<session>\signals.jsonl" --threshold 0.5,0.6,0.7
```

It replays the stream through the trigger engine and shows, per threshold, how many of your marks it caught (within 15 s), which it missed, and how many triggers had no mark. It makes no API calls. Pick the threshold you like and set it on the Setup page.

## Try it without OBS

```
npm run mock-obs -- --port 4455 --replay C:\path\to\any-recording.mkv
```

A fake OBS WebSocket server. Type `start` / `stop` to start and stop the fake stream. Hotkey clips are cut from the MKV you pass.

## Tests

```
npm test
```

The tests need `ffmpeg` and `ffprobe` on PATH. They run against a fake OBS WebSocket server and real ffmpeg, and never call the Claude or YouTube APIs.

## Build an installer

On your Windows PC:

```
npm run dist:win
```

Makes an NSIS installer in `dist/`. To sign it, set `CSC_LINK` (path to your .pfx) and `CSC_KEY_PASSWORD` before building; unsigned installers make Windows SmartScreen warn on first run. (Build it on Windows; on Linux or Mac the last step needs Wine.)

Or let GitHub build it: push a version tag (`git tag v0.1.0 && git push origin v0.1.0`) and the Release workflow builds the installer on a Windows runner and attaches it to a GitHub release. It never runs unless you push a tag or start it from the Actions tab, and it uses your account's Actions minutes.

**Auto-update:** the installed app checks this repo's GitHub releases on start. That works without any token only while the repo is public; while it's private the check fails quietly and the app keeps working.

## What has been tested, and what to check on your PC

Tested on a Linux build machine (108 tests): the trigger engine, chat parsing and the streamList/polling fallback with fake YouTube responses, the mic recorder with a stand-in whisper, the Claude request shape and responses with a stubbed API, and the full stream → trigger → Claude → clip path against a fake OBS server with real ffmpeg, including exact cut offsets. The database code is tested against an in-memory stand-in for MongoDB that checks the exact driver calls. Link mode is tested end to end on a generated stream in real time: recording, the loud moment triggering, the judge being asked, and the clip's first frame matching the audio burst to within a second.

Not tested yet, because they need your PC or your accounts:

- Real OBS 30+ (WebSocket auth, Replay Buffer saves, screenshots, audio meters).
- Your mic through ffmpeg's dshow input and real whisper.cpp transcription speed.
- YouTube sign-in and live chat during a real stream.
- Real Claude API calls (no API key was used and nothing was spent).
- Link mode against real YouTube: yt-dlp finding a live stream, reading its live chat, and ffmpeg reading YouTube's stream address. Locally, the recorder was tested on a generated 30 s stream (including as an HLS playlist), and the chat reader on yt-dlp's chat file format.
- A real MongoDB server (none could be run on the build machine).
- The Electron window itself, the installer and auto-update.
- Hotkey-to-MP4 time: about 10.5 s for a 1080p clip on a slow cloud CPU; the design target is under 10 s.

## Your keys

The Claude API key and MongoDB connection string (and, in OBS mode, the OBS password and Google sign-in) are stored encrypted with Windows' secure storage (Electron safeStorage) in your app data folder. They are never written to settings.json or to this repo.
