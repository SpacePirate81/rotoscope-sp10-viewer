#!/usr/bin/env python3
"""SP10 synthetic clips, normalize step, proxies, frames, and masks.

The normalize step (probe, rotate to upright, constant frame rate, scale the
short side to 720, write frame_map.json) is the piece a later worker can reuse.
This spike does not deploy, and it does not settle open product decisions.

OPEN, not decided here: D2, D7, D9, R22, V2-Q1, V2-Q10, V2-Q11; stored versus
upright pixel space (this script writes upright pixels after normalize; Grok²
decides); RunPod key route; number of R2 buckets; one Pages project versus one
per spike; whether kept modules stay. libx264 and libx265 are GPL. Whether
that is commercial-safe here is INFERENCE for Grok² and is not settled.
"""

from __future__ import annotations

import json
import platform
import shutil
import subprocess
import sys
import time
from fractions import Fraction
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent
SITE = ROOT / "site"
MEDIA = SITE / "media"
WORK = ROOT / "work"
SOURCES = MEDIA / "sources"
PROXY_A = MEDIA / "proxy_a"
PROXY_B = MEDIA / "proxy_b"
FRAMES = MEDIA / "frames"
MASKS = MEDIA / "masks"

N_FRAMES = 300
FPS_NUM = 30000
FPS_DEN = 1001
T0V_GAPS = (50, 100, 150, 200, 250)
SIZE_LIMIT = 25 * 1024 * 1024

SPEC = {
    "ref_short": 1080,
    "block": 80,
    "gap": 20,
    "pad": 40,
    "cols": 9,
    "rows": 2,
    "sample_frac": 0.12,
    "min_ref_delta": 40,
    "frame_origin": "top",
    "mask_origin": "bottom",
}

DIGIT_H = 180
DIGIT_W = 100
DIGIT_T = 28
DIGIT_GAP = 24
SEGMENTS = {
    "0": (1, 1, 1, 0, 1, 1, 1),
    "1": (0, 0, 1, 0, 0, 1, 0),
    "2": (1, 0, 1, 1, 1, 0, 1),
    "3": (1, 0, 1, 1, 0, 1, 1),
    "4": (0, 1, 1, 1, 0, 1, 0),
    "5": (1, 1, 0, 1, 0, 1, 1),
    "6": (1, 1, 0, 1, 1, 1, 1),
    "7": (1, 0, 1, 0, 0, 1, 0),
    "8": (1, 1, 1, 1, 1, 1, 1),
    "9": (1, 1, 1, 1, 0, 1, 1),
}

COMMANDS: list[list[str]] = []


def die(sentence: str, err: object = None) -> None:
    lines = [sentence]
    if err is not None and str(err).strip():
        lines.append(str(err).rstrip())
    text = "\n".join(lines)
    print(text, flush=True)
    print(text, file=sys.stderr, flush=True)
    raise SystemExit(1)


def js_round(value: float) -> int:
    return int(np.floor(float(value) + 0.5))


def run(args: list[str]) -> None:
    COMMANDS.append(args)
    proc = subprocess.run(args, capture_output=True)
    if proc.returncode != 0:
        raw = proc.stderr.decode("utf-8", "replace")
        die("The command failed: " + " ".join(args), raw)


def ffprobe_json(path: Path, entries: list[str]) -> dict:
    args = ["ffprobe", "-v", "error", *entries, "-of", "json", str(path)]
    proc = subprocess.run(args, capture_output=True)
    if proc.returncode != 0:
        die(f"ffprobe failed on {path.name}.", proc.stderr.decode("utf-8", "replace"))
    return json.loads(proc.stdout.decode("utf-8"))


def reset_dir(path: Path) -> None:
    if path.exists():
        shutil.rmtree(path)
    path.mkdir(parents=True, exist_ok=True)


def geometry(width: int, height: int, kind: str) -> tuple[float, float, float, float, int]:
    scale = min(width, height) / SPEC["ref_short"]
    block = SPEC["block"] * scale
    gap = SPEC["gap"] * scale
    pad = SPEC["pad"] * scale
    row_w = 9 * block + 8 * gap
    x0 = (width - row_w) / 2.0
    code_h = 2 * block + gap
    y0 = pad if kind == "frame" else (height - pad - code_h)
    radius = max(2, js_round(block * SPEC["sample_frac"]))
    return block, gap, x0, y0, radius


def sample(image: np.ndarray, cx: float, cy: float, radius: int) -> float | None:
    height, width = image.shape[:2]
    x = js_round(cx)
    y = js_round(cy)
    if x - radius < 0 or y - radius < 0 or x + radius >= width or y + radius >= height:
        return None
    patch = image[y - radius : y + radius + 1, x - radius : x + radius + 1]
    return float(patch.astype(np.float64).mean())


def read_code(image: np.ndarray, kind: str) -> int | None:
    height, width = image.shape[:2]
    block, gap, x0, y0, radius = geometry(width, height, kind)

    def center(row: int, col: int) -> tuple[float, float]:
        return (
            x0 + col * (block + gap) + block / 2.0,
            y0 + row * (block + gap) + block / 2.0,
        )

    white = sample(image, *center(0, 0), radius)
    black = sample(image, *center(1, 8), radius)
    if white is None or black is None or white < black + SPEC["min_ref_delta"]:
        return None
    threshold = (white + black) / 2.0
    bits: list[int] = []
    places = [(0, col) for col in range(1, 9)] + [(1, col) for col in range(0, 8)]
    for row, col in places:
        value = sample(image, *center(row, col), radius)
        if value is None:
            return None
        bits.append(1 if value >= threshold else 0)
    number = 0
    for bit in bits:
        number = (number << 1) | bit
    return number


