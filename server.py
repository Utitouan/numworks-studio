#!/usr/bin/env python3
"""
NumWorks Media Studio — Local Server (NWM2 Codec)
Serves the static web app (docs/) and compiles optimized .nwa apps using
ffmpeg + Pillow + NumPy + arm-none-eabi-gcc + nwlink.

Supports:
  - Unified NWM2 binary format (Video & Photo Gallery)
  - Shared JPEG DQT/DHT header stripping (saves ~600 B/frame)
  - Closed-loop Inter-Frame Tile-Delta P-frames over LCD GRAM (2x-10x smaller)
  - 160x120 -> 320x240 RGB565 bilinear 2x upscaling (up to 24 FPS or 4-8+ min)
  - Optional grayscale (zero chroma) & spatial/temporal FFmpeg hqdn3d denoising
"""

import io
import json
import math
import mimetypes
import os
import re
import shutil
import struct
import subprocess
import tempfile
import threading
import time
import unicodedata
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageOps

ROOT_DIR = Path(__file__).resolve().parent
DOCS_DIR = ROOT_DIR / "docs"
FIRMWARE_DIR = ROOT_DIR / "firmware"
NWLINK_BIN = FIRMWARE_DIR / "node_modules" / ".bin" / "nwlink"
HUFF_OPT_JS = DOCS_DIR / "jpeg-huff-opt.js"
BUILDS_ROOT = Path(tempfile.gettempdir()) / "numworks_studio_builds"
BUILDS_ROOT.mkdir(parents=True, exist_ok=True)

FLASH_LIMIT_KB = 2496
DEFAULT_SAFE_KB = 2496  # Target full 2496 KB (with safe firmware+icon reserve)
MAX_UPLOAD_BYTES = 500 * 1024 * 1024  # 500 MB max upload

MEDIA_MAGIC = 0x4E574D32  # "NWM2"
MEDIA_MODE_VIDEO = 0
MEDIA_MODE_GALLERY = 1

MEDIA_FLAG_LOOP = 1 << 0
MEDIA_FLAG_SHOW_HUD = 1 << 1
MEDIA_FLAG_SLIDESHOW = 1 << 2
MEDIA_FLAG_SCALE_2X = 1 << 3
MEDIA_FLAG_SCALE_4_3 = 1 << 4

FRAME_LEN_MASK = 0x00FFFFFF
FRAME_FLAG_KEYFRAME = 1 << 24
FRAME_FLAG_SHARED_HDR = 1 << 25
FRAME_REPEAT_SHIFT = 26
FRAME_REPEAT_MAX = 63

BUILD_REGISTRY = {}
BUILD_LOCK = threading.Lock()


def sanitize_ascii(text: str, max_len: int = 36, fallback: str = "") -> str:
    if not text:
        return fallback
    normalized = unicodedata.normalize("NFKD", text)
    ascii_bytes = normalized.encode("ascii", "ignore").decode("ascii")
    cleaned = "".join(ch if 32 <= ord(ch) <= 126 else " " for ch in ascii_bytes)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len].rstrip()
    return cleaned or fallback


def slugify_filename(name: str) -> str:
    base = sanitize_ascii(name, max_len=28, fallback="numworks_app").lower()
    slug = re.sub(r"[^a-z0-9]+", "-", base).strip("-")
    return (slug or "numworks-app") + ".nwa"


def parse_multipart(content_type: str, body: bytes):
    m = re.search(r'boundary=(?:"([^"]+)"|([^;\s]+))', content_type, re.IGNORECASE)
    if not m:
        raise ValueError("Missing multipart boundary")
    boundary = (m.group(1) or m.group(2)).encode("latin1")
    delimiter = b"--" + boundary
    parts = body.split(delimiter)
    fields = {}
    files = {}

    for part in parts[1:]:
        if part.startswith(b"--"):
            break
        if part.startswith(b"\r\n"):
            part = part[2:]
        if part.endswith(b"\r\n"):
            part = part[:-2]
        sep_idx = part.find(b"\r\n\r\n")
        if sep_idx == -1:
            continue
        raw_headers = part[:sep_idx].decode("utf-8", errors="replace")
        payload = part[sep_idx + 4 :]

        disp = ""
        for line in raw_headers.split("\r\n"):
            if line.lower().startswith("content-disposition:"):
                disp = line
                break
        name_m = re.search(r'name="([^"]+)"', disp)
        if not name_m:
            continue
        field_name = name_m.group(1)
        filename_m = re.search(r'filename="([^"]*)"', disp)
        if filename_m is not None:
            files.setdefault(field_name, []).append(
                {
                    "filename": filename_m.group(1),
                    "data": payload,
                }
            )
        else:
            fields.setdefault(field_name, []).append(
                payload.decode("utf-8", errors="replace")
            )

    return fields, files


def get_field(fields, name, default=""):
    vals = fields.get(name)
    return vals[0] if vals else default


def make_numworks_icon(img: Image.Image, rounded: bool = True) -> Image.Image:
    img = ImageOps.exif_transpose(img).convert("RGBA")
    scale = 6
    tw, th = 55 * scale, 56 * scale
    pad = 2 * scale
    inner_w, inner_h = tw - 2 * pad, th - 2 * pad

    fitted = ImageOps.fit(img, (inner_w, inner_h), method=Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (tw, th), (255, 255, 255, 255))

    if rounded:
        mask = Image.new("L", (inner_w, inner_h), 0)
        draw = ImageDraw.Draw(mask)
        draw.rounded_rectangle(
            [0, 0, inner_w - 1, inner_h - 1], radius=11 * scale, fill=255
        )
        layer = Image.new("RGBA", (inner_w, inner_h), (255, 255, 255, 0))
        layer.paste(fitted, (0, 0), mask)
        canvas.alpha_composite(layer, (pad, pad))
    else:
        canvas.alpha_composite(fitted, (pad, pad))

    return canvas.resize((55, 56), Image.Resampling.LANCZOS).convert("RGB")


def make_default_icon(mode: str) -> Image.Image:
    scale = 8
    w, h = 55 * scale, 56 * scale
    canvas = Image.new("RGBA", (w, h), (255, 255, 255, 255))
    d = ImageDraw.Draw(canvas)
    if mode == "gallery":
        d.rounded_rectangle(
            [2 * scale, 2 * scale, w - 2 * scale - 1, h - 2 * scale - 1],
            radius=12 * scale,
            fill=(47, 129, 247, 255),
        )
        d.ellipse(
            [13 * scale, 13 * scale, 23 * scale, 23 * scale], fill=(255, 214, 70, 255)
        )
        d.polygon(
            [
                (10 * scale, 42 * scale),
                (24 * scale, 24 * scale),
                (35 * scale, 36 * scale),
                (40 * scale, 30 * scale),
                (46 * scale, 42 * scale),
            ],
            fill=(255, 255, 255, 255),
        )
    else:
        d.rounded_rectangle(
            [2 * scale, 2 * scale, w - 2 * scale - 1, h - 2 * scale - 1],
            radius=12 * scale,
            fill=(245, 166, 35, 255),
        )
        d.polygon(
            [
                (20 * scale, 15 * scale),
                (20 * scale, 41 * scale),
                (41 * scale, 28 * scale),
            ],
            fill=(255, 255, 255, 255),
        )
    return canvas.resize((55, 56), Image.Resampling.LANCZOS).convert("RGB")


def fit_frame_320x240(img: Image.Image, fit_mode: str = "cover") -> Image.Image:
    img = ImageOps.exif_transpose(img).convert("RGB")
    if fit_mode == "contain":
        contained = ImageOps.contain(img, (320, 240), method=Image.Resampling.LANCZOS)
        bg = Image.new("RGB", (320, 240), (0, 0, 0))
        ox = (320 - contained.width) // 2
        oy = (240 - contained.height) // 2
        bg.paste(contained, (ox, oy))
        return bg
    return ImageOps.fit(img, (320, 240), method=Image.Resampling.LANCZOS)


def encode_jpeg(img: Image.Image, quality: int, optimize: bool = False) -> bytes:
    buf = io.BytesIO()
    img.save(
        buf,
        format="JPEG",
        quality=int(quality),
        subsampling=2,
        progressive=False,
        optimize=optimize,
    )
    return buf.getvalue()


def extract_shared_tables_and_entropy(jb: bytes):
    """
    Parse a baseline 4:2:0 JPEG (with standard DHT) into:
      - shared_tables: SOI + all DQT + all DHT segments
      - entropy: raw scan bytes after SOS, with trailing EOI (FF D9) stripped
    """
    if len(jb) < 4 or jb[0] != 0xFF or jb[1] != 0xD8:
        raise ValueError("Invalid JPEG (missing SOI)")

    tables = bytearray(b"\xff\xd8")
    i = 2
    n = len(jb)
    while i < n - 1:
        if jb[i] != 0xFF:
            raise ValueError("Invalid JPEG marker alignment")
        while i < n and jb[i] == 0xFF:
            i += 1
        if i >= n:
            break
        marker = jb[i]
        i += 1
        if marker == 0xD9:
            break
        seg_len = (jb[i] << 8) | jb[i + 1]
        seg_end = i + seg_len
        if marker in (0xDB, 0xC4):  # DQT or DHT
            tables.append(0xFF)
            tables.append(marker)
            tables.extend(jb[i:seg_end])
        elif marker == 0xDA:  # SOS -> entropy data starts right after SOS segment
            entropy = jb[seg_end:]
            if entropy.endswith(b"\xff\xd9"):
                entropy = entropy[:-2]
            return bytes(tables), entropy
        i = seg_end
    raise ValueError("JPEG SOS marker not found")


