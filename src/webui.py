"""
Dialogue Clipper - Web UI
=========================
A local browser app for managing the clips in output_clips/:

  * play clips with a waveform, select a region with the mouse
  * rename clips and folders, move/copy between folders, favourite, delete (to a trash)
  * trim (keep selection), cut (remove selection), split at the playhead
  * merge several clips (with a gap or a crossfade)
  * effects: volume, loudness normalise, fade in/out, speed, pitch, reverse,
    silence trim, mono/stereo
  * convert to MP3, WAV, M4A, AAC, FLAC, OGG, OPUS or MP4
    (MP4 can carry a black screen, a waveform animation or an uploaded image)
  * preview any edit before saving, download single clips or a ZIP
  * run the extraction pipeline (src/main.py) from a URL or an uploaded file,
    or grab a video's full audio / a time range of it, with a live log

Usage (from the project root):
    python src/webui.py                 # opens http://127.0.0.1:5000
    python src/webui.py --port 8080 --no-browser
"""

from __future__ import annotations

import argparse
import codecs
import io
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
import webbrowser
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

try:
    from flask import Flask, jsonify, request, send_file, send_from_directory
except ImportError:
    sys.exit("Missing dependency 'flask'. Run: pip install -r requirements.txt")

# =============================================================================
# CONFIGURATION
# =============================================================================
PROJECT_ROOT = Path(__file__).resolve().parent.parent
OUTPUT_DIR = PROJECT_ROOT / "output_clips"
TEMP_DIR = PROJECT_ROOT / "temp_downloads"
PREVIEW_DIR = TEMP_DIR / "webui_preview"
IMAGE_DIR = TEMP_DIR / "webui_images"
STATIC_DIR = Path(__file__).resolve().parent / "web"
MAIN_SCRIPT = Path(__file__).resolve().parent / "main.py"

TRASH_NAME = ".trash"
STATE_FILE = OUTPUT_DIR / ".webui.json"      # favourites
UPLOADS_FOLDER = "Uploads"                   # library folder for uploaded clips
DOWNLOADS_FOLDER = "Downloads"               # library folder for "full audio" grabs
MAX_UPLOAD_MB = 2048
MAX_NAME_LEN = 120
KEEP_PREVIEWS = 10

AUDIO_EXTS = {"wav", "mp3", "m4a", "aac", "flac", "ogg", "oga", "opus", "mp4", "webm",
              "mka", "wma", "aiff", "aif", "mov", "mkv"}
IMAGE_EXTS = {"png", "jpg", "jpeg", "webp", "bmp", "gif"}
SAMPLE_RATES = {8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000}
VIDEO_SIZES = {"1280x720", "1920x1080", "1080x1920", "1080x1080", "720x1280"}

# Encoder settings per output format. "bitrate" is the default; None = lossless/no bitrate.
FORMATS: dict[str, dict] = {
    "mp3":  {"ext": "mp3",  "codec": ["-c:a", "libmp3lame"], "bitrate": "320k", "max_sr": 48000},
    "wav":  {"ext": "wav",  "codec": ["-c:a", "pcm_s16le"],  "bitrate": None},
    "m4a":  {"ext": "m4a",  "codec": ["-c:a", "aac", "-movflags", "+faststart"], "bitrate": "256k"},
    "aac":  {"ext": "aac",  "codec": ["-c:a", "aac", "-f", "adts"], "bitrate": "256k"},
    "flac": {"ext": "flac", "codec": ["-c:a", "flac"], "bitrate": None},
    "ogg":  {"ext": "ogg",  "codec": ["-c:a", "libvorbis"], "bitrate": "256k"},
    "opus": {"ext": "opus", "codec": ["-c:a", "libopus"], "bitrate": "160k", "force_sr": 48000},
    "mp4":  {"ext": "mp4",  "codec": ["-c:a", "aac", "-movflags", "+faststart"], "bitrate": "256k"},
}
# Source extensions that map to an output format of the same kind (for split/replace).
EXT_TO_FORMAT = {"mp3": "mp3", "wav": "wav", "m4a": "m4a", "aac": "aac", "flac": "flac",
                 "ogg": "ogg", "oga": "ogg", "opus": "opus", "mp4": "mp4"}

_ILLEGAL_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_RESERVED_NAMES = {"CON", "PRN", "AUX", "NUL",
                   *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}
_BITRATE = re.compile(r"^\d{2,3}k$")
_TOKEN = re.compile(r"^[0-9a-f]{32}\.[a-z0-9]{2,5}$")

app = Flask(__name__, static_folder=None)
app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD_MB * 1024 * 1024
_state_lock = threading.Lock()
_duration_cache: dict[tuple[str, int, int], float | None] = {}


# =============================================================================
# ERRORS & HELPERS
# =============================================================================
class ApiError(Exception):
    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


@app.errorhandler(ApiError)
def _api_error(exc: ApiError):
    return jsonify(error=str(exc)), exc.status


@app.errorhandler(413)
def _too_large(_exc):
    return jsonify(error=f"Upload is larger than {MAX_UPLOAD_MB} MB."), 413


def body() -> dict:
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise ApiError("Expected a JSON request body.")
    return data


def clean_name(text: str, what: str = "name") -> str:
    """A user-typed file/folder name made safe for Windows. Keeps spaces and any script."""
    name = _ILLEGAL_CHARS.sub("", str(text or "")).strip()
    name = re.sub(r"\s+", " ", name)[:MAX_NAME_LEN].strip(" .")
    if not name:
        raise ApiError(f"Please enter a valid {what}.")
    if name.split(".")[0].upper() in _RESERVED_NAMES:
        name = f"{name}_clip"
    return name