def draw_code(image: np.ndarray, number: int, kind: str) -> None:
    height, width = image.shape[:2]
    block, gap, x0, y0, _radius = geometry(width, height, kind)
    bits = [(number >> shift) & 1 for shift in range(15, -1, -1)]
    cells = [1, *bits[:8], *bits[8:], 0]
    size = js_round(block)
    for index, bit in enumerate(cells):
        row, col = divmod(index, 9)
        x = js_round(x0 + col * (block + gap))
        y = js_round(y0 + row * (block + gap))
        if x < 0 or y < 0 or x + size > width or y + size > height:
            die(
                "A code block does not fit in the frame.",
                f"{kind} {width}x{height} block at {x},{y} size {size}",
            )
        image[y : y + size, x : x + size] = 255 if bit else 0


def draw_digits(image: np.ndarray, number: int) -> None:
    text = str(number)
    total = len(text) * DIGIT_W + (len(text) - 1) * DIGIT_GAP
    height, width = image.shape[:2]
    origin_x = (width - total) // 2
    origin_y = (height - DIGIT_H) // 2

    def boxes(x: int, y: int) -> list[tuple[int, int, int, int]]:
        mid = y + DIGIT_H // 2
        return [
            (x + DIGIT_T, y, x + DIGIT_W - DIGIT_T, y + DIGIT_T),
            (x, y + DIGIT_T, x + DIGIT_T, mid),
            (x + DIGIT_W - DIGIT_T, y + DIGIT_T, x + DIGIT_W, mid),
            (x + DIGIT_T, mid - DIGIT_T // 2, x + DIGIT_W - DIGIT_T, mid - DIGIT_T // 2 + DIGIT_T),
            (x, mid, x + DIGIT_T, y + DIGIT_H - DIGIT_T),
            (x + DIGIT_W - DIGIT_T, mid, x + DIGIT_W, y + DIGIT_H - DIGIT_T),
            (x + DIGIT_T, y + DIGIT_H - DIGIT_T, x + DIGIT_W - DIGIT_T, y + DIGIT_H),
        ]

    for index, char in enumerate(text):
        x = origin_x + index * (DIGIT_W + DIGIT_GAP)
        for on, box in zip(SEGMENTS[char], boxes(x, origin_y)):
            if not on:
                continue
            x0, y0, x1, y1 = box
            image[y0:y1, x0:x1] = 255


def draw_bar(image: np.ndarray, number: int) -> None:
    height, width = image.shape[:2]
    bar_w, bar_h = 36, 48
    x = 80 + (number * 4) % (width - 160)
    y = height - 80
    image[y : y + bar_h, x : x + bar_w] = 180


def render_frame(width: int, height: int, number: int) -> np.ndarray:
    image = np.full((height, width, 3), 32, np.uint8)
    draw_code(image, number, "frame")
    draw_digits(image, number)
    draw_bar(image, number)
    return image


def render_mask(width: int, height: int, number: int) -> np.ndarray:
    image = np.zeros((height, width), np.uint8)
    _block, _gap, _x0, code_top, _radius = geometry(width, height, "mask")
    scale = min(width, height) / SPEC["ref_short"]
    rect_w = js_round(280 * scale)
    rect_h = js_round(160 * scale)
    x = (number * 4) % (width - rect_w)
    y = js_round(48 * scale)
    if y + rect_h > code_top:
        die("The mask rectangle overlaps the mask code.", f"frame {number}")
    image[y : y + rect_h, x : x + rect_w] = 255
    draw_code(image, number, "mask")
    return image


def pipe_frames(count: int, width: int, height: int, rate: str, tail: list[str], dest: Path, render) -> None:
    args = [
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{width}x{height}",
        "-r", rate, "-i", "pipe:0", "-frames:v", str(count),
        *tail, str(dest),
    ]
    COMMANDS.append(args + ["<raw frames on stdin>"])
    proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    assert proc.stdin is not None and proc.stderr is not None
    try:
        for index in range(count):
            frame = np.ascontiguousarray(render(index))
            proc.stdin.write(frame.tobytes())
        proc.stdin.close()
    except BrokenPipeError as err:
        raw = proc.stderr.read().decode("utf-8", "replace")
        die("ffmpeg closed the pipe before all frames were written.", raw or err)
    raw = proc.stderr.read().decode("utf-8", "replace")
    code = proc.wait()
    if code != 0:
        die("ffmpeg failed while encoding piped frames.", raw)


def t0v_duration_ms(index: int) -> int:
    if index in T0V_GAPS:
        return 50
    return 30 if index % 2 == 0 else 37


def source_timestamp(clip_id: str, source_frame: int) -> str:
    if clip_id == "T0V":
        millis = sum(t0v_duration_ms(i) for i in range(source_frame))
        return str(Fraction(millis, 1000))
    return str(Fraction(source_frame * FPS_DEN, FPS_NUM))


def self_check_pixels() -> None:
    samples = [
        (1920, 1080, 0),
        (1920, 1080, 1),
        (1920, 1080, 255),
        (1920, 1080, 299),
        (1080, 1920, 42),
        (1280, 720, 299),
        (720, 1280, 17),
    ]
    for width, height, number in samples:
        frame = render_frame(width, height, number)
        got = read_code(frame, "frame")
        if got != number:
            die("The frame code did not round-trip before encoding.", f"{width}x{height} frame {number} read {got}")
        if height > width:
            stored = np.rot90(frame, -1)
            if stored.shape[0] != width or stored.shape[1] != height:
                die("The portrait storage rotation changed the expected shape.", str(stored.shape))
    for width, height, number in ((1280, 720, 17), (720, 1280, 299), (1280, 720, 0)):
        mask = render_mask(width, height, number)
        got = read_code(mask, "mask")
        if got != number:
            die("The mask code did not round-trip.", f"{width}x{height} mask {number} read {got}")
    print("Pixel self-check PASS", flush=True)


def pict_types(path: Path) -> list[str]:
    data = ffprobe_json(path, ["-select_streams", "v:0", "-show_frames", "-show_entries", "frame=pict_type"])
    return [frame["pict_type"] for frame in data["frames"]]


def self_check_gop() -> None:
    work = WORK / "gop"
    reset_dir(work)
    source = "color=c=gray:s=160x96:r=30:d=2"
    proxy_a = work / "a.mp4"
    run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", source, "-frames:v", "60",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", "23",
        "-g", "1", "-keyint_min", "1", "-bf", "0", "-x264-params", "scenecut=0:bframes=0",
        "-an", str(proxy_a),
    ])
    types_a = pict_types(proxy_a)
    if types_a != ["I"] * 60:
        die("Proxy A self-check was not all intra.", " ".join(types_a[:12]))
    proxy_b = work / "b.mp4"
    run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", source, "-frames:v", "60",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", "23",
        "-g", "30", "-keyint_min", "30", "-x264-params", "scenecut=0:open-gop=0",
        "-an", str(proxy_b),
    ])
    types_b = pict_types(proxy_b)
    bad = [str(i) for i, kind in enumerate(types_b) if (i % 30 == 0) != (kind == "I")]
    if bad:
        die("Proxy B self-check did not keyframe every 30 frames.", "frames " + ", ".join(bad))
    print("GOP self-check PASS", flush=True)