def pack_nwm2_blob(
    mode: int, frame_ms: int, flags: int, shared_tables: bytes, entries: list
) -> bytes:
    """
    Pack frames into NWM2 format.
    entries: list of dicts { "data": bytes, "flags": int (FRAME_FLAG_*), "caption": str }
    """
    n = len(entries)
    header_size = 32 + n * 12

    # Shared tables (aligned to 4 bytes)
    shared_off = 0
    shared_len = len(shared_tables) if shared_tables else 0
    shared_padded = bytearray()
    if shared_len > 0:
        shared_off = header_size
        shared_padded.extend(shared_tables)
        while len(shared_padded) % 4 != 0:
            shared_padded.append(0)

    # Deduplicated caption string pool
    str_pool_base = header_size + len(shared_padded)
    caption_map = {}
    string_pool = bytearray()
    cap_offsets = []

    for ent in entries:
        cap = sanitize_ascii(ent.get("caption", ""), max_len=42)
        if not cap:
            cap_offsets.append(0)
        else:
            if cap not in caption_map:
                caption_map[cap] = len(string_pool)
                string_pool.extend(cap.encode("ascii"))
                string_pool.append(0)
            cap_offsets.append(str_pool_base + caption_map[cap])

    while len(string_pool) % 4 != 0:
        string_pool.append(0)

    out = bytearray()
    out += struct.pack(
        "<IIIIIIII",
        MEDIA_MAGIC,
        mode,
        n,
        int(frame_ms),
        int(flags),
        shared_off,
        shared_len,
        0,
    )

    cur_off = str_pool_base + len(string_pool)
    for i, ent in enumerate(entries):
        data = ent["data"]
        dlen = len(data)
        lf = (dlen & FRAME_LEN_MASK) | (ent["flags"] & ~FRAME_LEN_MASK)
        out += struct.pack("<III", cur_off if dlen > 0 else 0, lf, cap_offsets[i])
        if dlen > 0:
            cur_off += (dlen + 3) & ~3

    out += shared_padded
    out += string_pool

    for ent in entries:
        data = ent["data"]
        if not data:
            continue
        out += data
        pad = ((len(data) + 3) & ~3) - len(data)
        if pad:
            out += b"\x00" * pad

    return bytes(out)