def output_stem(name: str | None, fallback: str) -> str:
    """Name for a new output file; a typed extension ('clip.mp3') is dropped, the format decides."""
    stem = clean_name(name or fallback, "file name")
    if "." in stem and stem.rsplit(".", 1)[1].lower() in AUDIO_EXTS:
        stem = stem.rsplit(".", 1)[0].rstrip(" .") or stem
    return stem


def unique_path(directory: Path, stem: str, ext: str) -> Path:
    candidate = directory / f"{stem}.{ext}"
    counter = 1
    while candidate.exists():
        candidate = directory / f"{stem}_{counter}.{ext}"
        counter += 1
    return candidate


def rel(path: Path) -> str:
    return path.resolve().relative_to(OUTPUT_DIR.resolve()).as_posix()


def safe_path(relative: str, must_exist: bool = True) -> Path:
    """Resolve a library-relative path, refusing anything outside output_clips/."""
    if not isinstance(relative, str) or not relative.strip():
        raise ApiError("Missing file path.")
    root = OUTPUT_DIR.resolve()
    path = (root / relative).resolve()
    if path == root or not path.is_relative_to(root):
        raise ApiError("Path is outside the clip library.", 403)
    if must_exist and not path.exists():
        raise ApiError(f"Not found: {relative}", 404)
    return path


def folder_path(name: str | None, create: bool = False) -> Path:
    """'' or None = the library root; otherwise one folder level inside output_clips/."""
    if not name:
        return OUTPUT_DIR
    if name == TRASH_NAME:
        path = OUTPUT_DIR / TRASH_NAME
    else:
        path = OUTPUT_DIR / clean_name(name, "folder name")
    if create:
        path.mkdir(parents=True, exist_ok=True)
    elif not path.is_dir():
        raise ApiError(f"Folder not found: {name}", 404)
    return path


def is_audio(path: Path) -> bool:
    return path.is_file() and path.suffix.lower().lstrip(".") in AUDIO_EXTS


def check_ffmpeg() -> None:
    missing = [tool for tool in ("ffmpeg", "ffprobe") if shutil.which(tool) is None]
    if missing:
        sys.exit(f"{', '.join(missing)} not found on PATH. Install FFmpeg "
                 "(e.g. `winget install Gyan.FFmpeg`) and restart your terminal.")


def run_ffmpeg(args: list[str]) -> None:
    cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-v", "error", "-y", *args]
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        detail = (proc.stderr or "").strip().splitlines()[-6:]
        raise ApiError("FFmpeg failed:\n" + "\n".join(detail), 500)


def probe(path: Path) -> dict:
    """Duration (s), sample rate and channel count of a file's first audio stream."""
    cmd = ["ffprobe", "-v", "error", "-show_entries",
           "format=duration:stream=codec_type,sample_rate,channels", "-of", "json", str(path)]
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    try:
        info = json.loads(proc.stdout or "{}")
    except json.JSONDecodeError:
        info = {}
    audio = next((s for s in info.get("streams", []) if s.get("codec_type") == "audio"), {})
    duration = info.get("format", {}).get("duration")
    return {
        "duration": float(duration) if duration not in (None, "N/A") else None,
        "sample_rate": int(audio.get("sample_rate") or 44100),
        "channels": int(audio.get("channels") or 2),
        "has_audio": bool(audio),
    }


def cached_duration(path: Path) -> float | None:
    st = path.stat()
    key = (str(path), st.st_mtime_ns, st.st_size)
    if key not in _duration_cache:
        _duration_cache[key] = probe(path)["duration"]
    return _duration_cache[key]


# ---------------- favourites ----------------
def load_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {"favorites": []}


def save_state(state: dict) -> None:
    STATE_FILE.write_text(json.dumps(state, ensure_ascii=False, indent=1), encoding="utf-8")


def rename_favorite(old: str, new: str | None) -> None:
    """Keep favourites pointing at the right file after a rename, move or delete."""
    with _state_lock:
        state = load_state()
        favs = state.get("favorites", [])
        if old in favs:
            favs.remove(old)
            if new:
                favs.append(new)
            save_state(state)


def move_to_trash(path: Path) -> Path:
    """Move a clip into output_clips/.trash, remembering where it came from for Restore."""
    trash = OUTPUT_DIR / TRASH_NAME
    trash.mkdir(exist_ok=True)
    origin = rel(path)
    target = unique_path(trash, path.stem, path.suffix.lstrip("."))
    shutil.move(str(path), str(target))
    with _state_lock:
        state = load_state()
        state.setdefault("trash", {})[target.name] = origin
        save_state(state)
    return target


def forget_trash(names: list[str]) -> None:
    with _state_lock:
        state = load_state()
        origins = state.get("trash", {})
        for name in names:
            origins.pop(name, None)
        save_state(state)


# =============================================================================
# FFMPEG FILTER BUILDING
# =============================================================================
def _num(value, default: float, lo: float, hi: float) -> float:
    try:
        value = float(value)
    except (TypeError, ValueError):
        return default
    return min(max(value, lo), hi)


def _atempo_chain(factor: float) -> list[str]:
    """atempo only accepts 0.5-2.0 per instance on older FFmpeg builds, so chain it."""
    parts = []
    while factor > 2.0:
        parts.append("atempo=2.0")
        factor /= 2.0
    while factor < 0.5:
        parts.append("atempo=0.5")
        factor /= 0.5
    if abs(factor - 1.0) > 1e-4:
        parts.append(f"atempo={factor:.6f}")
    return parts


