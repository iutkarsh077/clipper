# Clipper

A Windows app that runs next to OBS while you stream to YouTube. It watches the screen, your mic, game audio and chat, asks Claude whether a moment is worth clipping, and cuts finished MP4 clips from OBS's replay buffer. A hotkey cuts a clip by hand at any time.

Built from the "Auto-clipper technical design (OBS, YouTube Live, Windows)" doc. Electron + React + TypeScript.

## What you need on the PC

1. **Node.js 20 or newer** (nodejs.org, LTS installer).
2. **OBS Studio 30 or newer.**
3. **ffmpeg and ffprobe** for Windows (gyan.dev "release essentials" build). Unzip somewhere, e.g. `C:\tools\ffmpeg\bin`.
4. **whisper.cpp** Windows release (`whisper-cli.exe`) and the model file **ggml-base.en.bin** (from the whisper.cpp Hugging Face repo). Optional: without it, speech isn't used.
5. **A Claude API key** from your own Claude Console account (console.anthropic.com > API Keys). Optional: without it, only the hotkey clips. The default model is Claude Haiku 5.5, which costs roughly a few cents per hour of stream.
6. **A Google Cloud OAuth client** for reading YouTube chat. Optional: without it, chat isn't used.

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

Then open the Setup page: OBS password, API key, YouTube, mic device, ffmpeg/whisper paths. Start streaming in OBS and Clipper starts a session by itself. The hotkey (default Ctrl+Shift+C) saves the last 60 s; Ctrl+Shift+M marks a moment for later tuning.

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

```
npm run dist:win
```

Makes an NSIS installer in `dist/`. To sign it, set `CSC_LINK` (path to your .pfx) and `CSC_KEY_PASSWORD` before building. Auto-update reads GitHub releases of this repo.

## Your keys

The OBS password, Claude API key and Google sign-in are stored encrypted with Windows' secure storage (Electron safeStorage) in your app data folder. They are never written to settings.json or to this repo.
