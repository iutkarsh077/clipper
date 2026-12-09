# Clipper

![Clipper: auto-clip your livestreams](docs/thumbnail.png)

Paste your YouTube channel link. When you go live, Clipper records the stream on your PC, reads the live chat, asks Claude which moments are worth clipping, and saves each one as an MP4 clip plus a 9:16 YouTube Short with a title and description to copy.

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

**4. Go live.** Clipper checks your link every minute. When the channel is live, the **Live** tab shows "Recording", and clips plus their Shorts appear in the **Clips** tab. **Stop recording** on the Live tab stops it; **Ctrl+Shift+C** clips the last minute by hand.

## Good to know

- Clips and Shorts are saved in `Videos\Clipper`, one folder per stream. The clip list, titles and descriptions are kept in MongoDB.
- Claude costs a few cents per hour of stream with the default model.
- Only public live streams work. Use it on your own channel, or with the creator's permission.
- Your Claude key and database connection string are stored encrypted on your PC, never in this repo.
- Update yt-dlp now and then with `yt-dlp -U`, since YouTube changes often.

To build an installer, run `npm run dist:win` on Windows; it lands in `dist/`. Troubleshooting and the optional speech add-on are in [docs/LOCAL_SETUP.md](docs/LOCAL_SETUP.md).