def selection_graph(label: str, mode: str, start: float | None, end: float | None,
                    duration: float | None) -> tuple[list[str], str]:
    """Filters that apply a keep/remove selection to [label]; returns (graph parts, out label)."""
    if mode not in ("keep", "remove") or start is None or end is None:
        return [], label
    start, end = max(0.0, min(start, end)), max(start, end)
    if end - start < 0.01:
        raise ApiError("The selection is empty. Drag on the waveform to select a region.")
    if mode == "keep":
        return [f"[{label}]atrim=start={start:.4f}:end={end:.4f},asetpts=PTS-STARTPTS[sel]"], "sel"
    # remove: keep what is before and after the selection
    has_head = start > 0.005
    has_tail = duration is None or end < duration - 0.005
    if not has_head and not has_tail:
        raise ApiError("Removing the selection would leave nothing. Use Delete instead.")
    if has_head and has_tail:
        return [
            f"[{label}]asplit=2[h0][t0]",
            f"[h0]atrim=end={start:.4f},asetpts=PTS-STARTPTS[h1]",
            f"[t0]atrim=start={end:.4f},asetpts=PTS-STARTPTS[t1]",
            "[h1][t1]concat=n=2:v=0:a=1[sel]",
        ], "sel"
    if has_head:
        return [f"[{label}]atrim=end={start:.4f},asetpts=PTS-STARTPTS[sel]"], "sel"
    return [f"[{label}]atrim=start={end:.4f},asetpts=PTS-STARTPTS[sel]"], "sel"


def effects_filters(effects: dict, sample_rate: int) -> list[str]:
    """A linear chain of audio filters for the requested effects (order matters)."""
    fx: list[str] = []
    if effects.get("trim_silence"):
        thresh = _num(effects.get("silence_db"), -40, -80, -10)
        # Trim the start, flip, trim the (new) start, flip back.
        sr = (f"silenceremove=start_periods=1:start_threshold={thresh}dB:"
              f"start_silence=0.05:detection=peak")
        fx += [sr, "areverse", sr, "areverse"]
    if effects.get("reverse"):
        fx.append("areverse")
    pitch = _num(effects.get("pitch"), 0, -12, 12)
    if abs(pitch) > 0.01:
        factor = 2 ** (pitch / 12)
        fx += [f"asetrate={sample_rate * factor:.2f}", f"aresample={sample_rate}",
               *_atempo_chain(1 / factor)]
    fx += _atempo_chain(_num(effects.get("speed"), 1.0, 0.25, 4.0))
    gain = _num(effects.get("gain_db"), 0, -30, 30)
    if abs(gain) > 0.01:
        fx.append(f"volume={gain:.2f}dB")
    if effects.get("normalize"):
        target = _num(effects.get("normalize_lufs"), -14, -30, -5)
        fx += [f"loudnorm=I={target}:TP=-1.0:LRA=11", f"aresample={sample_rate}"]
    fade_in = _num(effects.get("fade_in"), 0, 0, 30)
    if fade_in > 0:
        fx.append(f"afade=t=in:st=0:d={fade_in:.3f}")
    fade_out = _num(effects.get("fade_out"), 0, 0, 30)
    if fade_out > 0:
        # Fading in the reversed audio = fading out, without knowing the final length.
        fx += ["areverse", f"afade=t=in:st=0:d={fade_out:.3f}", "areverse"]
    return fx


def output_args(fmt: str, opts: dict, sample_rate: int) -> tuple[list[str], int]:
    """Codec/bitrate/sample-rate/channel args for the output file, and the final sample rate."""
    spec = FORMATS[fmt]
    args = list(spec["codec"])
    if spec["bitrate"]:
        bitrate = str(opts.get("bitrate") or spec["bitrate"])
        if not _BITRATE.match(bitrate):
            raise ApiError(f"Invalid bitrate: {bitrate}")
        args += ["-b:a", bitrate]
    sr = opts.get("sample_rate")
    sr = int(sr) if sr and int(sr) in SAMPLE_RATES else sample_rate
    if spec.get("force_sr"):
        sr = spec["force_sr"]
    elif spec.get("max_sr"):
        sr = min(sr, spec["max_sr"])
    args += ["-ar", str(sr)]
    channels = opts.get("channels")
    if channels == "mono":
        args += ["-ac", "1"]
    elif channels == "stereo":
        args += ["-ac", "2"]
    return args, sr