def compile_nwa(
    work_dir: Path,
    app_name: str,
    media_bin_path: Path,
    icon_png_path: Path,
    out_nwa: Path,
):
    safe_name = sanitize_ascii(app_name, max_len=28, fallback="Media")
    escaped_name = safe_name.replace("\\", "\\\\").replace('"', '\\"')
    (work_dir / "app_name.h").write_text(
        f'#define APP_NAME "{escaped_name}"\n', encoding="utf-8"
    )

    build_obj_dir = work_dir / "obj"
    build_obj_dir.mkdir(exist_ok=True)

    cmd = [
        "make",
        "-C",
        str(FIRMWARE_DIR),
        f"BUILD_DIR={build_obj_dir}",
        f"APP_NAME_DIR={work_dir}",
        f"MEDIA_BIN={media_bin_path}",
        f"ICON_PNG={icon_png_path}",
        f"OUT_NWA={out_nwa}",
        "build",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if res.returncode != 0:
        raise RuntimeError(f"Compilation failed:\n{res.stdout}\n{res.stderr}")

    bin_check = work_dir / "check.bin"
    link_res = subprocess.run(
        [str(NWLINK_BIN), "nwa-bin", str(out_nwa), str(bin_check)],
        capture_output=True,
        text=True,
        timeout=60,
    )
    if link_res.returncode != 0:
        raise RuntimeError(
            f"nwlink verification failed:\n{link_res.stdout}\n{link_res.stderr}"
        )

    bin_bytes = bin_check.stat().st_size
    nwa_bytes = out_nwa.stat().st_size
    sectors_kb = math.ceil(bin_bytes / 65536) * 64
    bin_check.unlink(missing_ok=True)

    if sectors_kb > FLASH_LIMIT_KB:
        raise RuntimeError(
            f"L'application dépasse la mémoire flash NumWorks ({sectors_kb} Ko > {FLASH_LIMIT_KB} Ko). "
            "Réduisez la durée, les IPS ou choisissez un profil plus compact."
        )

    return {
        "nwaBytes": nwa_bytes,
        "binBytes": bin_bytes,
        "flashSectorsKb": sectors_kb,
        "flashLimitKb": FLASH_LIMIT_KB,
        "appName": safe_name,
    }


def probe_video_duration(video_path: Path) -> float:
    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        str(video_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    if res.returncode == 0 and res.stdout.strip():
        try:
            return max(0.0, float(res.stdout.strip()))
        except ValueError:
            pass
    return 0.0


def ffmpeg_error_to_user(stderr: str) -> str:
    """Map common FFmpeg stderr patterns to user-friendly French messages with actions."""
    stderr_lower = stderr.lower()

    # Codec not supported
    for codec in [
        "hevc",
        "h265",
        "vp9",
        "av1",
        "vp8",
        "mpeg4",
        "msmpeg4",
        "wmv",
        "vc1",
        "prores",
        "dnxhd",
    ]:
        if codec in stderr_lower:
            return (
                f"Codec vidéo non supporté ({codec.upper()}). "
                "Réencodez en H.264 :\n"
                "  ffmpeg -i input.mp4 -c:v libx264 -crf 23 -preset medium output.mp4"
            )

    # Missing encoder
    if "unknown encoder" in stderr_lower or "encoder not found" in stderr_lower:
        if "libx264" in stderr_lower or "libx265" in stderr_lower:
            return (
                "Encodeur H.264/HEVC manquant. Installez FFmpeg complet (pas la version lite) :\n"
                "  Windows: winget install Gyan.FFmpeg\n"
                "  macOS:   brew install ffmpeg\n"
                "  Linux:   sudo apt install ffmpeg  (ou dnf/pacman/zypper)"
            )

    # File not found / permission
    if "no such file" in stderr_lower or "permission denied" in stderr_lower:
        return "Fichier vidéo introuvable ou droits d'accès refusés."

    # Invalid data / corrupt
    if (
        "invalid data" in stderr_lower
        or "corrupt" in stderr_lower
        or "error parsing" in stderr_lower
    ):
        return "Fichier vidéo corrompu ou format invalide."

    # Timeout / interrupted
    if "interrupted" in stderr_lower or "timeout" in stderr_lower:
        return "Traitement vidéo interrompu (timeout). Essayez une vidéo plus courte."

    # Generic fallback
    first_line = (
        stderr.strip().split("\n")[0] if stderr.strip() else "Erreur FFmpeg inconnue"
    )
    return f"Erreur FFmpeg : {first_line[:200]}"


def pad_to_mcu(arr: np.ndarray, pad_h: int) -> np.ndarray:
    """Pad (H, W, 3) array vertically to a multiple of 16 for fast vectorized tile ops."""
    if arr.shape[0] == pad_h:
        return arr
    padded = np.zeros((pad_h, arr.shape[1], 3), dtype=np.uint8)
    padded[: arr.shape[0]] = arr
    return padded


def optimize_shared_huffman(
    shared_tables: bytes, entries: list, enc_w: int, enc_h: int
):
    """
    Losslessly transcode all shared-header JPEG entropy payloads in `entries`
    to use a single video-wide optimal canonical DHT via docs/jpeg-huff-opt.js.
    Guarantees bit-for-bit identical decoded pixels while saving 8%–25% flash space.
    """
    if (
        not shared_tables
        or not entries
        or not HUFF_OPT_JS.exists()
        or not shutil.which("node")
    ):
        return shared_tables, entries, 0

    cols = enc_w // 16
    rows = (enc_h + 15) // 16
    mask_bytes = (cols * rows + 7) // 8

    meta = []  # (entry_index, kind: 'kf'|'pf', prefix_bytes, w, h, entropy_bytes)
    for idx, ent in enumerate(entries):
        flags = ent["flags"]
        data = ent["data"]
        if not (flags & FRAME_FLAG_SHARED_HDR) or not data:
            continue
        if flags & FRAME_FLAG_KEYFRAME:
            meta.append((idx, "kf", b"", enc_w, enc_h, data))
        else:
            if len(data) <= 4 + mask_bytes:
                continue
            aw, ah = struct.unpack_from("<HH", data, 0)
            prefix = data[: 4 + mask_bytes]
            ent_bytes = data[4 + mask_bytes :]
            meta.append((idx, "pf", prefix, aw, ah, ent_bytes))

    if not meta:
        return shared_tables, entries, 0

    buf = bytearray()
    buf += struct.pack("<I", len(shared_tables))
    buf += shared_tables
    buf += struct.pack("<I", len(meta))
    for _, _, _, iw, ih, eb in meta:
        buf += struct.pack("<HHI", iw, ih, len(eb))
        buf += eb

    try:
        res = subprocess.run(
            ["node", str(HUFF_OPT_JS)],
            input=bytes(buf),
            capture_output=True,
            timeout=60,
        )
        if res.returncode != 0 or not res.stdout or res.stdout[0] != 1:
            return shared_tables, entries, 0

        out = res.stdout
        pos = 1
        new_sh_len = struct.unpack_from("<I", out, pos)[0]
        pos += 4
        new_shared = out[pos : pos + new_sh_len]
        pos += new_sh_len

        orig_sum = len(shared_tables)
        new_sum = len(new_shared)
        new_entries = [dict(e) for e in entries]
        for entry_idx, kind, prefix, _, _, orig_eb in meta:
            el = struct.unpack_from("<I", out, pos)[0]
            pos += 4
            new_eb = out[pos : pos + el]
            pos += el
            orig_sum += len(orig_eb)
            new_sum += len(new_eb)
            if kind == "kf":
                new_entries[entry_idx]["data"] = new_eb
            else:
                new_entries[entry_idx]["data"] = prefix + new_eb

        saved = max(0, orig_sum - new_sum)
        return new_shared, new_entries, saved
    except Exception:
        return shared_tables, entries, 0


def exact_nwm2_blob_size(shared_tables: bytes, entries: list) -> int:
    """Compute exact packed NWM2 byte size (matching pack_nwm2_blob)."""
    n = len(entries)
    total = 32 + n * 12
    if shared_tables:
        total += (len(shared_tables) + 3) & ~3
    seen = set()
    str_len = 0
    for ent in entries:
        cap = sanitize_ascii(ent.get("caption", ""), max_len=42)
        if cap and cap not in seen:
            seen.add(cap)
            str_len += len(cap) + 1
    total += (str_len + 3) & ~3
    for ent in entries:
        dlen = len(ent["data"])
        if dlen > 0:
            total += (dlen + 3) & ~3
    return total


def encode_video_stream(
    frame_paths: list,
    captions: list,
    w: int,
    h: int,
    quality: int,
    use_pframes: bool,
    diff_thresh: float,
    kf_interval: int,
    max_payload_bytes: int,
    run_huff_opt: bool = True,
    trim_to_fit: bool = True,
):
    """
    Encode frames with shared JPEG tables, lossless optimal shared DHT,
    exact static skip-frames, and ultra-clean zero-lag Tile-Delta P-frames.

    Anti-artifact guarantees:
      - Dark-scene perceptual weighting (1.55x sensitivity in shadows)
      - 4x4 subblock + max-pixel checks (catches thin cables, text, small motion)
      - Per-tile staleness cap (any subtly drifting tile forced to refresh <= 3 frames)
      - Global fade / camera-pan detector (>46% changed or >56% subtle drift -> full clean I-frame)
      - 240x180 always emits pure full clean I-frames + exact 0-byte static skips
    """
    cols = w // 16
    rows = (h + 15) // 16
    pad_h = rows * 16
    n_tiles = cols * rows
    mask_bytes = (n_tiles + 7) // 8
    sub_rows = [13, 14] if h == 240 else ([10, 11] if h == 180 else [7])

    # 240x180 uses seamless 4/3 upscaling so tile-delta is never used there
    effective_pframes = bool(use_pframes and h != 180)
    # Clamp diff_thresh strictly to perceptual zero-lag range [1.8, 3.4]
    clean_thresh = max(1.8, min(3.4, float(diff_thresh))) if effective_pframes else 0.0

    shared_tables = None
    entries = []
    # Allow generous headroom during raw pass because shared optimal DHT shrinks 8%–25%
    raw_stop_limit = (
        int(max_payload_bytes * 1.32) if run_huff_opt else max_payload_bytes
    )
    running_bytes = 32 + 640 + 512
    ref_arr = None
    stale_age = np.zeros((rows, cols), dtype=np.int16)
    kf_count = 0
    skip_count = 0
    changed_tiles_sum = 0
    truncated = False
    prev_caption = ""

    for idx, fpath in enumerate(frame_paths):
        with Image.open(fpath) as im_raw:
            im = im_raw.convert("RGB")
            arr = pad_to_mcu(np.asarray(im, dtype=np.uint8), pad_h)

        cap = captions[idx] if idx < len(captions) else ""
        force_sub_refresh = bool(prev_caption and cap != prev_caption)

        is_kf = (idx % kf_interval == 0) or (ref_arr is None)
        is_exact_skip = False
        changed_indices = []

        if not is_kf:
            diff = np.abs(arr.astype(np.int16) - ref_arr.astype(np.int16))
            luma_min = np.minimum(arr, ref_arr).mean(axis=2)
            dark_boost = np.where(
                luma_min < 64, 1.55, np.where(luma_min < 104, 1.22, 1.0)
            )
            wdiff = diff.mean(axis=2) * dark_boost

            tile_mad = wdiff.reshape(rows, 16, cols, 16).mean(axis=(1, 3))
            quad4_max = (
                wdiff.reshape(rows, 4, 4, cols, 4, 4).mean(axis=(2, 5)).max(axis=(1, 3))
            )
            px_max = diff.max(axis=2).reshape(rows, 16, cols, 16).max(axis=(1, 3))

            # Exact static skip-frame detection (safe for ALL modes including 240x180 & MJPEG!)
            if (
                not force_sub_refresh
                and float(tile_mad.max()) < 1.15
                and float(quad4_max.max()) < 3.0
                and int(px_max.max()) < 10
            ):
                is_exact_skip = True
            elif not effective_pframes:
                is_kf = True
            else:
                # Per-tile staleness guard: subtly drifting tiles cannot lag > 2 frames
                drifting = tile_mad >= 1.10
                stale_age = np.where(drifting, stale_age + 1, 0)

                changed_mask = (
                    (tile_mad >= clean_thresh)
                    | (quad4_max >= clean_thresh * 2.3)
                    | (px_max >= max(16.0, clean_thresh * 7.5))
                    | (stale_age >= 3)
                )

                if force_sub_refresh:
                    for sr in sub_rows:
                        if sr < rows:
                            changed_mask[sr, :] = True

                # Global fade / camera-pan detector -> clean full I-frame (zero checkerboard!)
                subtle_frac = float((tile_mad >= 1.30).mean())
                changed_frac = float(changed_mask.mean())
                if changed_frac > 0.46 or subtle_frac > 0.56:
                    is_kf = True
                else:
                    ys, xs = np.nonzero(changed_mask)
                    changed_indices = (ys * cols + xs).tolist()

        if is_exact_skip:
            can_merge = False
            if entries and entries[-1]["caption"] == cap:
                rep = (entries[-1]["flags"] >> FRAME_REPEAT_SHIFT) & FRAME_REPEAT_MAX
                if rep < FRAME_REPEAT_MAX:
                    entries[-1]["flags"] = (entries[-1]["flags"] & 0x03FFFFFF) | (
                        (rep + 1) << FRAME_REPEAT_SHIFT
                    )
                    can_merge = True
            if not can_merge:
                entries.append(
                    {"data": b"", "flags": FRAME_FLAG_SHARED_HDR, "caption": cap}
                )
                running_bytes += 12
            skip_count += 1
        elif is_kf:
            jb = encode_jpeg(im, quality, optimize=False)
            tables, entropy = extract_shared_tables_and_entropy(jb)
            if shared_tables is None:
                shared_tables = tables
            payload = entropy
            f_flags = FRAME_FLAG_KEYFRAME | FRAME_FLAG_SHARED_HDR
            need = 12 + ((len(payload) + 3) & ~3)

            if trim_to_fit and running_bytes + need > raw_stop_limit and entries:
                truncated = True
                break

            entries.append({"data": payload, "flags": f_flags, "caption": cap})
            running_bytes += need
            kf_count += 1
            changed_tiles_sum += n_tiles
            stale_age.fill(0)

            dec_im = Image.open(io.BytesIO(jb)).convert("RGB")
            ref_arr = pad_to_mcu(np.array(dec_im, dtype=np.uint8, copy=True), pad_h)
        else:
            n_chg = len(changed_indices)
            changed_tiles_sum += n_chg

            if n_chg == 0:
                entries.append(
                    {"data": b"", "flags": FRAME_FLAG_SHARED_HDR, "caption": cap}
                )
                running_bytes += 12
                skip_count += 1
            else:
                p_cols = min(n_chg, cols)
                p_rows = (n_chg + p_cols - 1) // p_cols
                atlas_w = p_cols * 16
                atlas_h = p_rows * 16
                atlas_arr = np.empty((atlas_h, atlas_w, 3), dtype=np.uint8)

                mask = bytearray(mask_bytes)
                last_color = np.zeros(3, dtype=np.uint8)

                for i_t, tidx in enumerate(changed_indices):
                    mask[tidx >> 3] |= 1 << (tidx & 7)
                    tr, tc = divmod(tidx, cols)
                    ar, ac = divmod(i_t, p_cols)
                    tile = arr[tr * 16 : (tr + 1) * 16, tc * 16 : (tc + 1) * 16]
                    atlas_arr[ar * 16 : (ar + 1) * 16, ac * 16 : (ac + 1) * 16] = tile
                    last_color = tile[8, 8]
                    stale_age[tr, tc] = 0

                for i_t in range(n_chg, p_cols * p_rows):
                    ar, ac = divmod(i_t, p_cols)
                    atlas_arr[ar * 16 : (ar + 1) * 16, ac * 16 : (ac + 1) * 16] = (
                        last_color
                    )

                atlas_im = Image.fromarray(atlas_arr, mode="RGB")
                jb = encode_jpeg(atlas_im, quality, optimize=False)
                tables, entropy = extract_shared_tables_and_entropy(jb)
                if shared_tables is None:
                    shared_tables = tables

                payload = struct.pack("<HH", atlas_w, atlas_h) + bytes(mask) + entropy
                f_flags = FRAME_FLAG_SHARED_HDR
                need = 12 + ((len(payload) + 3) & ~3)

                if trim_to_fit and running_bytes + need > raw_stop_limit and entries:
                    truncated = True
                    break

                entries.append({"data": payload, "flags": f_flags, "caption": cap})
                running_bytes += need

                dec_atlas = np.asarray(
                    Image.open(io.BytesIO(jb)).convert("RGB"), dtype=np.uint8
                )
                for i_t, tidx in enumerate(changed_indices):
                    tr, tc = divmod(tidx, cols)
                    ar, ac = divmod(i_t, p_cols)
                    ref_arr[tr * 16 : (tr + 1) * 16, tc * 16 : (tc + 1) * 16] = (
                        dec_atlas[ar * 16 : (ar + 1) * 16, ac * 16 : (ac + 1) * 16]
                    )

        prev_caption = cap

    # Lossless video-wide optimal shared Huffman transcoding
    huff_saved = 0
    if run_huff_opt and shared_tables and entries:
        shared_tables, entries, huff_saved = optimize_shared_huffman(
            shared_tables, entries, w, h
        )

    # Exact packed byte check & clean trim if needed
    exact_bytes = exact_nwm2_blob_size(shared_tables or b"", entries)
    if trim_to_fit and exact_bytes > max_payload_bytes and len(entries) > 1:
        truncated = True
        while len(entries) > 1 and exact_bytes > max_payload_bytes:
            popped = entries.pop()
            dlen = len(popped["data"])
            exact_bytes -= 12 + (((dlen + 3) & ~3) if dlen > 0 else 0)
        exact_bytes = exact_nwm2_blob_size(shared_tables or b"", entries)
        # Recount stats accurately after trimming
        kf_count = sum(1 for e in entries if e["flags"] & FRAME_FLAG_KEYFRAME)
        skip_count = sum(1 for e in entries if len(e["data"]) == 0)

    n_encoded = len(entries)
    avg_chg_pct = round(100.0 * changed_tiles_sum / max(1, n_encoded * n_tiles), 1)
    return (
        shared_tables or b"",
        entries,
        {
            "keyframes": kf_count,
            "pframes": n_encoded - kf_count,
            "skippedFrames": skip_count,
            "avgChangedPct": avg_chg_pct,
            "truncated": truncated,
            "payloadBytes": exact_bytes,
            "huffSavedBytes": huff_saved,
        },
    )


def probe_video_compressibility(
    video_path: Path,
    work_dir: Path,
    start_sec: float,
    req_dur: float,
    fit_mode: str,
    grayscale: bool,
):
    """
    Sample 10 evenly-spaced 2-frame bursts across the clip (~0.4s total) to measure
    REAL compressibility (including Huffman optimization ratio & clean zero-lag motion)
    at all 3 firmware resolutions: 320x240, 240x180, and 160x120.
    """
    probe_dir = work_dir / "probe"
    probe_dir.mkdir(exist_ok=True)
    n_spots = 10 if req_dur >= 10 else max(3, int(req_dur))

    vf_base = (
        "fps=14,scale=320:240:force_original_aspect_ratio=decrease:flags=lanczos,"
        "pad=320:240:(ow-iw)/2:(oh-ih)/2:black,hqdn3d=2:1.5:3:2"
        if fit_mode == "contain"
        else "fps=14,scale=320:240:force_original_aspect_ratio=increase:flags=lanczos,"
        "crop=320:240,hqdn3d=2:1.5:3:2"
    )
    if grayscale:
        vf_base += ",format=gray,format=rgb24"

    pairs_320 = []
    for k in range(n_spots):
        t_k = start_sec + ((k + 0.5) / n_spots) * max(0.5, req_dur - 0.3)
        sub_dir = probe_dir / f"s{k}"
        sub_dir.mkdir(exist_ok=True)
        res = subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-ss",
                f"{max(0.0, t_k):.3f}",
                "-i",
                str(video_path),
                "-t",
                "0.24",
                "-vf",
                vf_base,
                str(sub_dir / "p_%02d.png"),
            ],
            capture_output=True,
            timeout=15,
        )
        if res.returncode == 0:
            ps = sorted(sub_dir.glob("p_*.png"))
            if len(ps) >= 2:
                im_a = Image.open(ps[0]).convert("RGB")
                im_b = Image.open(ps[1]).convert("RGB")
                pairs_320.append((im_a, im_b))
            elif len(ps) == 1:
                im_a = Image.open(ps[0]).convert("RGB")
                pairs_320.append((im_a, im_a))

    shutil.rmtree(probe_dir, ignore_errors=True)
    if not pairs_320:
        return None

    pairs_by_res = {
        "320x240": pairs_320,
        "240x180": [
            (
                a.resize((240, 180), Image.Resampling.LANCZOS),
                b.resize((240, 180), Image.Resampling.LANCZOS),
            )
            for a, b in pairs_320
        ],
        "160x120": [
            (
                a.resize((160, 120), Image.Resampling.LANCZOS),
                b.resize((160, 120), Image.Resampling.LANCZOS),
            )
            for a, b in pairs_320
        ],
    }

    cache = {}

    def measure_res(
        res_mode: str, use_pframes: bool, q_val: int, thr: float, kf_interval: int
    ):
        key = (res_mode, use_pframes, q_val, round(thr, 1), kf_interval)
        if key in cache:
            return cache[key]

        pairs = pairs_by_res[res_mode]
        w, h = map(int, res_mode.split("x"))
        cols, rows = w // 16, (h + 15) // 16
        pad_h = rows * 16
        eff_pf = bool(use_pframes and h != 180)
        clean_thr = max(1.8, min(3.4, float(thr))) if eff_pf else 0.0

        ent_std = []
        ent_opt = []
        chg_ratios = []

        for a, b in pairs:
            jb_std = encode_jpeg(a, q_val, optimize=False)
            jb_opt = encode_jpeg(a, q_val, optimize=True)
            ent_std.append(len(extract_shared_tables_and_entropy(jb_std)[1]))
            ent_opt.append(len(extract_shared_tables_and_entropy(jb_opt)[1]))

            arr_a = pad_to_mcu(np.asarray(a, dtype=np.uint8), pad_h)
            arr_b = pad_to_mcu(np.asarray(b, dtype=np.uint8), pad_h)
            diff = np.abs(arr_a.astype(np.int16) - arr_b.astype(np.int16))
            luma_min = np.minimum(arr_a, arr_b).mean(axis=2)
            dark_boost = np.where(
                luma_min < 64, 1.55, np.where(luma_min < 104, 1.22, 1.0)
            )
            wdiff = diff.mean(axis=2) * dark_boost
            tm = wdiff.reshape(rows, 16, cols, 16).mean(axis=(1, 3))
            q4 = (
                wdiff.reshape(rows, 4, 4, cols, 4, 4).mean(axis=(2, 5)).max(axis=(1, 3))
            )
            px = diff.max(axis=2).reshape(rows, 16, cols, 16).max(axis=(1, 3))

            if float(tm.max()) < 1.15 and float(q4.max()) < 3.0 and int(px.max()) < 10:
                chg_ratios.append(0.0)
            elif not eff_pf:
                chg_ratios.append(1.0)
            else:
                cm = (
                    (tm >= clean_thr)
                    | (q4 >= clean_thr * 2.3)
                    | (px >= max(16.0, clean_thr * 7.5))
                )
                rf = float(cm.mean())
                sf = float((tm >= 1.30).mean())
                chg_ratios.append(1.0 if (rf > 0.46 or sf > 0.56) else rf)

        avg_std = sum(ent_std) / len(ent_std)
        avg_opt = sum(ent_opt) / len(ent_opt)
        # Video-wide shared DHT captures ~75% of per-frame optimize=True gain
        huff_ratio = max(
            0.75, min(0.99, 1.0 - 0.75 * (1.0 - avg_opt / max(1.0, avg_std)))
        )
        avg_ent = avg_std * huff_ratio

        avg_chg = sum(chg_ratios) / len(chg_ratios)
        if not eff_pf:
            avg_chg = max(0.85, avg_chg)
        kf_frac = 1.0 / max(1, kf_interval)
        eff_ratio = max(
            0.10,
            min(
                1.0, (kf_frac + (1.0 - kf_frac) * avg_chg) * (1.06 if eff_pf else 1.01)
            ),
        )
        overhead = (40 if w == 320 else 20) if eff_pf else 12
        est = avg_ent * eff_ratio + overhead
        cache[key] = est
        return est

    return {"estimate_bpf": measure_res}


