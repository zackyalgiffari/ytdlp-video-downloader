# yt-dlp Video Downloader for Chrome and Edge

A browser extension that downloads the video, or just its audio as MP3, from the page you are on.
It works on YouTube and on the [thousands of other sites yt-dlp supports](https://github.com/yt-dlp/yt-dlp/blob/master/supportedsites.md).

The extension does not download anything itself. It passes the URL of the active tab to a small
helper app on your computer (a [native messaging host](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging))
that runs [yt-dlp](https://github.com/yt-dlp/yt-dlp). Files are saved to `~/Downloads`.

```
Popup ⇄ background.js ⇄ (native messaging) ⇄ host/vdl_host.py (yt-dlp + ffmpeg) → ~/Downloads
```

## Features

- Detects the video on the active tab and shows its title, thumbnail and length
- Pick a resolution (4K down to 144p) or MP3 audio
- Live progress with speed and time left, plus cancel
- Downloads keep running after you close the popup
- MP4 output prefers H.264 + AAC so files play in QuickTime and Finder

## Requirements

- macOS with Chrome, Edge, Chromium or Brave
- Python 3.10 or newer
- `ffmpeg`, to merge video and audio and to make MP3s: `brew install ffmpeg`
- `node` 22 or newer (or `deno`), which yt-dlp needs to solve YouTube's JavaScript challenges: `brew install node`

## Install

```bash
git clone https://github.com/zackyalgiffari/ytdlp-video-downloader.git
cd ytdlp-video-downloader
./scripts/install.sh
```

The script creates a virtualenv in `host/.venv`, installs yt-dlp, saves the ffmpeg and node paths
to `host/config.json`, and registers the native host with every supported browser it finds.

Then load the extension:

1. Open `edge://extensions` or `chrome://extensions`
2. Turn on **Developer mode**
3. Click **Load unpacked** and pick the `extension/` folder
4. Check that the extension ID is `cilneabmdmnhcmaahogdaegihbbanocc`, the ID the installer prints.
   It stays the same on every machine because `manifest.json` contains a fixed `key`.

## Usage

1. Open a page with a video
2. Click the extension icon and wait for the title and quality options to appear
3. Choose a resolution, such as 1080p, or **MP3**, then click **Download**
4. Follow progress under **Downloads**. When a download is done, click **Show in Finder**.

## Limitations

- **Only the active tab.** The extension reads the URL of the tab you are looking at. On a YouTube
  playlist URL (`&list=`), only the video that is playing is downloaded.
- **Pages with several videos.** Only the first video yt-dlp finds is offered.
- **Videos behind a login** (private, members-only, age-restricted, many social networks) usually fail,
  because yt-dlp does not use your browser's session.
- **DRM-protected services** such as Netflix, Disney+, Prime Video and Spotify cannot be downloaded.
- Above 1080p, YouTube usually offers only VP9 or AV1 video, so those files may not play in QuickTime.

## Troubleshooting

- **YouTube suddenly fails:** yt-dlp probably needs an update. Run `./scripts/install.sh` again.
- **"The helper app is not installed":** run `./scripts/install.sh` and make sure the extension ID matches.
- **Logs:** `host/host.log`
- **Change the download folder:** edit `download_dir` in `host/config.json`

## Uninstall

```bash
./scripts/uninstall.sh
```

Then remove the extension from your browser's extensions page.

## How it works

| Message from the extension | Host reply |
|---|---|
| `{type: "ping"}` | `{type: "pong", ytdlpVersion}` |
| `{type: "info", url}` | `{type: "info", title, thumbnail, duration, heights, hasAudio}` |
| `{type: "download", id, url, mode: "video" \| "audio", height}` | a stream of `{type: "progress", id, status, percent, speed, eta}`, then `{type: "done", id, filepath}` or `{type: "error", id, message}` |
| `{type: "cancel", id}` | the running download stops and its temporary files are deleted |
| `{type: "reveal", filepath}` | the file is shown in Finder |

Messages use Chrome's native messaging framing: a 4-byte length followed by UTF-8 JSON on stdin and stdout.

## Legal

Only download content you own, content under a license that allows it, or content you have permission
to download. YouTube's Terms of Service do not allow downloading outside its own features, and the
Chrome Web Store does not accept YouTube downloaders, which is why this extension is loaded unpacked.

## License

[MIT](LICENSE)