def video_inputs_and_graph(video: dict, audio_label: str,
                           next_input: int) -> tuple[list[str], list[str], str, str]:
    """For MP4 output: extra -i inputs, graph parts, the audio label to map, the video label."""
    style = (video or {}).get("style", "none")
    size = (video or {}).get("size", "1280x720")
    if size not in VIDEO_SIZES:
        raise ApiError(f"Unsupported video size: {size}")
    w, h = size.split("x")
    color = re.sub(r"[^0-9a-fA-F]", "", str((video or {}).get("color", "000000")))[:6] or "000000"
    if style == "waveform":
        wave = re.sub(r"[^0-9a-fA-F]", "", str((video or {}).get("wave_color", "4fc3f7")))[:6] or "4fc3f7"
        return [], [
            f"[{audio_label}]asplit=2[aout][aw]",
            f"color=c=0x{color}:s={size}:r=25[bg]",
            # draw=full: the default "scale" drawing dims the colour to a murky dark shade.
            f"[aw]showwaves=s={w}x{int(h) // 2}:mode=cline:rate=25:colors=0x{wave}:"
            f"draw=full:scale=sqrt,format=rgba[wv]",
            "[bg][wv]overlay=0:(H-h)/2:shortest=1,format=yuv420p[vout]",
        ], "aout", "vout"
    if style == "image":
        token = str((video or {}).get("image", ""))
        if not _TOKEN.match(token) or not (IMAGE_DIR / token).is_file():
            raise ApiError("Upload a background image first.")
        inputs = ["-loop", "1", "-framerate", "25", "-i", str(IMAGE_DIR / token)]
        return inputs, [
            f"[{next_input}:v]scale={w}:{h}:force_original_aspect_ratio=decrease,"
            f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=0x{color},setsar=1,format=yuv420p[vout]",
        ], audio_label, "vout"
    if style == "color":
        return [], [f"color=c=0x{color}:s={size}:r=25,format=yuv420p[vout]"], audio_label, "vout"
    return [], [], audio_label, ""  # audio-only MP4


def render(inputs: list[str], graph: list[str], audio_label: str, fmt: str, opts: dict,
           sample_rate: int, out_path: Path, title: str | None = None) -> None:
    """Run one FFmpeg job: inputs -> filter graph -> encoded output file."""
    extra_inputs, video_graph, audio_label, video_label = [], [], audio_label, ""
    if fmt == "mp4":
        n_inputs = sum(1 for a in inputs if a == "-i")
        extra_inputs, video_graph, audio_label, video_label = video_inputs_and_graph(
            opts.get("video") or {}, audio_label, n_inputs)
    codec, _ = output_args(fmt, opts, sample_rate)
    args = [*inputs, *extra_inputs]
    full_graph = graph + video_graph
    if full_graph:
        args += ["-filter_complex", ";".join(full_graph), "-map", f"[{audio_label}]"]
    else:
        args += ["-map", "0:a:0"]
    if video_label:
        args += ["-map", f"[{video_label}]", "-c:v", "libx264", "-preset", "veryfast",
                 "-tune", "stillimage", "-crf", "28", "-pix_fmt", "yuv420p", "-shortest"]
    else:
        args += ["-vn"]
    args += codec + ["-map_metadata", "-1"]
    if title:
        args += ["-metadata", f"title={title}"]
    args.append(str(out_path))
    run_ffmpeg(args)


def finish_output(tmp: Path, src: Path | None, out_dir: Path, stem: str, ext: str,
                  replace: bool) -> Path:
    """Move a rendered temp file to its final place. replace=True trashes the original."""
    if replace and src is not None:
        final = src.with_name(f"{stem}.{ext}")
        move_to_trash(src)  # the old version stays recoverable from the trash
        if final.exists():  # the new name/extension is already taken by another clip
            final = unique_path(src.parent, stem, ext)
        shutil.move(str(tmp), str(final))
        return final
    final = unique_path(out_dir, stem, ext)
    shutil.move(str(tmp), str(final))
    return final


def temp_output(ext: str) -> Path:
    PREVIEW_DIR.mkdir(parents=True, exist_ok=True)
    return PREVIEW_DIR / f"{uuid.uuid4().hex}.{ext}"


def prune_previews() -> None:
    files = sorted(PREVIEW_DIR.glob("*"), key=lambda p: p.stat().st_mtime, reverse=True)
    for old in files[KEEP_PREVIEWS:]:
        try:
            old.unlink()
        except OSError:
            pass


def clip_info(path: Path, favorites: set[str]) -> dict:
    st = path.stat()
    r = rel(path)
    return {
        "path": r,
        "name": path.name,
        "stem": path.stem,
        "ext": path.suffix.lower().lstrip("."),
        "size": st.st_size,
        "mtime": st.st_mtime,
        "duration": cached_duration(path),
        "favorite": r in favorites,
    }


# =============================================================================
# ROUTES: STATIC & MEDIA
# =============================================================================
@app.get("/")
def index():
    return send_from_directory(STATIC_DIR, "index.html")


@app.get("/static/<path:name>")
def static_files(name: str):
    return send_from_directory(STATIC_DIR, name)


@app.get("/media/<path:relative>")
def media(relative: str):
    path = safe_path(relative)
    download = request.args.get("download") == "1"
    return send_file(path, conditional=True, as_attachment=download, download_name=path.name)


@app.get("/preview/<name>")
def preview_file(name: str):
    if not _TOKEN.match(name):
        raise ApiError("Bad preview name.", 404)
    return send_from_directory(PREVIEW_DIR, name, conditional=True)


# =============================================================================
# ROUTES: LIBRARY
# =============================================================================
@app.get("/api/library")
def library():
    favorites = set(load_state().get("favorites", []))
    folders = []
    dirs = [OUTPUT_DIR] + sorted(
        (d for d in OUTPUT_DIR.iterdir() if d.is_dir() and not d.name.startswith(".")),
        key=lambda d: d.name.lower(),
    )
    trash = OUTPUT_DIR / TRASH_NAME
    if trash.is_dir():
        dirs.append(trash)
    all_files = {d: sorted((f for f in d.iterdir() if is_audio(f)), key=lambda f: f.name.lower())
                 for d in dirs}
    # Probe durations in parallel: the first load of a big library otherwise takes a while.
    with ThreadPoolExecutor(max_workers=8) as pool:
        infos = {d: list(pool.map(lambda f: clip_info(f, favorites), files))
                 for d, files in all_files.items()}
    origins = load_state().get("trash", {})
    for clip in infos.get(trash, []):
        clip["origin"] = origins.get(clip["name"])
    for d in dirs:
        name = "" if d == OUTPUT_DIR else d.name
        if name == "" and not infos[d]:
            continue
        folders.append({
            "name": name,
            "partial": d.name.endswith(".partial"),
            "trash": d == trash,
            "clips": infos[d],
        })
    return jsonify(folders=folders, formats=list(FORMATS), sizes=sorted(VIDEO_SIZES),
                   sample_rates=sorted(SAMPLE_RATES))