def restore_last_sample_duration(path: Path, last_ms: int) -> int:
    """The MP4 muxer stores the last sample as 1 ms. Put the real duration back.

    Intermediate samples already have the right durations. This writes the last
    sample duration and the movie duration fields, then the caller checks every
    frame with ffprobe. If the atom layout is not the simple one this file
    produces, the script stops.
    """
    data = bytearray(path.read_bytes())

    def walk(start: int, end: int) -> list[tuple[bytes, int, int, int]]:
        found: list[tuple[bytes, int, int, int]] = []
        index = start
        while index + 8 <= end:
            size = int.from_bytes(data[index : index + 4], "big")
            kind = bytes(data[index + 4 : index + 8])
            header = 8
            if size == 1:
                size = int.from_bytes(data[index + 8 : index + 16], "big")
                header = 16
            if size < 8 or index + size > end:
                break
            found.append((kind, index, size, header))
            if kind in {b"moov", b"trak", b"mdia", b"minf", b"stbl", b"edts"}:
                found.extend(walk(index + header, index + size))
            index += size
        return found

    atoms = walk(0, len(data))

    def body(kind: bytes) -> tuple[int, int]:
        hits = [item for item in atoms if item[0] == kind]
        if len(hits) != 1:
            die(f"The MP4 layout has {len(hits)} {kind.decode()} atoms, so the last frame duration was not changed.", path.name)
        _kind, offset, size, header = hits[0]
        return offset + header, offset + size

    mvhd_start, _mvhd_end = body(b"mvhd")
    if data[mvhd_start] != 0:
        die("The mvhd atom is not version 0.", path.name)
    movie_timescale = int.from_bytes(data[mvhd_start + 12 : mvhd_start + 16], "big")
    mdhd_start, _mdhd_end = body(b"mdhd")
    if data[mdhd_start] != 0:
        die("The mdhd atom is not version 0.", path.name)
    media_timescale = int.from_bytes(data[mdhd_start + 12 : mdhd_start + 16], "big")
    if movie_timescale != 1000 or media_timescale != 1000:
        die(
            "The VFR file timebase is not 1000, so the last frame duration was not changed.",
            f"movie {movie_timescale} media {media_timescale}",
        )
    stts_start, _stts_end = body(b"stts")
    entry_count = int.from_bytes(data[stts_start + 4 : stts_start + 8], "big")
    last = stts_start + 8 + (entry_count - 1) * 8
    sample_count = int.from_bytes(data[last : last + 4], "big")
    sample_duration = int.from_bytes(data[last + 4 : last + 8], "big")
    if sample_count != 1 or sample_duration != 1:
        die(
            "The last sample duration was not the 1 ms muxer value, so it was not changed.",
            f"count {sample_count} duration {sample_duration}",
        )
    data[last + 4 : last + 8] = int(last_ms).to_bytes(4, "big")
    total = 0
    for entry in range(entry_count):
        offset = stts_start + 8 + entry * 8
        count = int.from_bytes(data[offset : offset + 4], "big")
        duration = int.from_bytes(data[offset + 4 : offset + 8], "big")
        total += count * duration
    for kind, duration_at in ((b"mvhd", 16), (b"mdhd", 16), (b"tkhd", 20)):
        start, _end = body(kind)
        if data[start] != 0:
            die(f"The {kind.decode()} atom is not version 0.", path.name)
        data[start + duration_at : start + duration_at + 4] = total.to_bytes(4, "big")
    elst_start, _elst_end = body(b"elst")
    elst_count = int.from_bytes(data[elst_start + 4 : elst_start + 8], "big")
    if elst_count != 1:
        die("The edit list does not have one entry, so the duration was not changed.", path.name)
    data[elst_start + 8 : elst_start + 12] = total.to_bytes(4, "big")
    path.write_bytes(data)
    return total


