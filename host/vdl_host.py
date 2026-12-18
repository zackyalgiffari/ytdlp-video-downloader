#!/usr/bin/env python3
"""Native messaging host: runs yt-dlp on behalf of the browser extension.

Protocol (stdio): each message is a 4-byte length (native byte order, little-endian
on a Mac) followed by UTF-8 JSON. stdout is ONLY for protocol messages; all logging
goes to host.log.
"""
import json
import logging
import os
import re
import struct
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
LOG_PATH = os.path.join(HERE, "host.log")
CONFIG_PATH = os.path.join(HERE, "config.json")

logging.basicConfig(
    filename=LOG_PATH,
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(threadName)s %(message)s",
)
log = logging.getLogger("vdl_host")

try:
    import yt_dlp
    from yt_dlp.utils import DownloadError
except Exception as exc:  # pragma: no cover - reported to the extension
    yt_dlp = None
    IMPORT_ERROR = str(exc)
else:
    IMPORT_ERROR = None


def load_config():
    try:
        with open(CONFIG_PATH, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return {}


CONFIG = load_config()
DOWNLOAD_DIR = os.path.expanduser(CONFIG.get("download_dir") or "~/Downloads")

_stdout = sys.stdout.buffer
_stdout_lock = threading.Lock()


def send(msg):
    data = json.dumps(msg, ensure_ascii=False).encode("utf-8")
    with _stdout_lock:
        _stdout.write(struct.pack("@I", len(data)))
        _stdout.write(data)
        _stdout.flush()


def read_message():
    raw_len = sys.stdin.buffer.read(4)
    if len(raw_len) < 4:
        return None
    (length,) = struct.unpack("@I", raw_len)
    return json.loads(sys.stdin.buffer.read(length).decode("utf-8"))


class FileLogger:
    """yt-dlp logger that keeps output away from stdout."""

    def debug(self, msg):
        if not msg.startswith("[debug] "):
            log.info(msg)

    def info(self, msg):
        log.info(msg)

    def warning(self, msg):
        log.warning(msg)

    def error(self, msg):
        log.error(msg)


def base_opts():
    opts = {
        "logger": FileLogger(),
        "quiet": True,
        "no_warnings": False,
        "noprogress": True,
        "noplaylist": True,
    }
    if CONFIG.get("ffmpeg_location"):
        opts["ffmpeg_location"] = CONFIG["ffmpeg_location"]
    node = CONFIG.get("node_path")
    if node:
        opts["js_runtimes"] = {"node": {"path": node}}
    return opts


def clean_error(exc):
    msg = str(exc)
    if msg.startswith("ERROR: "):
        msg = msg[len("ERROR: "):]
    return msg


# ---------------------------------------------------------------- handlers

def handle_info(msg):
    url = msg["url"]
    req = msg.get("reqId")
    try:
        with yt_dlp.YoutubeDL(base_opts()) as ydl:
            info = ydl.sanitize_info(ydl.extract_info(url, download=False))
    except Exception as exc:
        log.exception("info failed: %s", url)
        send({"type": "info", "reqId": req, "ok": False, "message": clean_error(exc)})
        return

    if info.get("_type") == "playlist" and info.get("entries"):
        info = info["entries"][0]

    formats = info.get("formats") or [info]
    heights = sorted(
        {f["height"] for f in formats if f.get("vcodec") != "none" and f.get("height")},
        reverse=True,
    )
    has_audio = any(f.get("acodec") not in (None, "none") for f in formats)
    send({
        "type": "info",
        "reqId": req,
        "ok": True,
        "title": info.get("title"),
        "thumbnail": info.get("thumbnail"),
        "duration": info.get("duration"),
        "uploader": info.get("uploader") or info.get("channel"),
        "webpageUrl": info.get("webpage_url") or url,
        "heights": heights,
        "hasAudio": has_audio,
    })


class Cancelled(Exception):
    pass


_cancel_flags = {}
_cancel_lock = threading.Lock()


def run_download(msg):
    job_id = msg["id"]
    url = msg["url"]
    mode = msg.get("mode", "video")
    height = msg.get("height")
    cancel = threading.Event()
    with _cancel_lock:
        _cancel_flags[job_id] = cancel

    state = {"last": 0.0, "filepath": None, "tmpfiles": set()}

    def progress_hook(d):
        for key in ("tmpfilename", "filename"):
            if d.get(key):
                state["tmpfiles"].add(d[key])
        if cancel.is_set():
            raise Cancelled()
        status = d.get("status")
        if status == "downloading":
            now = time.monotonic()
            if now - state["last"] < 0.25:
                return
            state["last"] = now
            total = d.get("total_bytes") or d.get("total_bytes_estimate")
            done = d.get("downloaded_bytes") or 0
            percent = round(done * 100 / total, 1) if total else None
            send({
                "type": "progress", "id": job_id, "status": "downloading",
                "percent": percent, "speed": d.get("speed"), "eta": d.get("eta"),
                "downloaded": done, "total": total,
                "part": (d.get("info_dict") or {}).get("format_id"),
            })
        elif status == "finished":
            send({"type": "progress", "id": job_id, "status": "processing", "percent": 100})

    def pp_hook(d):
        if cancel.is_set():
            raise Cancelled()
        if d.get("status") == "started":
            send({"type": "progress", "id": job_id, "status": "processing",
                  "postprocessor": d.get("postprocessor")})
        elif d.get("status") == "finished":
            fp = (d.get("info_dict") or {}).get("filepath")
            if fp:
                state["filepath"] = fp

    opts = base_opts()
    opts.update({
        "outtmpl": os.path.join(DOWNLOAD_DIR, "%(title).180B [%(id)s].%(ext)s"),
        "progress_hooks": [progress_hook],
        "postprocessor_hooks": [pp_hook],
        "windowsfilenames": True,
    })
    if mode == "audio":
        opts["format"] = "bestaudio/best"
        opts["postprocessors"] = [{
            "key": "FFmpegExtractAudio",
            "preferredcodec": "mp3",
            "preferredquality": "192",
        }]
    else:
        # Best resolution <= the chosen one first, then prefer H.264 + AAC so the MP4
        # plays in QuickTime/Finder (AV1/VP9/Opus are often unsupported there).
        sort = ["vcodec:h264", "acodec:aac"]
        if height:
            sort.insert(0, f"res:{int(height)}")
        opts["format"] = "bv*+ba/b"
        opts["format_sort"] = sort
        opts["merge_output_format"] = "mp4"

    send({"type": "progress", "id": job_id, "status": "starting"})
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
            info = ydl.sanitize_info(info)
        filepath = state["filepath"]
        if not filepath:
            reqs = info.get("requested_downloads") or []
            filepath = (reqs[-1].get("filepath") if reqs else None) or info.get("filepath")
        send({"type": "done", "id": job_id, "filepath": filepath,
              "title": info.get("title")})
        log.info("finished %s -> %s", job_id, filepath)
    except Cancelled:
        cleanup_partials(state["tmpfiles"])
        send({"type": "error", "id": job_id, "message": "Cancelled", "cancelled": True})
    except DownloadError as exc:
        if cancel.is_set():
            cleanup_partials(state["tmpfiles"])
            send({"type": "error", "id": job_id, "message": "Cancelled", "cancelled": True})
        else:
            log.exception("download failed %s", job_id)
            send({"type": "error", "id": job_id, "message": clean_error(exc)})
    except Exception as exc:
        log.exception("download failed %s", job_id)
        send({"type": "error", "id": job_id, "message": clean_error(exc)})
    finally:
        with _cancel_lock:
            _cancel_flags.pop(job_id, None)


def cleanup_partials(paths):
    """Delete temporary files (.part, .ytdl, per-format pieces) of a cancelled download."""
    for path in paths:
        for candidate in (path, path + ".part", path + ".ytdl"):
            # Only temporary files: .part/.ytdl or per-format pieces like "title.f137.mp4".
            if candidate.endswith((".part", ".ytdl")) or re.search(r"\.f\d+[-\w]*\.\w+$", candidate):
                try:
                    os.remove(candidate)
                    log.info("removed temporary file %s", candidate)
                except FileNotFoundError:
                    pass
                except OSError:
                    log.exception("could not remove %s", candidate)


def handle_cancel(msg):
    with _cancel_lock:
        ev = _cancel_flags.get(msg.get("id"))
    if ev:
        ev.set()


def handle_reveal(msg):
    path = msg.get("filepath")
    if path and os.path.exists(path):
        subprocess.Popen(["open", "-R", path])
    else:
        subprocess.Popen(["open", DOWNLOAD_DIR])


def main():
    log.info("host started (pid %s)", os.getpid())
    while True:
        try:
            msg = read_message()
        except Exception:
            log.exception("could not read message")
            break
        if msg is None:
            break
        mtype = msg.get("type")
        if mtype == "ping":
            send({
                "type": "pong",
                "reqId": msg.get("reqId"),
                "ok": IMPORT_ERROR is None,
                "ytdlpVersion": yt_dlp.version.__version__ if yt_dlp else None,
                "message": IMPORT_ERROR,
                "downloadDir": DOWNLOAD_DIR,
            })
            continue
        if yt_dlp is None:
            send({"type": "error", "id": msg.get("id"), "reqId": msg.get("reqId"),
                  "message": f"Could not load yt-dlp: {IMPORT_ERROR}"})
            continue
        if mtype == "info":
            threading.Thread(target=handle_info, args=(msg,), daemon=True).start()
        elif mtype == "download":
            threading.Thread(target=run_download, args=(msg,), daemon=True,
                             name=f"dl-{msg.get('id')}").start()
        elif mtype == "cancel":
            handle_cancel(msg)
        elif mtype == "reveal":
            handle_reveal(msg)
        else:
            log.warning("unknown message type: %s", mtype)
    log.info("stdin closed, host stopping")
    # Cancel downloads that are still running so the process does not hang.
    with _cancel_lock:
        for ev in _cancel_flags.values():
            ev.set()


if __name__ == "__main__":
    main()