def resolve_compression_profile(
    comp_mode: str,
    req_dur: float,
    fps_raw: str,
    probe=None,
    max_payload_bytes: int = 2480000,
):
    """
    Resolve (res_mode, use_pframes, diff_thresh, kf_interval, denoise_vf, fps).
    Uses a clean 3-tier resolution ladder (320x240 -> 240x180 x4/3 -> 160x120 x2)
    with ZERO aggressive tile-skipping so there are never lagging checkerboard squares!
    """
    comp_mode = (comp_mode or "auto").strip().lower()
    fps_auto = fps_raw == "auto"
    fixed_fps = None if fps_auto else max(5, min(24, int(float(fps_raw))))

    if comp_mode == "mjpeg":
        fps = (
            (
                15
                if req_dur <= 22
                else 14
                if req_dur <= 34
                else 12
                if req_dur <= 52
                else 10
            )
            if fps_auto
            else fixed_fps
        )
        return "320x240", False, 0.0, 24, "hqdn3d=1.8:1.4:2.5:1.8", fps

    if comp_mode == "hd":
        if probe and fps_auto:
            for cand_fps, min_q, thr in [
                (16, 52, 2.4),
                (15, 48, 2.6),
                (14, 44, 2.8),
                (12, 38, 3.0),
                (10, 34, 3.2),
                (8, 28, 3.4),
            ]:
                kf = max(24, cand_fps * 2)
                bpf = probe["estimate_bpf"]("320x240", True, min_q, thr, kf)
                if bpf * (req_dur * cand_fps) <= max_payload_bytes * 0.90:
                    return "320x240", True, thr, kf, "hqdn3d=2:1.5:3:2", cand_fps
        fps = (
            (
                15
                if req_dur <= 26
                else 14
                if req_dur <= 42
                else 12
                if req_dur <= 62
                else 10
            )
            if fps_auto
            else fixed_fps
        )
        return "320x240", True, 2.6, max(24, fps * 2), "hqdn3d=2:1.5:3:2", fps

    if comp_mode == "cinema":
        if probe and fps_auto:
            for cand_fps, min_q in [
                (18, 56),
                (16, 50),
                (14, 44),
                (12, 38),
                (10, 34),
                (8, 28),
            ]:
                kf = max(24, cand_fps * 2)
                bpf = probe["estimate_bpf"]("240x180", False, min_q, 0.0, kf)
                if bpf * (req_dur * cand_fps) <= max_payload_bytes * 0.92:
                    return "240x180", False, 0.0, kf, "hqdn3d=2:1.5:3:2", cand_fps
        fps = (
            (
                16
                if req_dur <= 42
                else 14
                if req_dur <= 68
                else 12
                if req_dur <= 105
                else 10
            )
            if fps_auto
            else fixed_fps
        )
        return "240x180", False, 0.0, max(24, fps * 2), "hqdn3d=2:1.5:3:2", fps

    if comp_mode == "balanced":
        if probe and fps_auto:
            for cand_fps, min_q, thr in [
                (24, 58, 2.4),
                (20, 52, 2.6),
                (16, 46, 2.6),
                (14, 40, 2.8),
                (12, 34, 3.0),
                (10, 28, 3.2),
                (8, 24, 3.4),
            ]:
                kf = max(28, cand_fps * 2)
                bpf = probe["estimate_bpf"]("160x120", True, min_q, thr, kf)
                if bpf * (req_dur * cand_fps) <= max_payload_bytes * 0.90:
                    return "160x120", True, thr, kf, "hqdn3d=2.2:1.6:3.2:2.2", cand_fps
        fps = (
            (
                18
                if req_dur <= 60
                else 15
                if req_dur <= 110
                else 12
                if req_dur <= 170
                else 10
            )
            if fps_auto
            else fixed_fps
        )
        return "160x120", True, 2.6, max(28, fps * 2), "hqdn3d=2.2:1.6:3.2:2.2", fps

    if comp_mode == "max":
        if probe and fps_auto:
            for cand_fps, min_q, thr in [
                (16, 36, 2.8),
                (14, 32, 3.0),
                (12, 28, 3.2),
                (10, 25, 3.2),
                (8, 22, 3.4),
            ]:
                kf = max(32, cand_fps * 3)
                bpf = probe["estimate_bpf"]("160x120", True, min_q, thr, kf)
                if bpf * (req_dur * cand_fps) <= max_payload_bytes * 0.90:
                    return "160x120", True, thr, kf, "hqdn3d=3:2.2:4:3", cand_fps
        fps = (
            (
                14
                if req_dur <= 140
                else 12
                if req_dur <= 220
                else 10
                if req_dur <= 340
                else 8
            )
            if fps_auto
            else fixed_fps
        )
        return "160x120", True, 3.2, max(36, fps * 3), "hqdn3d=3:2.2:4:3", fps

    # Auto mode: intelligent 3-tier ladder (320x240 -> 240x180 x4/3 -> 160x120 x2)
    if probe:
        if fps_auto:
            ladder = [
                ("320x240", True, 16, 56, 2.4, "hqdn3d=1.8:1.4:2.5:1.8"),
                ("320x240", True, 14, 48, 2.6, "hqdn3d=2:1.5:3:2"),
                ("240x180", False, 16, 56, 0.0, "hqdn3d=1.8:1.4:2.5:1.8"),
                ("240x180", False, 14, 48, 0.0, "hqdn3d=2:1.5:3:2"),
                ("240x180", False, 12, 42, 0.0, "hqdn3d=2.2:1.6:3.2:2.2"),
                ("160x120", True, 24, 62, 2.4, "hqdn3d=1.8:1.4:2.5:1.8"),
                ("160x120", True, 20, 56, 2.6, "hqdn3d=2:1.5:3:2"),
                ("160x120", True, 16, 48, 2.6, "hqdn3d=2.2:1.6:3.2:2.2"),
                ("160x120", True, 14, 42, 2.8, "hqdn3d=2.5:1.8:3.5:2.5"),
                ("160x120", True, 12, 36, 2.8, "hqdn3d=2.5:2:3.5:2.5"),
                ("160x120", True, 10, 30, 3.0, "hqdn3d=3:2:4:3"),
                ("160x120", True, 8, 25, 3.2, "hqdn3d=3:2.2:4:3"),
            ]
            for rmode, use_pf, cfps, min_q, thr, dn in ladder:
                kf = max(26, cfps * 2)
                bpf = probe["estimate_bpf"](rmode, use_pf, min_q, thr, kf)
                if bpf * (req_dur * cfps) <= max_payload_bytes * 0.88:
                    return rmode, use_pf, thr, kf, dn, cfps
            return "160x120", True, 3.2, 32, "hqdn3d=3:2.2:4:3", 8
        else:
            kf = max(24, fixed_fps * 2)
            if fixed_fps <= 16:
                bpf = probe["estimate_bpf"]("320x240", True, 46, 2.6, kf)
                if bpf * (req_dur * fixed_fps) <= max_payload_bytes * 0.90:
                    return "320x240", True, 2.6, kf, "hqdn3d=2:1.5:3:2", fixed_fps
            if fixed_fps <= 18:
                bpf = probe["estimate_bpf"]("240x180", False, 42, 0.0, kf)
                if bpf * (req_dur * fixed_fps) <= max_payload_bytes * 0.92:
                    return "240x180", False, 0.0, kf, "hqdn3d=2:1.5:3:2", fixed_fps
            return "160x120", True, 2.8, kf, "hqdn3d=2.5:2:3.5:2.5", fixed_fps

    # Fallback if probe failed
    if fps_auto:
        if req_dur <= 35:
            return "320x240", True, 2.6, 30, "hqdn3d=2:1.5:3:2", 15
        if req_dur <= 85:
            return "240x180", False, 0.0, 28, "hqdn3d=2:1.5:3:2", 14
        if req_dur <= 170:
            return "160x120", True, 2.6, 32, "hqdn3d=2.5:1.8:3.5:2.5", 15
        return "160x120", True, 3.0, 36, "hqdn3d=3:2:4:3", 10
    if req_dur * fixed_fps <= 650 and fixed_fps <= 16:
        return (
            "320x240",
            True,
            2.6,
            max(24, fixed_fps * 2),
            "hqdn3d=2:1.5:3:2",
            fixed_fps,
        )
    if req_dur * fixed_fps <= 1200 and fixed_fps <= 18:
        return (
            "240x180",
            False,
            0.0,
            max(24, fixed_fps * 2),
            "hqdn3d=2:1.5:3:2",
            fixed_fps,
        )
    return (
        "160x120",
        True,
        2.8,
        max(28, fixed_fps * 2),
        "hqdn3d=2.5:2:3.5:2.5",
        fixed_fps,
    )


