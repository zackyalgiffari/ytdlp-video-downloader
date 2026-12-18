#!/bin/bash
# Remove the native host registration and the virtualenv.
set -euo pipefail
HOST_NAME="io.github.ytdlp_video_downloader"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
for BROWSER_DIR in \
  "$HOME/Library/Application Support/Google/Chrome" \
  "$HOME/Library/Application Support/Microsoft Edge" \
  "$HOME/Library/Application Support/Chromium" \
  "$HOME/Library/Application Support/BraveSoftware/Brave-Browser"; do
  F="$BROWSER_DIR/NativeMessagingHosts/$HOST_NAME.json"
  if [ -f "$F" ]; then rm "$F" && echo "Removed: $F"; fi
done
rm -rf "$ROOT/host/.venv" "$ROOT/host/config.json"
echo "Done. Also remove the extension from your browser's extensions page."
