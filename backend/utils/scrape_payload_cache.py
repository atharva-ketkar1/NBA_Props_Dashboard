"""Shared helpers for scrapers that cache a JSON payload and archive it as a
fingerprinted snapshot series.

Only the two functions here are genuinely identical between
fetch_action_network_odds.py and fetch_nba_injury_report.py. Their freshness
checks and archive-writers diverge in load-bearing ways (Action Network's
`_is_existing_payload_fresh` has a query_dates coverage check and a
no-real-game_id guard that the injury-report version lacks) and stay in
each scraper rather than being merged here.
"""

import json
import hashlib
import logging
from pathlib import Path
from typing import Any, Dict, Optional, Sequence

logger = logging.getLogger(__name__)


def load_existing_payload(output_path: Path, *, source_label: str = "artifact") -> Optional[Dict[str, Any]]:
    if not output_path.exists():
        return None
    try:
        with output_path.open("r") as handle:
            payload = json.load(handle)
    except Exception as exc:
        logger.warning("Unable to load existing %s %s: %s", source_label, output_path, exc)
        return None
    return payload if isinstance(payload, dict) else None


def games_fingerprint(games: Sequence[Dict[str, Any]]) -> str:
    serialized = json.dumps(games or [], sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha1(serialized.encode("utf-8")).hexdigest()