def extract_video_frames(
    video_path: Path,
    frames_dir: Path,
    start_sec: float,
    req_dur: float,
    enc_w: int,
    enc_h: int,
    fps: int,
    fit_mode: str,
    denoise_vf: str,
    grayscale: bool,
):
    if frames_dir.exists():
        shutil.rmtree(frames_dir, ignore_errors=True)
    frames_dir.mkdir(parents=True, exist_ok=True)

    vf_parts = [f"fps={fps}"]
    if fit_mode == "contain":
        vf_parts.append(
            f"scale={enc_w}:{enc_h}:force_original_aspect_ratio=decrease:flags=lanczos,"
            f"pad={enc_w}:{enc_h}:(ow-iw)/2:(oh-ih)/2:black"
        )
    else:
        vf_parts.append(
            f"scale={enc_w}:{enc_h}:force_original_aspect_ratio=increase:flags=lanczos,"
            f"crop={enc_w}:{enc_h}"
        )
    if denoise_vf:
        vf_parts.append(denoise_vf)
    if grayscale:
        vf_parts.append("format=gray,format=rgb24")
    vf = ",".join(vf_parts)

    fast_ss = max(0.0, start_sec - 4.0)
    fine_ss = start_sec - fast_ss
    ff_cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        f"{fast_ss:.3f}",
        "-i",
        str(video_path),
        "-ss",
        f"{fine_ss:.3f}",
        "-t",
        f"{req_dur:.3f}",
        "-vf",
        vf,
        str(frames_dir / "f_%05d.png"),
    ]
    ff_res = subprocess.run(ff_cmd, capture_output=True, text=True, timeout=240)
    if ff_res.returncode != 0:
        raise RuntimeError(ffmpeg_error_to_user(ff_res.stderr))
    frame_paths = sorted(frames_dir.glob("f_*.png"))
    if not frame_paths:
        raise RuntimeError("Aucune image n'a pu être extraite de la vidéo.")
    return frame_paths