@app.post("/api/rename")
def rename_clip():
    data = body()
    src = safe_path(data.get("path"))
    stem = clean_name(data.get("name"), "file name")
    ext = src.suffix
    if stem.lower().endswith(ext.lower()):
        stem = stem[: -len(ext)].rstrip(" .") or stem
    elif "." in stem and stem.rsplit(".", 1)[1].lower() in AUDIO_EXTS:
        raise ApiError("Renaming can't change the format. Use Convert / Export for that.")
    target = src.with_name(stem + ext)
    if target == src:
        return jsonify(path=rel(src))
    if target.exists() and target.name.lower() != src.name.lower():
        raise ApiError(f"'{target.name}' already exists in this folder.", 409)
    old = rel(src)
    src.rename(target)
    rename_favorite(old, rel(target))
    return jsonify(path=rel(target))


@app.post("/api/folder/create")
def create_folder():
    name = clean_name(body().get("name"), "folder name")
    if name.startswith("."):
        raise ApiError("Folder names can't start with a dot.")
    path = OUTPUT_DIR / name
    if path.exists():
        raise ApiError(f"Folder '{name}' already exists.", 409)
    path.mkdir()
    return jsonify(name=name)


@app.post("/api/folder/rename")
def rename_folder():
    data = body()
    old_name = data.get("folder")
    if not old_name or old_name == TRASH_NAME:
        raise ApiError("This folder can't be renamed.")
    src = folder_path(old_name)
    new_name = clean_name(data.get("name"), "folder name")
    if new_name.startswith("."):
        raise ApiError("Folder names can't start with a dot.")
    target = OUTPUT_DIR / new_name
    if target.exists() and target.name.lower() != src.name.lower():
        raise ApiError(f"Folder '{new_name}' already exists.", 409)
    old_prefix = rel(src) + "/"
    src.rename(target)
    with _state_lock:
        state = load_state()
        state["favorites"] = [new_name + "/" + f[len(old_prefix):] if f.startswith(old_prefix) else f
                              for f in state.get("favorites", [])]
        save_state(state)
    return jsonify(name=new_name)


@app.post("/api/folder/delete")
def delete_folder():
    name = body().get("folder")
    if not name or name == TRASH_NAME:
        raise ApiError("This folder can't be deleted.")
    path = folder_path(name)
    for f in list(path.iterdir()):
        if f.is_file():
            old = rel(f)
            move_to_trash(f)
            rename_favorite(old, None)
    try:
        path.rmdir()
    except OSError:
        raise ApiError("The folder still contains subfolders; remove them in Explorer.")
    return jsonify(ok=True)


@app.post("/api/move")
def move_clips():
    data = body()
    dest = folder_path(data.get("folder") or "", create=True)
    if dest.name == TRASH_NAME:
        raise ApiError("Use Delete to move clips to the trash.")
    copy = bool(data.get("copy"))
    moved = []
    for r in data.get("paths") or []:
        src = safe_path(r)
        if src.parent == dest and not copy:
            continue
        target = unique_path(dest, src.stem, src.suffix.lstrip("."))
        if copy:
            shutil.copy2(src, target)
        else:
            old = rel(src)
            shutil.move(str(src), str(target))
            rename_favorite(old, rel(target))
            if src.parent.name == TRASH_NAME:
                forget_trash([src.name])
        moved.append(rel(target))
    return jsonify(paths=moved)


@app.post("/api/restore")
def restore_clips():
    """Move trashed clips back to the folder they were deleted from."""
    origins = load_state().get("trash", {})
    restored = []
    for r in body().get("paths") or []:
        src = safe_path(r)
        if src.parent.name != TRASH_NAME:
            continue
        origin = Path(origins.get(src.name) or src.name)
        dest = (OUTPUT_DIR / origin).parent.resolve()
        if not dest.is_relative_to(OUTPUT_DIR.resolve()) or dest.name == TRASH_NAME:
            dest = OUTPUT_DIR
        dest.mkdir(parents=True, exist_ok=True)
        target = unique_path(dest, origin.stem, src.suffix.lstrip("."))
        shutil.move(str(src), str(target))
        forget_trash([src.name])
        restored.append(rel(target))
    return jsonify(paths=restored)


@app.post("/api/delete")
def delete_clips():
    """Moves clips to the trash; clips already in the trash are deleted permanently."""
    removed = 0
    trashed = []
    for r in body().get("paths") or []:
        src = safe_path(r)
        if src.parent.name == TRASH_NAME:
            src.unlink()
            forget_trash([src.name])
        else:
            trashed.append(rel(move_to_trash(src)))
        rename_favorite(r, None)
        removed += 1
    return jsonify(removed=removed, trashed=trashed)


@app.post("/api/trash/empty")
def empty_trash():
    trash = OUTPUT_DIR / TRASH_NAME
    count = 0
    if trash.is_dir():
        for f in trash.iterdir():
            if f.is_file():
                f.unlink()
                count += 1
    with _state_lock:
        state = load_state()
        state["trash"] = {}
        save_state(state)
    return jsonify(removed=count)


