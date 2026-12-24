#!/usr/bin/env python3
"""
push_supabase_dumps.py - mirror backend/data/supabase to the private archive
repo as a season-scoped, repeatedly-overwritten Release asset.

Why: sync_all_data.py's Supabase half pulls the tables the VM treats as source
of truth down to backend/data/supabase/. Nothing in the codebase reads those
dumps -- prior_season.py and aggregator.py query Supabase live -- so they exist
purely as a second, off-machine copy of the durable tables, which makes keeping
246 MB of them on a laptop the wrong place for them. Gzipped they are ~10 MB,
which fits a Release asset comfortably.

Mirrors push_current_data.py deliberately: same repo, same --clobber-in-place
discipline, a tag scoped to the season so September's rollover lands on a new
release instead of overwriting this one. It never touches the dated
cold-archive releases that snapshot.py produces.

Usage:
    python backend/scripts/push_supabase_dumps.py
    python backend/scripts/push_supabase_dumps.py --no-upload   # build the zip only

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
DUMPS_TAG = os.environ.get("SUPABASE_DUMPS_TAG") or f"supabase-dumps-{resolve_season()}"
SUPABASE_DIR = os.path.join(BACKEND, "data", "supabase")


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def build_zip(out_dir):
    out = os.path.join(out_dir, "supabase_dumps.zip")
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for base, _, files in os.walk(SUPABASE_DIR):
            for name in sorted(files):
                if name == ".DS_Store" or name.endswith(".tmp"):
                    continue
                path = os.path.join(base, name)
                arc = os.path.join("supabase", os.path.relpath(path, SUPABASE_DIR))
                # A .jsonl.gz is already deflated; recompressing it costs CPU
                # and gains nothing, so store those and compress the rest.
                if name.endswith(".gz"):
                    zf.write(path, arc, compress_type=zipfile.ZIP_STORED)
                else:
                    zf.write(path, arc)
    return out


def upload(zip_path):
    stamp = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
    notes = (
        f"Mirrors backend/data/supabase for tag {DUMPS_TAG}, last updated {stamp}.\n\n"
        "Gzipped JSON Lines dumps of the Supabase tables the VM treats as the "
        "source of truth, one .jsonl.gz per table plus a .meta.json sidecar "
        "carrying its row count and pull time. Produced by "
        "backend/scripts/sync_all_data.py and pushed by "
        "backend/scripts/push_supabase_dumps.py. Within a season this release "
        "is overwritten in place -- it is the latest pull, not a historical "
        "snapshot. Nothing in the app reads these; they are a second, "
        "off-machine copy in case the Supabase project is lost. The dated "
        "cold-archive releases in this repo are separate and untouched."
    )
    res = subprocess.run(
        ["gh", "release", "view", DUMPS_TAG, "--repo", ARCHIVE_REPO],
        capture_output=True, text=True,
    )
    if res.returncode != 0:
        cmd = [
            "gh", "release", "create", DUMPS_TAG,
            "--repo", ARCHIVE_REPO,
            "--title", f"Supabase dumps ({DUMPS_TAG}, auto-updated)",
            "--notes", notes,
            zip_path,
        ]
    else:
        subprocess.run(
            ["gh", "release", "edit", DUMPS_TAG, "--repo", ARCHIVE_REPO, "--notes", notes],
            capture_output=True, text=True,
        )
        cmd = ["gh", "release", "upload", DUMPS_TAG, "--repo", ARCHIVE_REPO, "--clobber", zip_path]

    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise SystemExit(f"gh release failed: {res.stderr.strip()}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-upload", action="store_true")
    args = ap.parse_args()

    if not os.path.isdir(SUPABASE_DIR):
        print(f"  {SUPABASE_DIR} does not exist, skipping push.")
        return 0

    with tempfile.TemporaryDirectory() as tmp:
        zip_path = build_zip(tmp)
        size_mb = os.path.getsize(zip_path) / 1048576
        print(f"  supabase/ -> {zip_path} ({size_mb:.1f} MB, sha256 {sha256(zip_path)[:12]}...)")

        if args.no_upload:
            print("  --no-upload set; stopping here.")
            return 0

        print(f"  uploading to {ARCHIVE_REPO}#{DUMPS_TAG} ...")
        upload(zip_path)
        print("  done.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
