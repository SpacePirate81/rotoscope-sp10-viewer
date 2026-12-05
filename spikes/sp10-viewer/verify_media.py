#!/usr/bin/env python3
"""Check SP10 media magic bytes and compare per-clip byte totals.

JPEG and MP4 magic bytes are required. PNG masks are checked the same way.
Per-clip byte totals are compared to expected_byte_totals.json, taken from the
original Rotoscope manifest. When those totals differ, this script prints the
mismatch and exits 0 so the site still deploys. Missing files or bad magic
bytes exit 1.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SITE = ROOT / "site"
MEDIA = SITE / "media"
EXPECTED_PATH = ROOT / "expected_byte_totals.json"
CLIPS = ("T0L", "T0P", "T0V", "T0H")
FRAME_COUNT = 300
FIELDS = (
    "source_bytes",
    "proxy_a_bytes",
    "proxy_b_bytes",
    "frames_bytes",
    "masks_bytes",
)
JPEG_MAGIC = b"\xff\xd8\xff"
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


def read_prefix(path: Path, size: int) -> bytes:
    with path.open("rb") as handle:
        return handle.read(size)


def mp4_magic_ok(path: Path) -> bool:
    header = read_prefix(path, 12)
    return len(header) >= 12 and header[4:8] == b"ftyp"


def file_size(path: Path) -> int:
    return path.stat().st_size


def frame_paths(directory: Path, suffix: str) -> list[Path]:
    return [directory / f"{index:05d}{suffix}" for index in range(FRAME_COUNT)]


def measured_totals(clip_id: str) -> dict[str, int]:
    frames = frame_paths(MEDIA / "frames" / clip_id, ".jpg")
    masks = frame_paths(MEDIA / "masks" / clip_id, ".png")
    return {
        "source_bytes": file_size(MEDIA / "sources" / f"{clip_id}.mp4"),
        "proxy_a_bytes": file_size(MEDIA / "proxy_a" / f"{clip_id}.mp4"),
        "proxy_b_bytes": file_size(MEDIA / "proxy_b" / f"{clip_id}.mp4"),
        "frames_bytes": sum(file_size(path) for path in frames),
        "masks_bytes": sum(file_size(path) for path in masks),
    }


def check_magic() -> list[str]:
    errors: list[str] = []
    jpegs = 0
    pngs = 0
    mp4s = 0
    for clip_id in CLIPS:
        for path in frame_paths(MEDIA / "frames" / clip_id, ".jpg"):
            if not path.is_file():
                errors.append(f"Missing JPEG: {path.relative_to(SITE)}")
                continue
            if not read_prefix(path, 3).startswith(JPEG_MAGIC):
                errors.append(f"Bad JPEG magic: {path.relative_to(SITE)}")
                continue
            jpegs += 1
        for path in frame_paths(MEDIA / "masks" / clip_id, ".png"):
            if not path.is_file():
                errors.append(f"Missing PNG: {path.relative_to(SITE)}")
                continue
            if read_prefix(path, 8) != PNG_MAGIC:
                errors.append(f"Bad PNG magic: {path.relative_to(SITE)}")
                continue
            pngs += 1
        for folder in ("sources", "proxy_a", "proxy_b"):
            path = MEDIA / folder / f"{clip_id}.mp4"
            if not path.is_file():
                errors.append(f"Missing MP4: {path.relative_to(SITE)}")
                continue
            if not mp4_magic_ok(path):
                errors.append(f"Bad MP4 magic: {path.relative_to(SITE)}")
                continue
            mp4s += 1
    print(f"JPEG magic: {jpegs} files start with FF D8 FF")
    print(f"PNG magic: {pngs} files start with the PNG signature")
    print(f"MP4 magic: {mp4s} files have ftyp at offset 4")
    return errors


def version_stamp() -> str:
    path = SITE / "version.json"
    if not path.is_file():
        return "(version.json is missing)"
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as err:
        return f"(version.json is not JSON: {err})"
    stamp = payload.get("stamp")
    if not isinstance(stamp, str) or not stamp.strip():
        return "(version.json has no stamp)"
    return stamp


def write_summary(text: str) -> None:
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if not summary:
        return
    with open(summary, "a", encoding="utf-8") as handle:
        handle.write(text)
        if not text.endswith("\n"):
            handle.write("\n")


def annotate(level: str, message: str) -> None:
    flat = " ".join(message.split())
    print(f"::{level}::{flat}")


def main() -> int:
    if not EXPECTED_PATH.is_file():
        print(f"Expected totals file is missing: {EXPECTED_PATH}", file=sys.stderr)
        return 1
    expected_doc = json.loads(EXPECTED_PATH.read_text(encoding="utf-8"))
    expected_clips = expected_doc["clips"]
    stamp = version_stamp()
    source_stamp = expected_doc.get("source_version_stamp", "SP10 7347a6f")

    print("SP10 media verification")
    print(f"Expected totals: {expected_doc.get('source_repo')} {expected_doc.get('source_path')}")
    print(f"Original version stamp: {source_stamp}")
    print(f"Generated version stamp: {stamp}")
    print("Generated clips are not byte-identical to the originals.")
    print("The version stamp is this repository's commit, not 7347a6f.")
    print()

    magic_errors = check_magic()
    for clip_id in CLIPS:
        if clip_id not in expected_clips:
            magic_errors.append(f"Expected totals have no clip {clip_id}")
    print()
    if magic_errors:
        print("RESULT: FAIL")
        print("Magic bytes failed or media files are missing. Not treating this as a size mismatch.")
        for item in magic_errors[:40]:
            print(item)
        if len(magic_errors) > 40:
            print(f"... {len(magic_errors) - 40} more")
        annotate("error", f"SP10 media magic check failed ({len(magic_errors)} problems). First: {magic_errors[0]}")
        write_summary("## SP10 media verification\n\nMagic byte check failed. The site was not deployed.\n")
        return 1

    rows: list[tuple[str, str, int, int, int, str]] = []
    mismatches: list[str] = []
    for clip_id in CLIPS:
        actual = measured_totals(clip_id)
        expected = expected_clips[clip_id]
        for field in FIELDS:
            exp = int(expected[field])
            got = int(actual[field])
            delta = got - exp
            status = "MATCH" if delta == 0 else "MISMATCH"
            rows.append((clip_id, field, exp, got, delta, status))
            if delta != 0:
                mismatches.append(f"{clip_id} {field}: expected {exp} actual {got} delta {delta:+d}")

    header = f"{'clip':<6} {'field':<16} {'expected':>12} {'actual':>12} {'delta':>12} status"
    print(header)
    for clip_id, field, exp, got, delta, status in rows:
        print(f"{clip_id:<6} {field:<16} {exp:12d} {got:12d} {delta:+12d} {status}")
    print()

    lines = [
        "## SP10 media verification",
        "",
        f"Original version stamp: `{source_stamp}`",
        "",
        f"Generated version stamp: `{stamp}`",
        "",
        "Generated clips are not byte-identical to the originals. The version stamp is this repository's commit, not `7347a6f`.",
        "",
        "| clip | field | expected | actual | delta | status |",
        "| --- | --- | ---: | ---: | ---: | --- |",
    ]
    for clip_id, field, exp, got, delta, status in rows:
        lines.append(f"| {clip_id} | {field} | {exp} | {got} | {delta:+d} | {status} |")

    if mismatches:
        print("RESULT: MISMATCH")
        print("Byte totals differ from the original Rotoscope manifest.")
        print("Deploying anyway. Clips are not byte-identical to the originals.")
        print("The version stamp is this repository's commit, not 7347a6f.")
        for item in mismatches:
            print(item)
        annotate(
            "warning",
            "Media byte totals differ from the original Rotoscope manifest. "
            "Deploying anyway. Clips are not byte-identical, and the version stamp is this commit, not 7347a6f. "
            + "; ".join(mismatches),
        )
        lines.extend(["", "Byte totals differ. Deploying anyway."])
    else:
        print("RESULT: MATCH")
        print("Per-clip byte totals match the original Rotoscope manifest.")
        print("File bytes can still differ. The version stamp is this repository's commit, not 7347a6f.")
        annotate("notice", "Per-clip media byte totals match the original Rotoscope manifest.")
        lines.extend(["", "Per-clip byte totals match the original manifest."])

    if "7347a6f" in stamp:
        print("The generated stamp still contains 7347a6f.")
        annotate("warning", "Generated version stamp still contains 7347a6f.")
        lines.append("")
        lines.append("The generated stamp still contains `7347a6f`.")

    write_summary("\n".join(lines) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
