#!/bin/bash
# Install the native host for the yt-dlp Video Downloader extension (macOS: Chrome, Edge, Chromium, Brave).
set -euo pipefail

HOST_NAME="io.github.ytdlp_video_downloader"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST_DIR="$ROOT/host"
EXT_DIR="$ROOT/extension"
MANIFEST="$EXT_DIR/manifest.json"

say() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

# 1. Python
PY="${PYTHON:-python3}"
command -v "$PY" >/dev/null || die "python3 not found."
PY_REAL="$("$PY" -c 'import sys; print(sys.executable)')"
"$PY_REAL" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' \
  || die "Python 3.10 or newer is required."

# 2. venv + yt-dlp
if [ ! -x "$HOST_DIR/.venv/bin/python" ]; then
  say "Creating virtualenv in host/.venv"
  "$PY_REAL" -m venv "$HOST_DIR/.venv"
fi
say "Installing / updating yt-dlp"
"$HOST_DIR/.venv/bin/python" -m pip install --quiet --upgrade pip
"$HOST_DIR/.venv/bin/python" -m pip install --quiet --upgrade -r "$HOST_DIR/requirements.txt"
say "yt-dlp $("$HOST_DIR/.venv/bin/python" -c 'import yt_dlp; print(yt_dlp.version.__version__)')"

# 3. ffmpeg & node (absolute paths, because the browser starts the host with a minimal PATH)
FFMPEG="$(command -v ffmpeg || true)"
NODE="$(command -v node || true)"
[ -n "$FFMPEG" ] || echo "Warning: ffmpeg not found. Merging video+audio and MP3 conversion will not work (brew install ffmpeg)."
[ -n "$NODE" ] || echo "Warning: node not found. YouTube needs a JavaScript runtime (brew install node)."
"$HOST_DIR/.venv/bin/python" - "$HOST_DIR/config.json" "$FFMPEG" "$NODE" <<'PY'
import json, sys
path, ffmpeg, node = sys.argv[1:4]
cfg = {"download_dir": "~/Downloads"}
try:
    with open(path) as f:
        cfg.update(json.load(f))
except FileNotFoundError:
    pass
cfg["ffmpeg_location"] = ffmpeg or None
cfg["node_path"] = node or None
with open(path, "w") as f:
    json.dump(cfg, f, indent=2)
PY
say "Wrote settings to host/config.json"

# 4. Extension key -> fixed extension ID
if ! grep -q '"key"' "$MANIFEST"; then
  say "Generating an extension key (keeps the extension ID fixed)"
  PUB="$(openssl genrsa 2048 2>/dev/null | openssl rsa -pubout -outform DER 2>/dev/null | base64 | tr -d '\n')"
  "$HOST_DIR/.venv/bin/python" - "$MANIFEST" "$PUB" <<'PY'
import json, sys
path, key = sys.argv[1:3]
with open(path) as f:
    m = json.load(f)
m = {"manifest_version": m.pop("manifest_version"), "key": key, **m}
with open(path, "w") as f:
    json.dump(m, f, indent=2, ensure_ascii=False)
    f.write("\n")
PY
fi
EXT_ID="$("$HOST_DIR/.venv/bin/python" - "$MANIFEST" <<'PY'
import base64, hashlib, json, sys
key = json.load(open(sys.argv[1]))["key"]
digest = hashlib.sha256(base64.b64decode(key)).hexdigest()[:32]
print("".join(chr(ord("a") + int(c, 16)) for c in digest))
PY
)"
say "Extension ID: $EXT_ID"

# 5. Native host manifest for each installed browser
chmod +x "$HOST_DIR/vdl_host.sh" "$HOST_DIR/vdl_host.py"
for BROWSER_DIR in \
  "$HOME/Library/Application Support/Google/Chrome" \
  "$HOME/Library/Application Support/Microsoft Edge" \
  "$HOME/Library/Application Support/Chromium" \
  "$HOME/Library/Application Support/BraveSoftware/Brave-Browser"; do
  [ -d "$BROWSER_DIR" ] || continue
  mkdir -p "$BROWSER_DIR/NativeMessagingHosts"
  cat > "$BROWSER_DIR/NativeMessagingHosts/$HOST_NAME.json" <<JSON
{
  "name": "$HOST_NAME",
  "description": "Video Downloader (yt-dlp) native host",
  "path": "$HOST_DIR/vdl_host.sh",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
JSON
  say "Registered for: $BROWSER_DIR"
done

cat <<MSG

Done. Next steps:
  1. Open edge://extensions (or chrome://extensions)
  2. Turn on "Developer mode"
  3. Click "Load unpacked" and pick the folder: $EXT_DIR
  4. Check that the extension ID shown is $EXT_ID
MSG