@app.post("/api/favorite")
def favorite():
    data = body()
    r = rel(safe_path(data.get("path")))
    with _state_lock:
        state = load_state()
        favs = [f for f in state.get("favorites", []) if f != r]
        if data.get("value"):
            favs.append(r)
        state["favorites"] = favs
        save_state(state)
    return jsonify(favorite=bool(data.get("value")))


@app.post("/api/zip")
def zip_clips():
    paths = [safe_path(r) for r in (body().get("paths") or [])]
    if not paths:
        raise ApiError("Select at least one clip.")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_STORED) as zf:
        used = set()
        for p in paths:
            arc = rel(p)
            if arc in used:
                continue
            used.add(arc)
            zf.write(p, arc)
    buf.seek(0)
    return send_file(buf, mimetype="application/zip", as_attachment=True,
                     download_name=f"clips_{time.strftime('%Y%m%d_%H%M%S')}.zip")


@app.post("/api/upload")
def upload():
    """Upload audio/video files into the library (default folder: Uploads)."""
    folder = request.form.get("folder") or UPLOADS_FOLDER
    dest = folder_path(folder, create=True)
    saved = []
    for f in request.files.getlist("files"):
        name = Path(f.filename or "upload").name
        ext = Path(name).suffix.lower().lstrip(".")
        if ext not in AUDIO_EXTS:
            raise ApiError(f"'{name}' is not a supported audio/video file.")
        target = unique_path(dest, clean_name(Path(name).stem, "file name"), ext)
        f.save(target)
        saved.append(rel(target))
    if not saved:
        raise ApiError("No files received.")
    return jsonify(paths=saved)


@app.post("/api/upload-image")
def upload_image():
    f = request.files.get("image")
    if f is None:
        raise ApiError("No image received.")
    ext = Path(f.filename or "").suffix.lower().lstrip(".")
    if ext not in IMAGE_EXTS:
        raise ApiError("Use a PNG, JPG, WEBP, BMP or GIF image.")
    IMAGE_DIR.mkdir(parents=True, exist_ok=True)
    token = f"{uuid.uuid4().hex}.{ext}"
    f.save(IMAGE_DIR / token)
    return jsonify(image=token)


# =============================================================================
# ROUTES: EDITING
# =============================================================================
def _format(data: dict, default: str) -> str:
    fmt = str(data.get("format") or default).lower()
    if fmt not in FORMATS:
        raise ApiError(f"Unsupported format: {fmt}")
    return fmt


@app.post("/api/process")
def process():
    """The one editing endpoint: selection (trim/cut) + effects + format conversion.

    JSON: {path, mode: none|keep|remove, start, end, effects: {...}, format, bitrate,
           sample_rate, channels, video: {style, size, color, wave_color, image},
           name, folder, replace, preview}
    """
    data = body()
    src = safe_path(data.get("path"))
    info = probe(src)
    if not info["has_audio"]:
        raise ApiError("This file has no audio track.")
    src_fmt = EXT_TO_FORMAT.get(src.suffix.lower().lstrip("."), "wav")
    fmt = _format(data, src_fmt)
    preview = bool(data.get("preview"))
    if preview and fmt != "mp4":
        fmt_for_file = "mp3" if fmt not in ("wav", "flac") else fmt
    else:
        fmt_for_file = fmt

    start = data.get("start")
    end = data.get("end")
    start = float(start) if start is not None else None
    end = float(end) if end is not None else None
    parts, label = selection_graph("0:a", data.get("mode", "none"), start, end, info["duration"])
    fx = effects_filters(data.get("effects") or {}, info["sample_rate"])
    if fx:
        parts.append(f"[{label}]{','.join(fx)}[fx]")
        label = "fx"
    if not parts:
        parts.append("[0:a]anull[src]")
        label = "src"

    tmp = temp_output(FORMATS[fmt_for_file]["ext"])
    stem = output_stem(data.get("name"), src.stem)
    render(["-i", str(src)], parts, label, fmt_for_file, data, info["sample_rate"], tmp, title=stem)

    if preview:
        prune_previews()
        return jsonify(preview=f"/preview/{tmp.name}", kind="video" if tmp.suffix == ".mp4" and
                       (data.get("video") or {}).get("style", "none") != "none" else "audio",
                       duration=probe(tmp)["duration"])

    replace = bool(data.get("replace"))
    old = rel(src)
    out_dir = folder_path(data.get("folder"), create=True) if "folder" in data else src.parent
    if out_dir.name == TRASH_NAME:
        out_dir = OUTPUT_DIR
    final = finish_output(tmp, src, out_dir, stem, FORMATS[fmt]["ext"], replace)
    if replace:
        rename_favorite(old, rel(final))
    return jsonify(path=rel(final))


@app.post("/api/split")
def split():
    """Split a clip in two at `at` seconds -> <stem>_part1 and <stem>_part2."""
    data = body()
    src = safe_path(data.get("path"))
    info = probe(src)
    at = _num(data.get("at"), -1, -1, 1e9)
    if not info["duration"] or not 0.05 < at < info["duration"] - 0.05:
        raise ApiError("Put the playhead inside the clip (not at the very start or end) to split.")
    fmt = _format(data, EXT_TO_FORMAT.get(src.suffix.lower().lstrip("."), "wav"))
    outputs = []
    for i, (s, e) in enumerate(((0.0, at), (at, info["duration"] + 1)), start=1):
        parts, label = selection_graph("0:a", "keep", s, e, info["duration"])
        tmp = temp_output(FORMATS[fmt]["ext"])
        stem = f"{src.stem}_part{i}"
        render(["-i", str(src)], parts, label, fmt, data, info["sample_rate"], tmp, title=stem)
        outputs.append(rel(finish_output(tmp, None, src.parent, stem, FORMATS[fmt]["ext"], False)))
    if data.get("replace"):
        old = rel(src)
        move_to_trash(src)
        rename_favorite(old, None)
    return jsonify(paths=outputs)


