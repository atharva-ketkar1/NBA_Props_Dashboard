"""The durable pick ledger: one narrow row per published pick, upserted on
(game_date, recommendation_key).

Why this exists: the Signal Score publishes picks to Discord and grades them
the next day, but the only record of what it published is two rolling JSON
files on a disposable VM (edge_scores_history.json capped at 120 entries,
edge_score_results_history.json capped at 60), neither of which is in
Supabase or read by the frontend. Those files also hold a jsonb-per-date
shape that this table deliberately does not copy -- CLAUDE.md records that
`line_movements` used exactly that shape and took the database down on
2026-11-23 from the write cost of rewriting the whole TOASTed row on every
upsert. A pick here is a few scalar columns; a tick only ever touches the
rows it actually changed.

Separate module, not folded into edge_score.py -- that file is already
~9,300 lines, and this needed no scoring, no Discord formatting and no dedup
state, which is everything edge_score.py already has too much of.
"""

import hashlib
import json
import logging
import os
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from utils.supabase_client import get_supabase_client

logger = logging.getLogger(__name__)

PICK_LEDGER_TABLE = "pick_ledger"

SYNC_STATE_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "data",
    "current",
    "pick_ledger_sync_state.json",
)

IDENTITY_FIELDS = (
    "player_id", "player_name", "team", "opponent", "game_id",
    "stat_type", "pick", "sportsbook",
)

# Immutable once first recorded. `sync_rows` carries these forward from the
# first-seen row rather than trusting whatever a later tick happens to pass,
# so a resync that legitimately differs in closing/result fields can never
# also smuggle in a different published price for the same pick.
PUBLISHED_FIELDS = (
    "line", "odds", "opposite_odds", "edge_score", "confidence",
    "model_prob_pick", "market_prob_pick", "origin", "first_logged_at",
    "refresh_label",
)

CLOSING_FIELDS = ("closing_line", "closing_odds", "closing_opposite_odds")


def _safe_float(value: Any) -> Optional[float]:
    if value is None or value == "":
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number != number or number in (float("inf"), float("-inf")):
        return None
    return number


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def build_ledger_rows(
    recommendations: List[Dict[str, Any]],
    *,
    game_date: str,
    origin: str,
    refresh_label: str,
) -> List[Dict[str, Any]]:
    """One ledger row per recommendation. Pure, no I/O.

    `recommendations` are expected in the shape
    `edge_score._serialize_recommendation_for_results()` produces: published
    price under `line`/`odds`/`opposite_odds`, closing price already carried
    as `closing_line`/`closing_odds`/`closing_opposite_odds`, and -- once a
    pick has been graded -- `result_status`/`final_value`/`result_note`.

    `game_date`, `origin` and `refresh_label` come from the caller's own
    arguments rather than fields inside each recommendation, since those are
    not guaranteed to carry them consistently across call sites.
    """
    game_date = str(game_date or "").strip()
    if not game_date:
        return []
    origin = str(origin or "").strip()
    refresh_label = str(refresh_label or "").strip()

    rows = []
    for recommendation in recommendations or []:
        if not isinstance(recommendation, dict):
            continue
        recommendation_key = str(recommendation.get("recommendation_key") or "").strip()
        if not recommendation_key:
            continue

        result_status = str(recommendation.get("result_status") or "pending").strip() or "pending"
        is_graded = result_status != "pending"

        rows.append({
            "game_date": game_date,
            "recommendation_key": recommendation_key,
            "player_id": recommendation.get("player_id"),
            "player_name": recommendation.get("player_name"),
            "team": recommendation.get("team"),
            "opponent": recommendation.get("opponent"),
            "game_id": recommendation.get("game_id"),
            "stat_type": recommendation.get("stat_type"),
            "pick": recommendation.get("pick"),
            "sportsbook": recommendation.get("sportsbook"),
            "line": _safe_float(recommendation.get("line")),
            "odds": _safe_float(recommendation.get("odds")),
            "opposite_odds": _safe_float(recommendation.get("opposite_odds")),
            "edge_score": _safe_float(recommendation.get("edge_score")),
            "confidence": _safe_float(recommendation.get("confidence")),
            "model_prob_pick": _safe_float(recommendation.get("model_prob_pick")),
            "market_prob_pick": _safe_float(recommendation.get("market_prob_pick")),
            "origin": origin,
            "first_logged_at": recommendation.get("first_logged_at"),
            "refresh_label": refresh_label,
            "closing_line": _safe_float(recommendation.get("closing_line")),
            "closing_odds": _safe_float(recommendation.get("closing_odds")),
            "closing_opposite_odds": _safe_float(recommendation.get("closing_opposite_odds")),
            "result_status": result_status,
            "final_value": _safe_float(recommendation.get("final_value")),
            "result_note": recommendation.get("result_note"),
            "graded_at": _now_iso() if is_graded else None,
        })
    return rows