def build_video_nwa(fields, files):
    vid_list = files.get("video")
    if not vid_list or not vid_list[0]["data"]:
        raise ValueError("Aucune vidéo reçue.")

    build_id = uuid.uuid4().hex[:12]
    work_dir = BUILDS_ROOT / f"vid_{build_id}"
    work_dir.mkdir(parents=True, exist_ok=True)

    orig_ext = Path(vid_list[0]["filename"] or "input.mp4").suffix or ".mp4"
    video_path = work_dir / f"input{orig_ext}"
    video_path.write_bytes(vid_list[0]["data"])

    app_name = sanitize_ascii(
        get_field(fields, "appName", "Ma Video"), max_len=28, fallback="Ma Video"
    )
    fit_mode = get_field(fields, "fitMode", "cover")
    comp_mode = get_field(fields, "compressionMode", "auto").strip().lower()
    grayscale = get_field(fields, "grayscale", "0") == "1"
    loop_flag = get_field(fields, "loop", "1") == "1"
    icon_rounded = get_field(fields, "iconRounded", "1") == "1"
    max_kb = min(
        FLASH_LIMIT_KB,
        max(256, int(float(get_field(fields, "maxKb", str(DEFAULT_SAFE_KB))))),
    )

    total_dur = probe_video_duration(video_path)
    start_sec = max(0.0, float(get_field(fields, "start", "0") or 0.0))
    req_dur = float(get_field(fields, "duration", "0") or 0.0)
    if req_dur <= 0:
        req_dur = max(0.5, total_dur - start_sec) if total_dur > 0 else 25.0
    req_dur = min(req_dur, 600.0)

    fps_raw = get_field(fields, "fps", "auto").strip().lower()
    max_payload_bytes = (max_kb * 1024) - 24576

    probe = None
    if comp_mode in ("auto", "hd", "cinema", "balanced", "max") or fps_raw == "auto":
        probe = probe_video_compressibility(
            video_path, work_dir, start_sec, req_dur, fit_mode, grayscale
        )

    res_mode, use_pframes, diff_thresh, kf_interval, denoise_vf, fps = (
        resolve_compression_profile(
            comp_mode,
            req_dur,
            fps_raw,
            probe=probe,
            max_payload_bytes=max_payload_bytes,
        )
    )

    quality_raw = get_field(fields, "quality", "auto").strip().lower()
    auto_quality = quality_raw == "auto"
    fixed_quality = 56 if auto_quality else max(20, min(94, int(float(quality_raw))))

    subtitles = []
    sub_raw = get_field(fields, "subtitles", "").strip()
    if sub_raw:
        try:
            subtitles = json.loads(sub_raw)
        except Exception:
            subtitles = []

    def make_captions(n_frames: int, cur_fps: int):
        caps = []
        for idx in range(n_frames):
            t = idx / cur_fps
            found = ""
            for sub in subtitles:
                try:
                    s0 = float(sub.get("start", 0))
                    s1 = float(sub.get("end", 0))
                    txt = str(sub.get("text", ""))
                    if s0 <= t < s1 and txt.strip():
                        found = txt
                        break
                except Exception:
                    continue
            caps.append(found)
        return caps

    frames_dir = work_dir / "frames"

    def encode_for_tier(
        cur_res_mode: str,
        cur_use_pf: bool,
        cur_thr: float,
        cur_kf: int,
        cur_dn: str,
        cur_fps: int,
    ):
        ew, eh = map(int, cur_res_mode.split("x"))
        fpaths = extract_video_frames(
            video_path,
            frames_dir,
            start_sec,
            req_dur,
            ew,
            eh,
            cur_fps,
            fit_mode,
            cur_dn,
            grayscale,
        )
        caps = make_captions(len(fpaths), cur_fps)
        eff_pf = bool(cur_use_pf and eh != 180)
        clean_thr = max(1.8, min(3.4, cur_thr)) if eff_pf else 0.0

        # Fast calibration of initial JPEG quality using sampled frames + measured Huffman ratio
        chosen_q = fixed_quality
        if auto_quality:
            chg_ratio = 1.0
            if len(fpaths) > 4:
                cols, rows = ew // 16, (eh + 15) // 16
                pad_h = rows * 16
                sample_pairs = min(44, len(fpaths) - 1)
                step = max(1, (len(fpaths) - 1) // sample_pairs)
                ratios = []
                for i in range(0, len(fpaths) - 1, step)[:sample_pairs]:
                    a = pad_to_mcu(
                        np.asarray(
                            Image.open(fpaths[i]).convert("RGB"), dtype=np.uint8
                        ),
                        pad_h,
                    )
                    b = pad_to_mcu(
                        np.asarray(
                            Image.open(fpaths[i + 1]).convert("RGB"), dtype=np.uint8
                        ),
                        pad_h,
                    )
                    d = np.abs(a.astype(np.int16) - b.astype(np.int16))
                    lmin = np.minimum(a, b).mean(axis=2)
                    db = np.where(lmin < 64, 1.55, np.where(lmin < 104, 1.22, 1.0))
                    wd = d.mean(axis=2) * db
                    tm = wd.reshape(rows, 16, cols, 16).mean(axis=(1, 3))
                    q4 = (
                        wd.reshape(rows, 4, 4, cols, 4, 4)
                        .mean(axis=(2, 5))
                        .max(axis=(1, 3))
                    )
                    px = d.max(axis=2).reshape(rows, 16, cols, 16).max(axis=(1, 3))
                    if (
                        float(tm.max()) < 1.15
                        and float(q4.max()) < 3.0
                        and int(px.max()) < 10
                    ):
                        ratios.append(0.0)
                    elif not eff_pf:
                        ratios.append(1.0)
                    else:
                        cm = (
                            (tm >= clean_thr)
                            | (q4 >= clean_thr * 2.3)
                            | (px >= max(16.0, clean_thr * 7.5))
                        )
                        rf = float(cm.mean())
                        sf = float((tm >= 1.30).mean())
                        ratios.append(1.0 if (rf > 0.46 or sf > 0.56) else rf)
                kf_frac = 1.0 / max(1, cur_kf)
                chg_ratio = kf_frac + (1.0 - kf_frac) * (sum(ratios) / len(ratios))
                chg_ratio = max(0.10, min(1.0, chg_ratio * (1.06 if eff_pf else 1.01)))

            sample_count = min(16, len(fpaths))
            step = max(1, len(fpaths) // sample_count)
            sample_imgs = [
                Image.open(fpaths[i]).convert("RGB")
                for i in range(0, len(fpaths), step)[:sample_count]
            ]

            # Measure actual Huffman saving ratio at Q55
            s_std = sum(
                len(extract_shared_tables_and_entropy(encode_jpeg(im, 55, False))[1])
                for im in sample_imgs
            )
            s_opt = sum(
                len(extract_shared_tables_and_entropy(encode_jpeg(im, 55, True))[1])
                for im in sample_imgs
            )
            huff_ratio = max(
                0.76, min(0.99, 1.0 - 0.75 * (1.0 - s_opt / max(1, s_std)))
            )

            lo, hi = 24, 94
            chosen_q = lo
            while lo <= hi:
                mid = (lo + hi) // 2
                avg_ent = sum(
                    len(
                        extract_shared_tables_and_entropy(encode_jpeg(im, mid, False))[
                            1
                        ]
                    )
                    for im in sample_imgs
                ) / len(sample_imgs)
                per_frame_est = avg_ent * huff_ratio * chg_ratio + (
                    40 if eff_pf else 12
                )
                est_total = 1200 + int(per_frame_est * len(fpaths) * 1.02)
                if est_total <= max_payload_bytes:
                    chosen_q = mid
                    lo = mid + 1
                else:
                    hi = mid - 1

        # Encode full stream + shared optimal Huffman + exact refinement
        st, ents, stats = encode_video_stream(
            fpaths,
            caps,
            ew,
            eh,
            chosen_q,
            eff_pf,
            clean_thr,
            cur_kf,
            max_payload_bytes,
            run_huff_opt=True,
            trim_to_fit=True,
        )

        if auto_quality:
            for _ in range(2):
                fill_ratio = stats["payloadBytes"] / max(1, max_payload_bytes)
                if stats["truncated"] and chosen_q > 24:
                    fit_frac = len(ents) / max(1, len(fpaths))
                    next_q = max(
                        24,
                        min(chosen_q - 4, int(chosen_q * max(0.55, fit_frac * 0.90))),
                    )
                    if next_q == chosen_q:
                        break
                    chosen_q = next_q
                    st, ents, stats = encode_video_stream(
                        fpaths,
                        caps,
                        ew,
                        eh,
                        chosen_q,
                        eff_pf,
                        clean_thr,
                        cur_kf,
                        max_payload_bytes,
                        run_huff_opt=True,
                        trim_to_fit=True,
                    )
                elif not stats["truncated"] and fill_ratio < 0.88 and chosen_q < 94:
                    boost = 14 if fill_ratio < 0.65 else (8 if fill_ratio < 0.78 else 4)
                    next_q = min(94, chosen_q + boost)
                    next_thr = max(1.8, clean_thr - 0.3) if eff_pf else clean_thr
                    st_try, ent_try, stats_try = encode_video_stream(
                        fpaths,
                        caps,
                        ew,
                        eh,
                        next_q,
                        eff_pf,
                        next_thr,
                        cur_kf,
                        max_payload_bytes,
                        run_huff_opt=True,
                        trim_to_fit=True,
                    )
                    if not stats_try["truncated"]:
                        st, ents, stats = st_try, ent_try, stats_try
                        chosen_q, clean_thr = next_q, next_thr
                    else:
                        break
                else:
                    break

        return ew, eh, fpaths, st, ents, stats, chosen_q, eff_pf

    (
        enc_w,
        enc_h,
        frame_paths,
        shared_tables,
        entries,
        enc_stats,
        chosen_q,
        effective_pframes,
    ) = encode_for_tier(
        res_mode, use_pframes, diff_thresh, kf_interval, denoise_vf, fps
    )

    # Safety step-down in Auto mode if real encoding truncated or dropped below crisp quality (Q<36)
    if comp_mode == "auto" and (
        enc_stats["truncated"]
        or (auto_quality and chosen_q < 36 and res_mode != "160x120")
    ):
        fallback_tiers = []
        if res_mode == "320x240":
            fallback_tiers.append(
                (
                    "240x180",
                    False,
                    0.0,
                    max(24, fps * 2),
                    "hqdn3d=2:1.5:3:2",
                    min(fps, 14),
                )
            )
            fallback_tiers.append(
                (
                    "160x120",
                    True,
                    2.6,
                    max(28, fps * 2),
                    "hqdn3d=2.2:1.6:3.2:2.2",
                    min(fps, 16),
                )
            )
        elif res_mode == "240x180":
            fallback_tiers.append(
                (
                    "160x120",
                    True,
                    2.6,
                    max(28, fps * 2),
                    "hqdn3d=2.2:1.6:3.2:2.2",
                    max(fps, 14),
                )
            )
            fallback_tiers.append(
                ("160x120", True, 2.8, 28, "hqdn3d=2.5:2:3.5:2.5", 12)
            )
        elif res_mode == "160x120" and fps_raw == "auto":
            for lower_fps in (16, 14, 12, 10, 8):
                if lower_fps < fps:
                    fallback_tiers.append(
                        (
                            "160x120",
                            True,
                            2.8,
                            max(28, lower_fps * 2),
                            "hqdn3d=2.5:2:3.5:2.5",
                            lower_fps,
                        )
                    )
        for fb_res, fb_pf, fb_thr, fb_kf, fb_dn, fb_fps in fallback_tiers:
            if fps_raw != "auto":
                fb_fps = fps
            ew2, eh2, fp2, st2, ent2, stats2, q2, epf2 = encode_for_tier(
                fb_res, fb_pf, fb_thr, fb_kf, fb_dn, fb_fps
            )
            (
                res_mode,
                enc_w,
                enc_h,
                frame_paths,
                shared_tables,
                entries,
                enc_stats,
                chosen_q,
                effective_pframes,
                fps,
            ) = (fb_res, ew2, eh2, fp2, st2, ent2, stats2, q2, epf2, fb_fps)
            if not enc_stats["truncated"] and (
                not auto_quality or chosen_q >= 36 or fb_res == "160x120"
            ):
                break

    # Prepare icon
    icon_png_path = work_dir / "icon.png"
    icon_files = files.get("icon")
    icon_frame_time = get_field(fields, "iconFrameTime", "").strip()
    if icon_files and icon_files[0]["data"]:
        with Image.open(io.BytesIO(icon_files[0]["data"])) as ic:
            make_numworks_icon(ic, rounded=icon_rounded).save(icon_png_path)
    elif icon_frame_time:
        ic_tmp = work_dir / "icon_frame.png"
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-ss",
                f"{max(0.0, float(icon_frame_time)):.3f}",
                "-i",
                str(video_path),
                "-frames:v",
                "1",
                str(ic_tmp),
            ],
            capture_output=True,
            timeout=30,
        )
        if ic_tmp.exists():
            with Image.open(ic_tmp) as ic:
                make_numworks_icon(ic, rounded=icon_rounded).save(icon_png_path)
        else:
            with Image.open(frame_paths[0]) as ic:
                make_numworks_icon(ic, rounded=icon_rounded).save(icon_png_path)
    else:
        make_default_icon("video").save(icon_png_path)

    res_flag = (
        MEDIA_FLAG_SCALE_2X
        if enc_w == 160
        else (MEDIA_FLAG_SCALE_4_3 if enc_w == 240 else 0)
    )
    flags = (MEDIA_FLAG_LOOP if loop_flag else 0) | res_flag
    frame_ms = max(33, round(1000 / fps))
    blob = pack_nwm2_blob(MEDIA_MODE_VIDEO, frame_ms, flags, shared_tables, entries)
    media_bin_path = work_dir / "media_frames.bin"
    media_bin_path.write_bytes(blob)

    filename = slugify_filename(app_name)
    out_nwa = work_dir / filename
    compile_info = compile_nwa(
        work_dir, app_name, media_bin_path, icon_png_path, out_nwa
    )

    shutil.rmtree(frames_dir, ignore_errors=True)
    video_path.unlink(missing_ok=True)
    media_bin_path.unlink(missing_ok=True)

    with BUILD_LOCK:
        BUILD_REGISTRY[build_id] = {
            "path": out_nwa,
            "filename": filename,
            "work_dir": work_dir,
            "created": time.time(),
        }

    res_suffix = (
        " (×2 lissé)" if enc_w == 160 else (" (×4/3 lissé)" if enc_w == 240 else "")
    )
    codec_label = (
        "NWM2 Delta propre + DHT"
        if effective_pframes
        else "NWM2 Images complètes + DHT"
    )

    return {
        "ok": True,
        "buildId": build_id,
        "filename": filename,
        "downloadUrl": f"/api/download/{build_id}",
        "installUrl": f"/api/install/{build_id}",
        "stats": {
            "mode": "video",
            "appName": compile_info["appName"],
            "frames": len(entries),
            "fps": fps,
            "durationSec": round(len(entries) / fps, 2),
            "quality": chosen_q,
            "resolution": f"{enc_w}x{enc_h}{res_suffix}",
            "codec": codec_label,
            "keyframes": enc_stats["keyframes"],
            "pframes": enc_stats["pframes"],
            "avgChangedPct": enc_stats["avgChangedPct"],
            "avgBytesPerFrame": round(len(blob) / max(1, len(entries))),
            "huffSavedKb": round(enc_stats.get("huffSavedBytes", 0) / 1024, 1),
            "truncated": enc_stats["truncated"],
            "nwaBytes": compile_info["nwaBytes"],
            "binBytes": compile_info["binBytes"],
            "flashSectorsKb": compile_info["flashSectorsKb"],
            "flashLimitKb": compile_info["flashLimitKb"],
        },
    }