def frame_durations(path: Path) -> list[float]:
    data = ffprobe_json(path, ["-select_streams", "v:0", "-show_frames", "-show_entries", "frame=duration_time"])
    return [float(frame["duration_time"]) for frame in data["frames"]]


def self_check_vfr_patch() -> None:
    work = WORK / "vfr"
    reset_dir(work)
    durations = [30, 37, 50, 30]
    lines = ["ffconcat version 1.0"]
    for index, millis in enumerate(durations):
        frame = np.full((16, 16, 3), index, np.uint8)
        raw = work / "frame.raw"
        raw.write_bytes(frame.tobytes())
        part = work / f"s{index}.mp4"
        run([
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-framerate", f"1000/{millis}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "16x16",
            "-i", str(raw), "-frames:v", "1",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-crf", "8",
            "-bf", "0", "-x264-params", "force-cfr=0",
            "-enc_time_base", "1/1000", "-video_track_timescale", "1000", "-an", str(part),
        ])
        lines.append(f"file '{part}'")
        lines.append(f"duration {millis / 1000:.3f}")
    listing = work / "list.txt"
    listing.write_text("\n".join(lines) + "\n", encoding="utf-8")
    dest = work / "vfr.mp4"
    run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-f", "concat", "-safe", "0", "-i", str(listing),
        "-fps_mode", "passthrough",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-crf", "8",
        "-bf", "0", "-x264-params", "force-cfr=0",
        "-enc_time_base", "1/1000", "-video_track_timescale", "1000", "-an", str(dest),
    ])
    restore_last_sample_duration(dest, durations[-1])
    got = frame_durations(dest)
    expect = [item / 1000 for item in durations]
    if len(got) != len(expect) or any(abs(a - b) > 0.0005 for a, b in zip(got, expect)):
        die("The VFR duration self-check did not match the planned durations.", f"got {got} expect {expect}")
    print("VFR duration self-check PASS", flush=True)


def probe_stream(path: Path) -> dict:
    data = ffprobe_json(path, ["-count_frames", "-select_streams", "v:0", "-show_streams"])
    stream = data["streams"][0]
    rotation = 0
    for side in stream.get("side_data_list") or []:
        if "rotation" in side:
            rotation = side["rotation"]
    num, den = str(stream.get("r_frame_rate", "0/1")).split("/")
    frames = int(stream.get("nb_read_frames") or 0)
    return {
        "codec": stream.get("codec_name"),
        "width": int(stream["width"]),
        "height": int(stream["height"]),
        "rotation": rotation,
        "fps_num": int(num),
        "fps_den": int(den),
        "frames": frames,
    }


def x264_source_tail() -> list[str]:
    return ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", "16", "-an"]


def make_constant_source(clip_id: str, width: int, height: int, tail: list[str], dest: Path) -> None:
    pipe_frames(
        N_FRAMES, width, height, f"{FPS_NUM}/{FPS_DEN}", tail, dest,
        lambda index: render_frame(width, height, index),
    )
    print(f"{clip_id} source encoded", flush=True)


def make_t0p(dest: Path) -> None:
    def stored(index: int) -> np.ndarray:
        # 90 degrees clockwise, so a display rotation of 90 restores the upright picture.
        return np.ascontiguousarray(np.rot90(render_frame(1080, 1920, index), -1))

    base = WORK / "t0p_base.mp4"
    pipe_frames(N_FRAMES, 1920, 1080, f"{FPS_NUM}/{FPS_DEN}", x264_source_tail(), base, stored)
    # -display_rotation is an input option on ffmpeg 6.1. Stream copy writes the
    # display matrix. Pixels were rotated 90 degrees clockwise above, and a
    # display rotation of 90 makes players show the upright picture.
    run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-display_rotation", "90", "-i", str(base), "-c", "copy", str(dest),
    ])
    print("T0P source encoded and rotation flag set", flush=True)