@app.post("/api/merge")
def merge():
    """Join clips in order, with an optional silent gap or crossfade between them."""
    data = body()
    srcs = [safe_path(r) for r in (data.get("paths") or [])]
    if len(srcs) < 2:
        raise ApiError("Select at least two clips to merge.")
    infos = [probe(p) for p in srcs]
    if not all(i["has_audio"] for i in infos):
        raise ApiError("One of the clips has no audio track.")
    fmt = _format(data, "wav")
    sr = int(data.get("sample_rate") or 0) if data.get("sample_rate") else 0
    sr = sr if sr in SAMPLE_RATES else max(i["sample_rate"] for i in infos)
    gap = _num(data.get("gap"), 0, 0, 30)
    crossfade = _num(data.get("crossfade"), 0, 0, 10)
    shortest = min((i["duration"] or 0) for i in infos)
    if crossfade and crossfade >= shortest:
        crossfade = max(0.0, shortest - 0.05)

    inputs: list[str] = []
    parts: list[str] = []
    for n, p in enumerate(srcs):
        inputs += ["-i", str(p)]
        parts.append(f"[{n}:a:0]aformat=sample_fmts=fltp:sample_rates={sr}:"
                     f"channel_layouts=stereo[m{n}]")
    if crossfade > 0:
        prev = "m0"
        for n in range(1, len(srcs)):
            out = f"x{n}"
            parts.append(f"[{prev}][m{n}]acrossfade=d={crossfade:.3f}:c1=tri:c2=tri[{out}]")
            prev = out
        label = prev
    else:
        labels = []
        for n in range(len(srcs)):
            labels.append(f"[m{n}]")
            if gap > 0 and n < len(srcs) - 1:
                parts.append(f"anullsrc=r={sr}:cl=stereo,atrim=duration={gap:.3f},"
                             f"aformat=sample_fmts=fltp[g{n}]")
                labels.append(f"[g{n}]")
        parts.append(f"{''.join(labels)}concat=n={len(labels)}:v=0:a=1[cat]")
        label = "cat"
    fx = effects_filters(data.get("effects") or {}, sr)
    if fx:
        parts.append(f"[{label}]{','.join(fx)}[fx]")
        label = "fx"

    stem = output_stem(data.get("name"), "merged")
    out_dir = folder_path(data.get("folder"), create=True) if data.get("folder") else srcs[0].parent
    if out_dir.name == TRASH_NAME:
        out_dir = OUTPUT_DIR
    tmp = temp_output(FORMATS[fmt]["ext"])
    render(inputs, parts, label, fmt, data, sr, tmp, title=stem)
    final = finish_output(tmp, None, out_dir, stem, FORMATS[fmt]["ext"], False)
    return jsonify(path=rel(final))


@app.post("/api/convert")
def convert():
    """Batch convert: every selected clip to one format, next to the original."""
    data = body()
    fmt = _format(data, "mp3")
    out = []
    for r in data.get("paths") or []:
        src = safe_path(r)
        info = probe(src)
        if not info["has_audio"]:
            raise ApiError(f"'{src.name}' has no audio track.")
        tmp = temp_output(FORMATS[fmt]["ext"])
        fx = effects_filters(data.get("effects") or {}, info["sample_rate"])
        parts = [f"[0:a]{','.join(fx)}[fx]"] if fx else ["[0:a]anull[fx]"]
        render(["-i", str(src)], parts, "fx", fmt, data, info["sample_rate"], tmp, title=src.stem)
        replace = bool(data.get("replace"))
        final = finish_output(tmp, src, src.parent, src.stem, FORMATS[fmt]["ext"], replace)
        if replace:
            rename_favorite(r, rel(final))
        out.append(rel(final))
    if not out:
        raise ApiError("Select at least one clip.")
    return jsonify(paths=out)


# =============================================================================
# ROUTES: EXTRACTION JOBS (runs src/main.py or yt-dlp as a subprocess)
# =============================================================================
class Job:
    """One background process whose console output is streamed to the browser.

    tqdm redraws its bars with '\\r', so a '\\r' replaces the current "live" line
    instead of adding a new one.
    """

    def __init__(self, title: str, cmd: list[str]) -> None:
        self.id = uuid.uuid4().hex[:8]
        self.title = title
        self.cmd = cmd
        self.lines: list[str] = []
        self.dropped = 0  # lines trimmed from the front of self.lines
        self.live = ""
        self.exit_code: int | None = None
        self.started = time.time()
        self.ended: float | None = None
        self.lock = threading.Lock()
        env = {**os.environ, "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8"}
        flags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
        self.proc = subprocess.Popen(cmd, cwd=PROJECT_ROOT, env=env, stdin=subprocess.DEVNULL,
                                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                     creationflags=flags)
        threading.Thread(target=self._pump, daemon=True).start()

    def _pump(self) -> None:
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        carriage = False
        while True:
            chunk = self.proc.stdout.read1(4096)
            if not chunk:
                break
            text = decoder.decode(chunk)
            with self.lock:
                for ch in text:
                    if ch == "\n":
                        self.lines.append(self.live)
                        self.live, carriage = "", False
                    elif ch == "\r":
                        carriage = True
                    else:
                        if carriage:
                            self.live, carriage = "", False
                        self.live += ch
                if len(self.lines) > 5000:  # keep memory bounded on very long playlists
                    self.dropped += len(self.lines) - 5000
                    self.lines = self.lines[-5000:]
        self.proc.wait()
        with self.lock:
            if self.live:
                self.lines.append(self.live)
                self.live = ""
            self.exit_code = self.proc.returncode
            self.ended = time.time()

    @property
    def running(self) -> bool:
        return self.exit_code is None

    def stop(self) -> None:
        if not self.running:
            return
        if os.name == "nt":  # kill the whole tree (ffmpeg children included)
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(self.proc.pid)],
                           capture_output=True)
        else:
            self.proc.terminate()