def build_gallery_nwa(fields, files):
    photo_list = files.get("photos") or []
    if not photo_list:
        raise ValueError("Aucune photo reçue.")

    build_id = uuid.uuid4().hex[:12]
    work_dir = BUILDS_ROOT / f"gal_{build_id}"
    work_dir.mkdir(parents=True, exist_ok=True)

    app_name = sanitize_ascii(
        get_field(fields, "appName", "Galerie"), max_len=28, fallback="Galerie"
    )
    fit_mode = get_field(fields, "fitMode", "contain")
    show_hud = get_field(fields, "showHud", "1") == "1"
    icon_rounded = get_field(fields, "iconRounded", "1") == "1"
    slideshow_sec = max(
        1.0, min(30.0, float(get_field(fields, "slideshowSec", "3") or 3.0))
    )
    max_kb = min(
        FLASH_LIMIT_KB,
        max(256, int(float(get_field(fields, "maxKb", str(DEFAULT_SAFE_KB))))),
    )

    quality_raw = get_field(fields, "quality", "auto").strip().lower()
    auto_quality = quality_raw == "auto"
    fixed_quality = 82 if auto_quality else max(25, min(94, int(float(quality_raw))))

    captions = []
    cap_raw = get_field(fields, "captions", "").strip()
    if cap_raw:
        try:
            captions = json.loads(cap_raw)
        except Exception:
            captions = []

    fitted_images = []
    for item in photo_list:
        if not item["data"]:
            continue
        with Image.open(io.BytesIO(item["data"])) as im:
            fitted_images.append(fit_frame_320x240(im, fit_mode=fit_mode))

    if not fitted_images:
        raise ValueError("Aucune image valide n'a pu être lue.")

    max_payload_bytes = (max_kb * 1024) - 26624

    def encode_photos(q: int):
        encoded = [encode_jpeg(im, q, optimize=True) for im in fitted_images]
        total = 32 + len(encoded) * 12 + sum((len(b) + 3) & ~3 for b in encoded)
        return encoded, total

    chosen_q = fixed_quality
    if auto_quality:
        lo, hi = 28, 92
        chosen_q = lo
        while lo <= hi:
            mid = (lo + hi) // 2
            _, total = encode_photos(mid)
            if total <= max_payload_bytes:
                chosen_q = mid
                lo = mid + 1
            else:
                hi = mid - 1

    jpegs, _ = encode_photos(chosen_q)

    truncated = False
    entries = []
    running = 32 + 2048
    for idx, jb in enumerate(jpegs):
        need = 12 + ((len(jb) + 3) & ~3)
        if running + need > max_payload_bytes and entries:
            truncated = True
            break
        entries.append(
            {
                "data": jb,
                "flags": FRAME_FLAG_KEYFRAME,  # Self-contained full JPEG
                "caption": captions[idx] if idx < len(captions) else "",
            }
        )
        running += need

    icon_png_path = work_dir / "icon.png"
    icon_files = files.get("icon")
    icon_photo_idx = get_field(fields, "iconPhotoIndex", "").strip()
    if icon_files and icon_files[0]["data"]:
        with Image.open(io.BytesIO(icon_files[0]["data"])) as ic:
            make_numworks_icon(ic, rounded=icon_rounded).save(icon_png_path)
    elif icon_photo_idx.isdigit() and int(icon_photo_idx) < len(fitted_images):
        make_numworks_icon(
            fitted_images[int(icon_photo_idx)], rounded=icon_rounded
        ).save(icon_png_path)
    else:
        make_default_icon("gallery").save(icon_png_path)

    flags = MEDIA_FLAG_SHOW_HUD if show_hud else 0
    blob = pack_nwm2_blob(
        MEDIA_MODE_GALLERY, round(slideshow_sec * 1000), flags, b"", entries
    )
    media_bin_path = work_dir / "media_frames.bin"
    media_bin_path.write_bytes(blob)

    filename = slugify_filename(app_name)
    out_nwa = work_dir / filename
    compile_info = compile_nwa(
        work_dir, app_name, media_bin_path, icon_png_path, out_nwa
    )
    media_bin_path.unlink(missing_ok=True)

    with BUILD_LOCK:
        BUILD_REGISTRY[build_id] = {
            "path": out_nwa,
            "filename": filename,
            "work_dir": work_dir,
            "created": time.time(),
        }

    return {
        "ok": True,
        "buildId": build_id,
        "filename": filename,
        "downloadUrl": f"/api/download/{build_id}",
        "installUrl": f"/api/install/{build_id}",
        "stats": {
            "mode": "gallery",
            "appName": compile_info["appName"],
            "frames": len(entries),
            "totalUploaded": len(fitted_images),
            "quality": chosen_q,
            "truncated": truncated,
            "nwaBytes": compile_info["nwaBytes"],
            "binBytes": compile_info["binBytes"],
            "flashSectorsKb": compile_info["flashSectorsKb"],
            "flashLimitKb": compile_info["flashLimitKb"],
        },
    }