def make_t0v(dest: Path) -> None:
    parts = WORK / "t0v-parts"
    reset_dir(parts)
    lines = ["ffconcat version 1.0"]
    for index in range(N_FRAMES):
        millis = t0v_duration_ms(index)
        frame = render_frame(1920, 1080, index)
        raw = parts / "frame.raw"
        raw.write_bytes(np.ascontiguousarray(frame).tobytes())
        part = parts / f"s{index:03d}.mp4"
        run([
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-framerate", f"1000/{millis}", "-f", "rawvideo", "-pix_fmt", "rgb24",
            "-s", "1920x1080", "-i", str(raw), "-frames:v", "1",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-crf", "12",
            "-bf", "0", "-x264-params", "force-cfr=0",
            "-enc_time_base", "1/1000", "-video_track_timescale", "1000", "-an", str(part),
        ])
        lines.append(f"file '{part}'")
        lines.append(f"duration {millis / 1000:.3f}")
        if index % 50 == 49:
            print(f"T0V one-frame files {index + 1}", flush=True)
    listing = parts / "list.txt"
    listing.write_text("\n".join(lines) + "\n", encoding="utf-8")
    run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-f", "concat", "-safe", "0", "-i", str(listing),
        "-fps_mode", "passthrough",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", "16",
        "-bf", "0", "-x264-params", "force-cfr=0",
        "-enc_time_base", "1/1000", "-video_track_timescale", "1000", "-an", str(dest),
    ])
    restore_last_sample_duration(dest, t0v_duration_ms(N_FRAMES - 1))
    got = frame_durations(dest)
    expect = [t0v_duration_ms(index) / 1000 for index in range(N_FRAMES)]
    if len(got) != N_FRAMES or any(abs(a - b) > 0.0005 for a, b in zip(got, expect)):
        die("T0V frame durations do not match the plan.", f"{len(got)} frames, last got {got[-3:]} expect {expect[-3:]}")
    shutil.rmtree(parts)
    print("T0V source encoded", flush=True)


def scale_filter(vfr_rate: str | None) -> str:
    # One argv, so the commas stay inside the scale expressions.
    scale = "scale='if(gte(iw,ih),-2,720)':'if(gte(iw,ih),720,-2)'"
    if vfr_rate:
        return f"fps={vfr_rate},{scale}"
    return scale


def write_normalized_pngs(source: Path, dest_dir: Path, vfr_rate: str | None) -> int:
    reset_dir(dest_dir)
    run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(source), "-vf", scale_filter(vfr_rate),
        "-start_number", "0", str(dest_dir / "%05d.png"),
    ])
    count = len(list(dest_dir.glob("*.png")))
    if count == 0:
        die(f"Normalize wrote no frames for {source.name}.", "")
    return count


def encode_proxy(pattern: str, count: int, fps_num: int, fps_den: int, mode: str, dest: Path) -> None:
    args = [
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-framerate", f"{fps_num}/{fps_den}", "-start_number", "0", "-i", pattern,
        "-frames:v", str(count),
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", "23",
        "-an", "-movflags", "+faststart",
    ]
    if mode == "A":
        args += ["-g", "1", "-keyint_min", "1", "-bf", "0", "-x264-params", "scenecut=0:bframes=0"]
    else:
        args += ["-g", "30", "-keyint_min", "30", "-x264-params", "scenecut=0:open-gop=0"]
    args.append(str(dest))
    run(args)


def write_jpegs(pattern: str, count: int, fps_num: int, fps_den: int, dest_dir: Path) -> None:
    reset_dir(dest_dir)
    run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-framerate", f"{fps_num}/{fps_den}", "-start_number", "0", "-i", pattern,
        "-frames:v", str(count), "-q:v", "3", "-start_number", "0",
        str(dest_dir / "%05d.jpg"),
    ])


def load_image(path: Path, mask: bool) -> np.ndarray:
    if mask:
        return np.asarray(Image.open(path).convert("L"))
    return np.asarray(Image.open(path).convert("RGB"))


def check_codes(paths: list[Path], expected: list[int], kind: str, label: str) -> None:
    if len(paths) != len(expected):
        die(f"{label} count does not match the normalized frames.", f"{len(paths)} files, {len(expected)} expected")
    for index, path in enumerate(paths):
        got = read_code(load_image(path, kind == "mask"), kind)
        if got != expected[index]:
            die(
                f"{label} frame {index} did not show the burned code {expected[index]}.",
                f"read {got} from {path.name}",
            )
        if index % 100 == 99:
            print(f"{label} checked {index + 1}", flush=True)


def read_exact(stream, nbytes: int) -> bytes:
    buf = bytearray()
    while len(buf) < nbytes:
        chunk = stream.read(nbytes - len(buf))
        if not chunk:
            break
        buf.extend(chunk)
    return bytes(buf)


def check_proxy_codes(path: Path, width: int, height: int, expected: list[int], label: str) -> None:
    args = [
        "ffmpeg", "-v", "error", "-i", str(path),
        "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
    ]
    err_path = WORK / f"{label.replace(' ', '_')}.err"
    err_file = err_path.open("wb")
    proc = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=err_file)
    assert proc.stdout is not None
    nbytes = width * height * 3
    index = 0
    while True:
        buf = read_exact(proc.stdout, nbytes)
        if not buf:
            break
        if len(buf) != nbytes or index >= len(expected):
            proc.kill()
            proc.wait()
            err_file.close()
            die(f"{label} produced an unexpected frame.", err_path.read_text(encoding="utf-8", errors="replace"))
        frame = np.frombuffer(buf, dtype=np.uint8).reshape((height, width, 3))
        got = read_code(frame, "frame")
        if got != expected[index]:
            proc.kill()
            proc.wait()
            err_file.close()
            die(
                f"{label} frame {index} did not show the burned code {expected[index]}.",
                f"read {got}",
            )
        index += 1
        if index % 100 == 0:
            print(f"{label} checked {index}", flush=True)
    code = proc.wait()
    err_file.close()
    if index != len(expected) or code != 0:
        die(f"{label} decode failed after {index} frames.", err_path.read_text(encoding="utf-8", errors="replace"))