def _sync_state_key(row: Dict[str, Any]) -> str:
    return f"{row.get('game_date')}|{row.get('recommendation_key')}"


def _row_fingerprint(row: Dict[str, Any]) -> str:
    serialized = json.dumps(row, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha1(serialized.encode("utf-8")).hexdigest()


def _load_sync_state() -> Dict[str, Any]:
    if not os.path.exists(SYNC_STATE_PATH):
        return {}
    try:
        with open(SYNC_STATE_PATH, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except Exception as exc:
        logger.warning("Could not read pick ledger sync state: %s", exc)
        return {}


def _save_sync_state(state: Dict[str, Any]) -> None:
    os.makedirs(os.path.dirname(SYNC_STATE_PATH), exist_ok=True)
    temp_path = f"{SYNC_STATE_PATH}.tmp"
    with open(temp_path, "w", encoding="utf-8") as handle:
        json.dump(state, handle, indent=2, sort_keys=True)
    os.replace(temp_path, SYNC_STATE_PATH)


def _is_missing_relation_error(error: Exception, table_name: str) -> bool:
    message = str(error).lower()
    table_name = str(table_name).lower()
    return (
        ("relation" in message and "does not exist" in message and table_name in message)
        or ("could not find the table" in message and table_name in message)
        or ("schema cache" in message and table_name in message)
    )


def sync_rows(rows: List[Dict[str, Any]]) -> bool:
    """Upsert on (game_date, recommendation_key), change-only, publish-guarded.

    Tolerates a missing `pick_ledger` relation -- deploying this code before
    applying the migration must be safe -- by reporting success without
    persisting sync state, so the same rows are retried in full once the
    table exists. A genuine upsert failure is reported (returns False) but
    never raised: this must not be able to turn a scoring refresh into a
    failed run.
    """
    if not rows:
        return True

    state = _load_sync_state()
    next_state = dict(state)
    prepared_rows = []

    for row in rows:
        if not isinstance(row, dict):
            continue
        key = _sync_state_key(row)
        existing = state.get(key)

        guarded_row = dict(row)
        if isinstance(existing, dict) and isinstance(existing.get("published"), dict):
            # The published price is immutable once first recorded: carry the
            # first-seen values forward rather than whatever this call passed,
            # so a later tick can only ever change closing/result fields.
            guarded_row.update(existing["published"])

        fingerprint = _row_fingerprint(guarded_row)
        if isinstance(existing, dict) and existing.get("fingerprint") == fingerprint:
            continue

        prepared_rows.append(guarded_row)
        next_state[key] = {
            "fingerprint": fingerprint,
            "published": {field: guarded_row.get(field) for field in PUBLISHED_FIELDS},
        }

    if not prepared_rows:
        return True

    try:
        client = get_supabase_client()
    except Exception as exc:
        logger.warning("Supabase unavailable for pick ledger sync: %s", exc)
        return False

    all_chunks_ok = True
    for i in range(0, len(prepared_rows), 100):
        chunk = prepared_rows[i:i + 100]
        try:
            client.table(PICK_LEDGER_TABLE).upsert(
                chunk,
                on_conflict="game_date,recommendation_key",
            ).execute()
        except Exception as exc:
            if _is_missing_relation_error(exc, PICK_LEDGER_TABLE):
                logger.warning(
                    "pick_ledger sync skipped; table %s not found", PICK_LEDGER_TABLE,
                )
                return True
            logger.error("pick_ledger upsert failed for chunk %d-%d: %s", i, i + len(chunk), exc)
            all_chunks_ok = False

    if all_chunks_ok:
        try:
            _save_sync_state(next_state)
        except Exception as exc:
            logger.warning("Could not persist pick ledger sync state: %s", exc)
    return all_chunks_ok
