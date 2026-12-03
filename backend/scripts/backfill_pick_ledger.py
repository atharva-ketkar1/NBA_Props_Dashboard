#!/usr/bin/env python3
"""Backfill `pick_ledger` from `edge_score_results_history.json`-shaped archives.

Why this has to accept more than one input file: `_write_results_recap_history`
(backend/utils/edge_score.py) caps `history["recaps"]` at the last 60 entries.
The authoritative history lives on the VM, not on a laptop -- `backend/data`
is gitignored and drifts with every cron tick -- so the VM's live file and an
older local copy pulled at a different time can each hold dates the other has
already evicted. Taking one file and discarding the other would silently lose
graded history that is never coming back. `--source` is therefore repeatable,
and every file given is unioned by (game_date, recommendation_key) rather than
only the first (or last) one being read.

Run with `--dry-run` first. Run it on the VM against the live file, then again
locally against any older copy to recover dates the VM's 60-recap window has
already evicted -- the upsert is idempotent, so running it more than once in
either order is safe.
"""

from __future__ import annotations

import argparse
import json
import logging
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from utils import pick_ledger  # noqa: E402 - needs sys.path above

logger = logging.getLogger(__name__)

DEFAULT_SOURCE = str(BACKEND_DIR / "data" / "archive" / "edge_score_results_history.json")

# Mirrors pick_ledger.build_ledger_rows' own default, kept local so a caller
# reading this file does not have to cross-reference the other module to see
# what a legacy recap (no `origin` key at all) resolves to.
LEGACY_ORIGIN = "tracker"

SUMMARY_PRESENCE_FIELDS = (
    "closing_line",
    "model_prob_pick",
    "opposite_odds",
    "confidence",
)


def _load_recap_entries(path: str) -> List[Dict[str, Any]]:
    """Read one source file's `recaps` list. Never raises.

    A missing, unreadable, non-JSON, or wrong-shaped file is logged and
    skipped rather than killing the whole backfill -- a bad `--source` among
    several good ones must not cost the good ones their rows.
    """
    try:
        with open(path, "r", encoding="utf-8") as handle:
            history = json.load(handle)
    except FileNotFoundError:
        logger.warning("Pick ledger backfill source not found, skipping: %s", path)
        return []
    except Exception as exc:
        logger.warning("Could not read pick ledger backfill source %s: %s", path, exc)
        return []

    if not isinstance(history, dict):
        logger.warning("Pick ledger backfill source %s is not a JSON object, skipping", path)
        return []

    recaps = history.get("recaps")
    if not isinstance(recaps, list):
        logger.warning("Pick ledger backfill source %s has no 'recaps' list, skipping", path)
        return []

    return [entry for entry in recaps if isinstance(entry, dict)]


def _rows_from_entry(entry: Dict[str, Any]) -> List[Dict[str, Any]]:
    recommendations = entry.get("recommendations")
    if not isinstance(recommendations, list):
        return []
    return pick_ledger.build_ledger_rows(
        recommendations,
        game_date=entry.get("game_date"),
        origin=entry.get("origin") or LEGACY_ORIGIN,
        refresh_label=entry.get("refresh_label"),
    )


def _row_key(row: Dict[str, Any]) -> Tuple[Any, Any]:
    return (row.get("game_date"), row.get("recommendation_key"))


def build_backfill_rows(source_paths: List[str]) -> List[Dict[str, Any]]:
    """Union every source file's rows by (game_date, recommendation_key).

    Sources are read in the order given, and a later source overwrites an
    earlier one for the same key -- deterministic, and lets a caller pass an
    older local copy first and the VM's fresher dump last so the fresher one
    wins, or the reverse if that is what they actually want.
    """
    rows_by_key: Dict[Tuple[Any, Any], Dict[str, Any]] = {}
    for path in source_paths:
        for entry in _load_recap_entries(path):
            for row in _rows_from_entry(entry):
                rows_by_key[_row_key(row)] = row
    return list(rows_by_key.values())


def summarize_rows(rows: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Counts for a `--dry-run` report, computed directly from `rows`.

    The status-breakdown sum is asserted equal to the row count so this
    summary can never silently drift from the rows it describes -- a bug in
    the breakdown logic would raise here rather than print a quietly wrong
    number.
    """
    status_breakdown: Dict[str, int] = {}
    distinct_dates = set()
    presence_counts = {field: 0 for field in SUMMARY_PRESENCE_FIELDS}

    for row in rows:
        status = str(row.get("result_status") or "pending")
        status_breakdown[status] = status_breakdown.get(status, 0) + 1
        game_date = row.get("game_date")
        if game_date:
            distinct_dates.add(game_date)
        for field in SUMMARY_PRESENCE_FIELDS:
            if row.get(field) is not None:
                presence_counts[field] += 1

    assert sum(status_breakdown.values()) == len(rows), (
        "pick ledger backfill summary drifted from its own rows: "
        f"breakdown sums to {sum(status_breakdown.values())}, rows is {len(rows)}"
    )

    return {
        "rows": len(rows),
        "distinct_dates": len(distinct_dates),
        "status_breakdown": status_breakdown,
        "with_closing_line": presence_counts["closing_line"],
        "with_model_prob_pick": presence_counts["model_prob_pick"],
        "with_opposite_odds": presence_counts["opposite_odds"],
        "with_confidence": presence_counts["confidence"],
    }


def _print_summary(summary: Dict[str, Any]) -> None:
    print(f"rows:            {summary['rows']}")
    print(f"distinct dates:  {summary['distinct_dates']}")
    print(f"status breakdown: {summary['status_breakdown']}")
    print(f"with closing_line:     {summary['with_closing_line']}")
    print(f"with model_prob_pick:  {summary['with_model_prob_pick']}")
    print(f"with opposite_odds:    {summary['with_opposite_odds']}")
    print(f"with confidence:       {summary['with_confidence']}")


def run(source_paths: List[str], *, dry_run: bool) -> int:
    rows = build_backfill_rows(source_paths)
    summary = summarize_rows(rows)
    _print_summary(summary)

    if dry_run:
        return 0

    ok = pick_ledger.sync_rows(rows)
    if not ok:
        logger.error("Pick ledger backfill sync failed")
    return 0 if ok else 1


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Backfill the durable pick_ledger table from a local "
                    "edge_score_results_history.json-shaped archive.",
    )
    parser.add_argument(
        "--source",
        action="append",
        dest="sources",
        help="Path to an edge_score_results_history.json-shaped file. "
             "Repeatable; later sources win on a (game_date, "
             "recommendation_key) conflict. Defaults to the local archive.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print the counts that would be written without syncing.",
    )
    args = parser.parse_args(argv)

    source_paths = args.sources or [DEFAULT_SOURCE]
    return run(source_paths, dry_run=args.dry_run)


if __name__ == "__main__":
    raise SystemExit(main())