def check_gop(path: Path, mode: str) -> None:
    types = pict_types(path)
    if mode == "A":
        if any(kind != "I" for kind in types):
            die(f"{path.name} is not all intra.", " ".join(types[:8]))
        return
    bad = [str(i) for i, kind in enumerate(types) if (i % 30 == 0) != (kind == "I")]
    if bad:
        die(f"{path.name} does not keyframe every 30 frames.", "frames " + ", ".join(bad[:12]))


def file_record(path: Path, root: Path) -> dict:
    return {"name": str(path.relative_to(root)), "bytes": path.stat().st_size}


def dir_bytes(path: Path) -> int:
    return sum(item.stat().st_size for item in path.rglob("*") if item.is_file())


def git_short() -> str:
    proc = subprocess.run(
        ["git", "rev-parse", "--short=7", "HEAD"],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        die("Could not read the git commit hash.", proc.stderr)
    return proc.stdout.strip()


def tool_versions() -> dict:
    ffmpeg = subprocess.run(["ffmpeg", "-version"], capture_output=True, text=True)
    ffprobe = subprocess.run(["ffprobe", "-version"], capture_output=True, text=True)
    if ffmpeg.returncode != 0 or ffprobe.returncode != 0:
        die("ffmpeg or ffprobe is not available.", ffmpeg.stderr + ffprobe.stderr)
    if "--enable-libx265" not in ffmpeg.stdout or "--enable-libx264" not in ffmpeg.stdout:
        die("This ffmpeg was built without libx264 or libx265.", ffmpeg.stdout.splitlines()[0])
    packages = subprocess.run(
        ["dpkg-query", "-W", "libx264-164", "libx265-199"],
        capture_output=True,
        text=True,
    )
    return {
        "python": platform.python_version(),
        "numpy": np.__version__,
        "pillow": Image.__version__,
        "platform": platform.platform(),
        "ffmpeg": ffmpeg.stdout.splitlines()[0],
        "ffprobe": ffprobe.stdout.splitlines()[0],
        "ffmpeg_has_libx264": True,
        "ffmpeg_has_libx265": True,
        "libx264_libx265_packages": packages.stdout.strip() if packages.returncode == 0 else packages.stderr.strip(),
        "t0h_encoder": "libx265",
        "t0h_tag": "hvc1",
        "license_note": (
            "libx264 and libx265 are GPL. Whether that is commercial-safe here is "
            "INFERENCE for Grok² and is not settled. They are used on this box to "
            "make the test clips and proxies and are not shipped as a separate program."
        ),
    }


def write_json(path: Path, payload: dict) -> None:
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def main() -> None:
    if shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None:
        die("ffmpeg and ffprobe must be on PATH.", "")
    versions = tool_versions()
    short = git_short()
    built = time.strftime("%Y-%m-%d %H:%M", time.gmtime())
    stamp = f"SP10 {short} {built} UTC"
    print(stamp, flush=True)
    print(json.dumps(versions, indent=2), flush=True)

    reset_dir(WORK)
    self_check_pixels()
    self_check_gop()
    self_check_vfr_patch()

    reset_dir(MEDIA)
    for folder in (SOURCES, PROXY_A, PROXY_B, FRAMES, MASKS):
        folder.mkdir(parents=True, exist_ok=True)
    write_json(SITE / "layout.json", SPEC)
    write_json(SITE / "version.json", {
        "spike": "SP10",
        "git_hash": short,
        "build_time_utc": built,
        "stamp": stamp,
    })

    make_constant_source("T0L", 1920, 1080, x264_source_tail(), SOURCES / "T0L.mp4")
    make_t0p(SOURCES / "T0P.mp4")
    make_t0v(SOURCES / "T0V.mp4")
    make_constant_source(
        "T0H",
        1920,
        1080,
        [
            "-c:v", "libx265", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", "16",
            "-tag:v", "hvc1", "-x265-params", "log-level=error", "-an",
        ],
        SOURCES / "T0H.mp4",
    )

    total_vfr_ms = sum(t0v_duration_ms(index) for index in range(N_FRAMES))
    vfr_fps = Fraction(N_FRAMES * 1000, total_vfr_ms)
    plans = {
        "T0L": {"fps": Fraction(FPS_NUM, FPS_DEN)},
        "T0P": {"fps": Fraction(FPS_NUM, FPS_DEN)},
        "T0V": {"fps": vfr_fps},
        "T0H": {"fps": Fraction(FPS_NUM, FPS_DEN)},
    }

    counts: dict[str, dict] = {}
    manifest_clips: dict[str, dict] = {}
    frame_map: dict[str, dict] = {}
    any_fail = False

    for clip_id in ("T0L", "T0P", "T0V", "T0H"):
        print(f"Normalizing {clip_id}", flush=True)
        source = SOURCES / f"{clip_id}.mp4"
        probed = probe_stream(source)
        durations = frame_durations(source)
        # The last MP4 sample is often shorter than the rest. Judge VFR from the others.
        body = durations[:-1] if len(durations) > 1 else durations
        varied = len({round(item, 3) for item in body}) > 1
        plan = plans[clip_id]
        if clip_id == "T0P":
            if probed["width"] != 1920 or probed["height"] != 1080 or abs(float(probed["rotation"]) - 90) > 0.1:
                die(
                    "T0P is not a 1920x1080 file with a 90 degree display rotation.",
                    json.dumps(probed),
                )
        if clip_id == "T0H" and probed["codec"] != "hevc":
            die("T0H was not encoded as HEVC.", json.dumps(probed))
        if clip_id != "T0V" and probed["frames"] != N_FRAMES:
            die(f"{clip_id} does not have {N_FRAMES} source frames.", json.dumps(probed))
        if clip_id == "T0V" and not varied:
            die("T0V durations do not vary, so it is not a variable-frame-rate clip.", "")
        if clip_id != "T0V" and varied:
            die(f"{clip_id} durations vary, so it is not constant frame rate.", "")

        rate = plan["fps"]
        vfr_rate = f"{rate.numerator}/{rate.denominator}" if clip_id == "T0V" else None
        norm_dir = WORK / "norm" / clip_id
        normalized = write_normalized_pngs(source, norm_dir, vfr_rate)
        pngs = [norm_dir / f"{index:05d}.png" for index in range(normalized)]
        if any(not path.exists() for path in pngs):
            die(f"{clip_id} normalized frames are not numbered from 00000.", "")
        first = load_image(pngs[0], False)
        height, width = first.shape[:2]
        expect_size = (720, 1280) if clip_id == "T0P" else (1280, 720)
        if (width, height) != expect_size:
            die(f"{clip_id} normalized size is {width}x{height}.", f"expected {expect_size[0]}x{expect_size[1]}")
        if min(width, height) != 720 or width % 2 or height % 2:
            die(f"{clip_id} short side is not an even 720.", f"{width}x{height}")

        expected: list[int] = []
        mapped = []
        for index, path in enumerate(pngs):
            got = read_code(load_image(path, False), "frame")
            if got is None or got < 0 or got >= N_FRAMES:
                die(f"{clip_id} normalized frame {index} has an unreadable code.", f"read {got}")
            if clip_id != "T0V" and got != index:
                die(f"{clip_id} normalized frame {index} shows source frame {got}.", "")
            expected.append(got)
            mapped.append({
                "index": index,
                "source_frame": got,
                "source_timestamp_s": source_timestamp(clip_id, got),
            })
        print(f"{clip_id} normalized {normalized} code read PASS", flush=True)

        frame_dir = FRAMES / clip_id
        write_jpegs(str(norm_dir / "%05d.png"), normalized, rate.numerator, rate.denominator, frame_dir)
        jpegs = [frame_dir / f"{index:05d}.jpg" for index in range(normalized)]
        check_codes(jpegs, expected, "frame", f"{clip_id} JPEG")

        proxy_a = PROXY_A / f"{clip_id}.mp4"
        proxy_b = PROXY_B / f"{clip_id}.mp4"
        encode_proxy(str(norm_dir / "%05d.png"), normalized, rate.numerator, rate.denominator, "A", proxy_a)
        encode_proxy(str(norm_dir / "%05d.png"), normalized, rate.numerator, rate.denominator, "B", proxy_b)
        check_gop(proxy_a, "A")
        check_gop(proxy_b, "B")
        check_proxy_codes(proxy_a, width, height, expected, f"{clip_id} proxy A")
        check_proxy_codes(proxy_b, width, height, expected, f"{clip_id} proxy B")

        mask_dir = MASKS / clip_id
        mask_dir.mkdir(parents=True, exist_ok=True)
        for index in range(normalized):
            mask = render_mask(width, height, index)
            Image.fromarray(mask, mode="L").save(mask_dir / f"{index:05d}.png", compress_level=1)
        masks = [mask_dir / f"{index:05d}.png" for index in range(normalized)]
        # The mask carries the normalized frame index, which is what the viewer requests.
        check_codes(masks, list(range(normalized)), "mask", f"{clip_id} mask")

        proxy_a_probe = probe_stream(proxy_a)
        proxy_b_probe = probe_stream(proxy_b)
        if proxy_a_probe["rotation"] not in (0, None) or proxy_b_probe["rotation"] not in (0, None):
            die(f"{clip_id} proxy still has a rotation flag.", f"A {proxy_a_probe['rotation']} B {proxy_b_probe['rotation']}")
        jpeg_count = len(list(frame_dir.glob("*.jpg")))
        mask_count = len(list(mask_dir.glob("*.png")))
        same = (
            proxy_a_probe["frames"] == normalized
            and proxy_b_probe["frames"] == normalized
            and jpeg_count == normalized
            and mask_count == normalized
        )
        source_ok = True if clip_id == "T0V" else probed["frames"] == normalized
        result = "PASS" if same and source_ok and len(mapped) == normalized else "FAIL"
        if result != "PASS":
            any_fail = True
        note = ""
        if clip_id == "T0V":
            note = (
                "Variable frame rate was converted with fps="
                f"{rate.numerator}/{rate.denominator}, the average of the source durations. "
                "Even frames are 30 ms and odd frames are 37 ms, except frames "
                "50, 100, 150, 200 and 250, which are 50 ms. "
                "The MP4 muxer wrote the last sample as 1 ms; the script restored that "
                "sample to its planned duration and ffprobe then matched every duration. "
                "The normalized count may differ from the source count because constant "
                "frame rate conversion can add or drop frames. "
                f"This run has source {probed['frames']} and normalized {normalized}. "
                "frame_map.json has one entry for every normalized frame."
            )
        counts[clip_id] = {
            "source_frames": probed["frames"],
            "normalized_frames": normalized,
            "proxy_a_frames": proxy_a_probe["frames"],
            "proxy_b_frames": proxy_b_probe["frames"],
            "jpeg_count": jpeg_count,
            "mask_count": mask_count,
            "result": result,
            "note": note,
        }
        manifest_clips[clip_id] = {
            "width": width,
            "height": height,
            "fps_num": rate.numerator,
            "fps_den": rate.denominator,
            "frame_count": normalized,
            "rotation_applied": 90 if clip_id == "T0P" else 0,
            "vfr": clip_id == "T0V",
            "source_codec": probed["codec"],
            "source_width": probed["width"],
            "source_height": probed["height"],
            "source_rotation": probed["rotation"],
            "files": {
                "source": file_record(source, SITE),
                "proxy_a": f"media/proxy_a/{clip_id}.mp4",
                "proxy_b": f"media/proxy_b/{clip_id}.mp4",
                "proxy_a_bytes": proxy_a.stat().st_size,
                "proxy_b_bytes": proxy_b.stat().st_size,
                "frames_dir": f"media/frames/{clip_id}",
                "masks_dir": f"media/masks/{clip_id}",
                "frames_bytes": dir_bytes(frame_dir),
                "masks_bytes": dir_bytes(mask_dir),
            },
        }
        frame_map[clip_id] = {
            "normalized_frame_count": normalized,
            "source_frame_count": probed["frames"],
            "covers_every_normalized_frame": len(mapped) == normalized and [item["index"] for item in mapped] == list(range(normalized)),
            "frames": mapped,
        }
        if clip_id == "T0V":
            frame_map[clip_id]["source_duration_ms"] = [t0v_duration_ms(index) for index in range(N_FRAMES)]
            frame_map[clip_id]["fps_num"] = rate.numerator
            frame_map[clip_id]["fps_den"] = rate.denominator
        shutil.rmtree(norm_dir)
        print(f"{clip_id} {result}", flush=True)

    counts_doc = {"spike": "SP10", "version_stamp": stamp, "clips": counts}
    manifest = {
        "spike": "SP10",
        "version_stamp": stamp,
        "versions": versions,
        "open": [
            "D2, D7, D9, R22, V2-Q1, V2-Q10 and V2-Q11 are OPEN. This spike does not settle them.",
            "Stored versus upright pixel space is OPEN. Normalize writes upright pixels. Grok² decides.",
            "RunPod key route, number of R2 buckets, one Pages project versus one per spike, and whether kept modules stay are OPEN.",
            versions["license_note"],
        ],
        "t0p_rotation": (
            "Stored frames are 1920x1080. The upright 1080x1920 picture is rotated 90 degrees "
            "clockwise, then remuxed with ffmpeg -display_rotation 90 (input option on ffmpeg 6.1) "
            "and -c copy. ffprobe reports Display Matrix rotation 90. Normalize uses ffmpeg's "
            "default autorotate, then scales the short side to 720. Proxy files have no rotation flag."
        ),
        "clips": manifest_clips,
        "commands": [" ".join(command) for command in COMMANDS],
    }
    frames_doc = {"spike": "SP10", "version_stamp": stamp, "clips": frame_map}
    write_json(MEDIA / "counts.json", counts_doc)
    write_json(MEDIA / "manifest.json", manifest)
    write_json(MEDIA / "frame_map.json", frames_doc)

    lines = [stamp, ""]
    for clip_id, item in counts.items():
        lines.append(
            f"{clip_id} {item['result']} source {item['source_frames']} "
            f"normalized {item['normalized_frames']} proxyA {item['proxy_a_frames']} "
            f"proxyB {item['proxy_b_frames']} jpeg {item['jpeg_count']} mask {item['mask_count']}"
        )
        if item["note"]:
            lines.append(item["note"])
    t0v_map = frame_map["T0V"]
    lines.append(
        f"T0V frame_map covers {t0v_map['normalized_frame_count']} of "
        f"{t0v_map['normalized_frame_count']} normalized frames: "
        + ("PASS" if t0v_map["covers_every_normalized_frame"] else "FAIL")
    )
    lines.append("T0H encoder: libx265 (tag hvc1). libx265 is GPL. Commercial-safe use is INFERENCE and is not settled.")
    lines.append("")
    lines.append("File sizes")
    over: list[str] = []
    for path in sorted(SITE.rglob("*")):
        if not path.is_file():
            continue
        size = path.stat().st_size
        rel = path.relative_to(ROOT)
        mib = size / (1024 * 1024)
        lines.append(f"{rel} {size} bytes ({mib:.3f} MiB)")
        if size > SIZE_LIMIT:
            over.append(f"OVER 25 MiB: {rel} {size} bytes")
    if over:
        lines.append("")
        lines.extend(over)
    else:
        lines.append("No file is over 25 MiB (25 * 1024 * 1024 bytes).")
    summary = "\n".join(lines) + "\n"
    (MEDIA / "summary.txt").write_text(summary, encoding="utf-8")
    print(summary, flush=True)
    if any_fail or not frame_map["T0V"]["covers_every_normalized_frame"]:
        die("A count check failed. See the summary above.", "")
    if WORK.exists():
        shutil.rmtree(WORK, ignore_errors=True)


if __name__ == "__main__":
    main()