_job: Job | None = None
_job_lock = threading.Lock()


def start_job(title: str, cmd: list[str]) -> Job:
    global _job
    with _job_lock:
        if _job and _job.running:
            raise ApiError("A job is already running. Wait for it or stop it first.", 409)
        _job = Job(title, cmd)
        return _job


@app.post("/api/extract")
def extract():
    """mode 'clips': run the dialogue clipper; mode 'full': grab the whole audio via yt-dlp."""
    data = body()
    url = str(data.get("url") or "").strip()
    if not re.match(r"^https?://", url):
        raise ApiError("Paste a full video or playlist URL (starting with http).")
    if data.get("mode") == "full":
        fmt = str(data.get("format") or "mp3").lower()
        if fmt not in ("mp3", "wav", "m4a", "flac", "opus"):
            raise ApiError(f"Unsupported format for full-audio download: {fmt}")
        out = OUTPUT_DIR / clean_name(data.get("folder") or DOWNLOADS_FOLDER, "folder name")
        out.mkdir(parents=True, exist_ok=True)
        cmd = [sys.executable, "-m", "yt_dlp", "-x", "--audio-format", fmt,
               "--audio-quality", "0", "--newline", "--no-mtime",
               "-o", str(out / "%(title).80B.%(ext)s")]
        if not data.get("playlist"):
            cmd.append("--no-playlist")
        start, end = str(data.get("start") or "").strip(), str(data.get("end") or "").strip()
        if start or end:
            for t in (start, end):
                if t and not re.match(r"^\d+(:\d{1,2}){0,2}(\.\d+)?$", t):
                    raise ApiError(f"Times look like 1:23 or 0:01:23.5, not '{t}'.")
            cmd += ["--download-sections", f"*{start or '0'}-{end or 'inf'}",
                    "--force-keyframes-at-cuts"]
        cmd.append(url)
        job = start_job(f"Full audio: {url}", cmd)
    else:
        job = start_job(f"Extract clips: {url}", [sys.executable, "-u", str(MAIN_SCRIPT), url])
    return jsonify(id=job.id)


@app.post("/api/extract/file")
def extract_file():
    """Upload one audio/video file and run the Whisper-based clipper on it."""
    f = request.files.get("file")
    if f is None:
        raise ApiError("No file received.")
    name = Path(f.filename or "upload").name
    ext = Path(name).suffix.lower().lstrip(".")
    if ext not in AUDIO_EXTS:
        raise ApiError(f"'{name}' is not a supported audio/video file.")
    TEMP_DIR.mkdir(parents=True, exist_ok=True)
    target = unique_path(TEMP_DIR, clean_name(Path(name).stem, "file name"), ext)
    f.save(target)
    job = start_job(f"Extract clips: {target.name}",
                    [sys.executable, "-u", str(MAIN_SCRIPT), "--file", str(target)])
    return jsonify(id=job.id)


@app.get("/api/extract/status")
def extract_status():
    if _job is None:
        return jsonify(job=None)
    since = int(request.args.get("since") or 0)
    with _job.lock:
        # `since` counts lines from the job's start, including any trimmed ones.
        total = _job.dropped + len(_job.lines)
        return jsonify(job={
            "id": _job.id, "title": _job.title, "running": _job.running,
            "exit_code": _job.exit_code, "elapsed": (_job.ended or time.time()) - _job.started,
            "lines": _job.lines[max(0, since - _job.dropped):],
            "total": total, "live": _job.live,
        })


@app.post("/api/extract/stop")
def extract_stop():
    if _job:
        _job.stop()
    return jsonify(ok=True)


# =============================================================================
# MAIN
# =============================================================================
def main() -> int:
    parser = argparse.ArgumentParser(description="Web UI for the dialogue clip library.")
    parser.add_argument("--host", default="127.0.0.1",
                        help="Interface to bind (default: localhost only).")
    parser.add_argument("--port", type=int, default=5000)
    parser.add_argument("--no-browser", action="store_true", help="Don't open a browser tab.")
    args = parser.parse_args()

    check_ffmpeg()
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    PREVIEW_DIR.mkdir(parents=True, exist_ok=True)
    url = f"http://{'127.0.0.1' if args.host in ('0.0.0.0', '::') else args.host}:{args.port}"
    print(f"Dialogue Clipper web UI running at {url}  (Ctrl+C to stop)")
    if not args.no_browser:
        threading.Timer(1.0, lambda: webbrowser.open(url)).start()
    app.run(host=args.host, port=args.port, threaded=True, debug=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
