#!/bin/bash
# Native host launcher. The browser starts it with a minimal PATH,
# so call the project's virtualenv Python directly.
DIR="$(cd "$(dirname "$0")" && pwd)"
exec "$DIR/.venv/bin/python" -u "$DIR/vdl_host.py" "$@"