def cleanup_old_builds():
    now = time.time()
    with BUILD_LOCK:
        stale = [
            bid for bid, info in BUILD_REGISTRY.items() if now - info["created"] > 3600
        ]
        for bid in stale:
            info = BUILD_REGISTRY.pop(bid, None)
            if info:
                shutil.rmtree(info["work_dir"], ignore_errors=True)


class StudioHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        print(f"[NumWorks Studio] {self.address_string()} - {fmt % args}", flush=True)

    def send_json(self, data: dict, status: int = 200):
        payload = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        path = self.path.split("?", 1)[0]

        if path == "/api/health":
            self.send_json(
                {
                    "ok": True,
                    "mode": "local",
                    "codec": "NWM2",
                    "flashLimitKb": FLASH_LIMIT_KB,
                    "safeFlashKb": DEFAULT_SAFE_KB,
                    "tools": {
                        "ffmpeg": shutil.which("ffmpeg") is not None,
                        "gcc": shutil.which("arm-none-eabi-gcc") is not None,
                        "nwlink": NWLINK_BIN.exists(),
                    },
                }
            )
            return

        if path.startswith("/api/download/"):
            build_id = path.split("/api/download/", 1)[1].strip("/")
            with BUILD_LOCK:
                info = BUILD_REGISTRY.get(build_id)
            if not info or not info["path"].exists():
                self.send_json(
                    {"ok": False, "error": "Fichier introuvable ou expiré."}, status=404
                )
                return
            data = info["path"].read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header(
                "Content-Disposition", f'attachment; filename="{info["filename"]}"'
            )
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        if path == "/":
            rel = "index.html"
        else:
            rel = path.lstrip("/")
        file_path = (DOCS_DIR / rel).resolve()
        if (
            not str(file_path).startswith(str(DOCS_DIR.resolve()))
            or not file_path.is_file()
        ):
            self.send_error(HTTPStatus.NOT_FOUND, "Not found")
            return

        ctype, _ = mimetypes.guess_type(str(file_path))
        if file_path.suffix == ".nwa":
            ctype = "application/octet-stream"
        data = file_path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        cleanup_old_builds()
        path = self.path.split("?", 1)[0]

        if path.startswith("/api/install/"):
            build_id = path.split("/api/install/", 1)[1].strip("/")
            with BUILD_LOCK:
                info = BUILD_REGISTRY.get(build_id)
            if not info or not info["path"].exists():
                self.send_json({"ok": False, "error": "Build introuvable."}, status=404)
                return
            try:
                res = subprocess.run(
                    [str(NWLINK_BIN), "install-nwa", str(info["path"])],
                    capture_output=True,
                    text=True,
                    timeout=120,
                )
                if res.returncode != 0:
                    msg = (
                        res.stderr or res.stdout or "Échec de l'installation USB."
                    ).strip()
                    self.send_json({"ok": False, "error": msg}, status=500)
                    return
                self.send_json(
                    {"ok": True, "message": "Application installée sur la NumWorks !"}
                )
            except Exception as exc:
                self.send_json({"ok": False, "error": str(exc)}, status=500)
            return

        if path not in ("/api/build-video", "/api/build-gallery"):
            self.send_json({"ok": False, "error": "Endpoint inconnu."}, status=404)
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > MAX_UPLOAD_BYTES:
                raise ValueError("Taille d'envoi invalide (max 500 Mo).")
            body = self.rfile.read(length)
            ctype = self.headers.get("Content-Type", "")
            fields, files = parse_multipart(ctype, body)

            if path == "/api/build-video":
                result = build_video_nwa(fields, files)
            else:
                result = build_gallery_nwa(fields, files)
            self.send_json(result, status=200)
        except Exception as exc:
            self.send_json({"ok": False, "error": str(exc)}, status=400)


def main():
    port = int(os.environ.get("PORT", "8765"))
    host = os.environ.get("HOST", "127.0.0.1")
    server = ThreadingHTTPServer((host, port), StudioHandler)
    print(f"NumWorks Media Studio (NWM2) prêt sur http://{host}:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nArrêt du serveur.", flush=True)


if __name__ == "__main__":
    main()
