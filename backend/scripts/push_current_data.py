#!/usr/bin/env python3
"""
push_current_data.py - mirror backend/data/current to the private archive repo
as a season-scoped, repeatedly-overwritten Release asset.

Why: pull_vm_data.sh already refreshes backend/data/current locally from the VM.
This pushes that same refresh to GitHub too, so the VM's current-day data has an
off-machine copy without needing to keep it on disk locally. The release tag is
"current-data-<season>" (season from scrapers.season_type.resolve_season(), e.g.
"2026-27") -- within a season every run clobbers that one release's asset in
place, but resolve_season() rolls over every September, so next season's runs
land on a new tag automatically instead of overwriting this season's. It never
touches the dated cold-archive releases that snapshot.py produces (those hold
prior seasons and must not be disturbed).

Usage:
    python backend/scripts/push_current_data.py
    python backend/scripts/push_current_data.py --no-upload   # build the zip only

Requires: gh CLI authenticated.
"""

import argparse
import datetime as dt
import hashlib
import os
import subprocess
import sys
import tempfile
import zipfile

BACKEND = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, BACKEND)
from scrapers.season_type import resolve_season  # noqa: E402

ARCHIVE_REPO = os.environ.get("ARCHIVE_REPO", "atharva-ketkar1/NBA_Dashboard_data_archive")
CURRENT_DATA_TAG = os.environ.get("CURRENT_DATA_TAG") or f"current-data-{resolve_season()}"
CURRENT_DIR = os.path.join(BACKEND, "data", "current")


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def build_zip(out_dir):
    out = os.path.join(out_dir, "current_data.zip")
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for base, _, files in os.walk(CURRENT_DIR):
            for name in files:
                if name == ".DS_Store":
                    continue
                p = os.path.join(base, name)
                zf.write(p, os.path.join("current", os.path.relpath(p, CURRENT_DIR)))
    return out


def upload(zip_path):
    stamp = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
    notes = (
        f"Mirrors backend/data/current for tag {CURRENT_DATA_TAG}, last updated {stamp}.\n\n"
        "Auto-updated by backend/scripts/pull_vm_data.sh on every VM pull. Within "
        "this season the release is overwritten in place -- it is this season's "
        "current data only, not a historical snapshot. The tag is scoped to the "
        "season (scrapers.season_type.resolve_season()), so a new season gets its "
        "own release here rather than overwriting this one. See the other "
        "releases in this repo for the full cold-archive snapshots, which this "
        "script never touches."
    )
    res = subprocess.run(
        ["gh", "release", "view", CURRENT_DATA_TAG, "--repo", ARCHIVE_REPO],
        capture_output=True, text=True,
    )
    if res.returncode != 0:
        cmd = [
            "gh", "release", "create", CURRENT_DATA_TAG,
            "--repo", ARCHIVE_REPO,
            "--title", f"Current data ({CURRENT_DATA_TAG}, auto-updated)",
            "--notes", notes,
            zip_path,
        ]
    else:
        # Release exists: refresh its notes and replace the asset in place.
        subprocess.run(
            ["gh", "release", "edit", CURRENT_DATA_TAG, "--repo", ARCHIVE_REPO, "--notes", notes],
            capture_output=True, text=True,
        )
        cmd = ["gh", "release", "upload", CURRENT_DATA_TAG, "--repo", ARCHIVE_REPO, "--clobber", zip_path]

    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise SystemExit(f"gh release failed: {res.stderr.strip()}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-upload", action="store_true")
    args = ap.parse_args()

    if not os.path.isdir(CURRENT_DIR):
        print(f"  {CURRENT_DIR} does not exist, skipping push.")
        return 0

    with tempfile.TemporaryDirectory() as tmp:
        zip_path = build_zip(tmp)
        size_mb = os.path.getsize(zip_path) / 1048576
        print(f"  current/ -> {zip_path} ({size_mb:.1f} MB, sha256 {sha256(zip_path)[:12]}...)")

        if args.no_upload:
            print("  --no-upload set; stopping here.")
            return 0

        print(f"  uploading to {ARCHIVE_REPO}#{CURRENT_DATA_TAG} ...")
        upload(zip_path)
        print("  done.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
