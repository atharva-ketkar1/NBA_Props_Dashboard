"""
upsert_props.py
Loads raw DK/FD CSVs + season stats, resolves player IDs via PlayerMatcher,
and batch-upserts into the player_props table.

Called by:
  - run_pipeline.py  (after the daily aggregation)
  - cron_line_movement.py  (after each intraday scrape)
  - cron_closing_lines.py  (after each closing-line capture)

All callers pass file paths explicitly — no hardcoded paths, no shared
constants imported from run_pipeline.py.
"""

import os
import hashlib
import json
import logging
import math
import re
import unicodedata
import pandas as pd
from datetime import datetime
from zoneinfo import ZoneInfo

from utils.logging_utils import log_status
from utils.odds_csv import parse_team_options
from utils.player_matcher import PlayerMatcher
from utils.pregame_props import has_game_started
from utils.prop_date_resolver import load_schedule_rows, resolve_prop_game_date
from utils.prop_types import PROP_MAP
from utils.supabase_client import get_supabase_client

logger = logging.getLogger(__name__)

ET_ZONE = ZoneInfo("America/New_York")
PP_ARCHIVE_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "data",
    "archive",
    "prizepicks",
)
SYNC_STATE_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "data",
    "current",
    "player_props_sync_state.json",
)

PP_LABEL_PROP_MAP = {
    "3PTM": "threes",
    "3-PT MADE": "threes",
    "ASSISTS": "assists",
    "BLKS+STLS": "stocks",
    "BLOCKED SHOTS": "blocks",
    "BLOCKS": "blocks",
    "FANTASY SCORE": "fantasy",
    "FG ATTEMPTED": "fga",
    "FIELD GOAL ATTEMPTS": "fga",
    "FTA": "fta",
    "FREE THROW ATTEMPTS": "fta",
    "PERSONAL FOULS": "fouls",
    "POINTS": "points",
    "PRA": "pra",
    "PTS+ASTS": "pa",
    "PTS+REBS": "pr",
    "PTS+REBS+ASTS": "pra",
    "RA": "ra",
    "REBOUNDS": "rebounds",
    "REBS+ASTS": "ra",
    "STEALS": "steals",
    "STEALS+BLOCKS": "stocks",
    "TURNOVERS": "turnovers",
}


def _load_sync_state():
    if not os.path.exists(SYNC_STATE_PATH):
        return {}
    try:
        with open(SYNC_STATE_PATH, "r") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception as exc:
        logger.warning("Could not read player_props sync state: %s", exc)
        return {}


def _save_sync_state(state):
    os.makedirs(os.path.dirname(SYNC_STATE_PATH), exist_ok=True)
    temp_path = f"{SYNC_STATE_PATH}.tmp"
    with open(temp_path, "w") as f:
        json.dump(state, f, indent=2, sort_keys=True)
    os.replace(temp_path, SYNC_STATE_PATH)


def _row_sync_key(row):
    return "|".join(
        [
            str(row.get("player_id", "")),
            str(row.get("stat_type", "")),
            str(row.get("sportsbook", "")),
            str(row.get("game_date", "")),
        ]
    )


def _parse_sync_key(sync_key):
    parts = str(sync_key or "").split("|")
    if len(parts) != 4:
        return None
    player_id, stat_type, sportsbook, game_date = parts
    return {
        "player_id": player_id,
        "stat_type": stat_type,
        "sportsbook": sportsbook,
        "game_date": game_date,
    }


def _parse_env_int(name, fallback, minimum=0):
    raw_value = os.getenv(name, str(fallback))
    try:
        parsed = int(raw_value)
    except (TypeError, ValueError):
        parsed = fallback
    return max(minimum, parsed)


# How many American-odds points of jitter to absorb before a row counts as
# "changed" for sync purposes. `upsert_market_history._line_fingerprint`
# drops odds from its comparison entirely, reasoning that juice jitters a
# cent or two on most ticks and nobody reads a sparkline closely enough to
# notice -106 becoming -104. This table can't do that -- it's the live board
# the frontend reads directly, not an archival series where odds "ride
# along" on kept entries -- so a real market move still has to land
# immediately. Rounding to the nearest N points only absorbs sub-N noise;
# measured against pg_stat_statements on 2026-12-23, player_props was the
# single largest disk-I/O-dirtying query in the project (~260k dirtied
# blocks), almost double the already-delta-encoded line_movements, because
# this fingerprint compared odds exactly and rewrote the row on every tick.
ODDS_JITTER_QUANTIZE_CENTS = _parse_env_int("PLAYER_PROPS_ODDS_QUANTIZE_CENTS", 5)


def _quantize_odds(value, bucket):
    if value is None or not bucket:
        return value
    return int(round(value / bucket)) * bucket


def _row_fingerprint(row):
    over_odds = _normalize_int(row.get("over_odds"))
    under_odds = _normalize_int(row.get("under_odds"))
    implied = _normalize_float(row.get("implied"), default=0.0)
    payload = {
        "line": _normalize_float(row.get("line")),
        "over_odds": _quantize_odds(over_odds, ODDS_JITTER_QUANTIZE_CENTS),
        "under_odds": _quantize_odds(under_odds, ODDS_JITTER_QUANTIZE_CENTS),
        # implied is derived from the odds pair, so it drifts by the same
        # sub-N noise; round to the nearest percentage point to match.
        "implied": None if implied is None else round(implied, 2),
    }
    serialized = json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha1(serialized.encode("utf-8")).hexdigest()


def _is_missing(value):
    if value is None:
        return True
    if isinstance(value, str) and not value.strip():
        return True
    try:
        return bool(pd.isna(value))
    except Exception:
        return False


def _normalize_float(value, default=None):
    if _is_missing(value):
        return default
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(number):
        return default
    return number


def _normalize_int(value, default=None):
    number = _normalize_float(value, default=None)
    if number is None:
        return default
    return int(number)


def _build_schedule_lookup(schedule_rows):
    lookup = {}
    for game in schedule_rows or []:
        game_date = str(game.get("game_date") or "").strip()
        if not game_date:
            continue
        for team_key in ("home_team_tricode", "away_team_tricode"):
            team = str(game.get(team_key) or "").strip()
            if team:
                lookup[(team, game_date)] = game
    return lookup


def _is_live_or_final_schedule_game(game):
    return has_game_started(game)


def _normalize_pp_prop_type_from_label(prop_label):
    if not isinstance(prop_label, str):
        return ""
    cleaned = unicodedata.normalize("NFKD", prop_label).encode("ASCII", "ignore").decode("utf-8")
    cleaned = re.sub(r"\s+", " ", cleaned).upper().strip()
    return PP_LABEL_PROP_MAP.get(cleaned, "")


def _choose_best_pp_candidate(candidates):
    if not candidates:
        return None
    if len(candidates) == 1:
        return candidates[0]

    candidate_lines = [(_normalize_float(candidate.get("line")), candidate) for candidate in candidates]
    candidate_lines = [(line, candidate) for line, candidate in candidate_lines if line is not None]
    if not candidate_lines:
        return None

    unique_lines = {}
    for line, candidate in candidate_lines:
        unique_lines.setdefault(line, candidate)
    if len(unique_lines) == 1:
        return next(iter(unique_lines.values()))
    return None


def _load_archived_live_prizepicks_rows(schedule_rows):
    live_games_by_date = {}
    for game in schedule_rows or []:
        if not _is_live_or_final_schedule_game(game):
            continue
        game_date = str(game.get("game_date") or "").strip()
        game_id = str(game.get("game_id") or "").strip()
        if not game_date or not game_id:
            continue
        live_games_by_date.setdefault(game_date, set()).add(game_id)

    archived_rows = []
    loaded_dates = 0
    for game_date, allowed_game_ids in live_games_by_date.items():
        archive_path = os.path.join(PP_ARCHIVE_DIR, f"{game_date}.json")
        if not os.path.exists(archive_path):
            continue

        try:
            with open(archive_path, "r") as handle:
                archive_data = json.load(handle)
        except Exception as exc:
            logger.warning("Could not read PrizePicks archive %s: %s", archive_path, exc)
            continue

        if not isinstance(archive_data, dict):
            continue

        loaded_dates += 1
        for player_key, record in archive_data.items():
            if not isinstance(record, dict):
                continue

            archived_game_id = str(record.get("game_id") or "").strip()
            if archived_game_id not in allowed_game_ids:
                continue

            props = record.get("props")
            if not isinstance(props, dict):
                continue

            for stat_key, book_map in props.items():
                if not isinstance(book_map, dict):
                    continue

                pp_line = book_map.get("pp")
                if not isinstance(pp_line, dict):
                    continue

                line = _normalize_float(pp_line.get("line"))
                if line is None:
                    continue

                try:
                    player_id = int(player_key)
                except (TypeError, ValueError):
                    player_id = player_key

                archived_rows.append({
                    "player_id": player_id,
                    "stat_type": str(stat_key or "").strip().upper(),
                    "sportsbook": "pp",
                    "line": line,
                    "over_odds": _normalize_int(pp_line.get("over")),
                    "under_odds": _normalize_int(pp_line.get("under")),
                    "implied": 0.0,
                    "game_date": game_date,
                })

    return archived_rows, loaded_dates


def run_odds_update(
    dk_path: str,
    fd_path: str,
    stats_path: str,
    game_date: str = None,
    pp_path: str = None,
):
    """
    Load raw sportsbook CSV files and season stats, resolve player IDs via
    PlayerMatcher, then batch-upsert into the player_props table.

    Parameters
    ----------
    dk_path : str
        Absolute or relative path to draftkings.csv
    fd_path : str
        Absolute or relative path to fanduel.csv
    pp_path : str, optional
        Absolute or relative path to prizepicks.csv
    stats_path : str
        Absolute or relative path to season_stats.csv
        (needed to build the PlayerMatcher roster)
    game_date : str, optional
        ISO date string 'YYYY-MM-DD'. Defaults to today.
    """
    if game_date is None:
        game_date = datetime.now(ET_ZONE).date().isoformat()

    def normalize_row_game_date(raw_value):
        if not raw_value:
            return game_date
        if isinstance(raw_value, str):
            stripped = raw_value.strip()
            if len(stripped) >= 10 and stripped[4] == "-" and stripped[7] == "-":
                if len(stripped) == 10:
                    return stripped
                try:
                    dt = datetime.fromisoformat(stripped.replace("Z", "+00:00"))
                    return dt.astimezone(ET_ZONE).strftime("%Y-%m-%d")
                except ValueError:
                    return stripped[:10]
        return game_date

    # --- Load CSVs ---
    try:
        df_stats = pd.read_csv(stats_path)
    except Exception as e:
        logger.error("Failed to load season_stats: %s", e)
        return False

    df_dk = pd.DataFrame()
    df_fd = pd.DataFrame()
    df_pp = pd.DataFrame()

    try:
        df_dk = pd.read_csv(dk_path)
    except pd.errors.EmptyDataError:
        df_dk = pd.DataFrame()
    except Exception as e:
        logger.warning("Failed to load DraftKings CSV (%s): %s", dk_path, e)

    try:
        df_fd = pd.read_csv(fd_path)
    except pd.errors.EmptyDataError:
        df_fd = pd.DataFrame()
    except Exception as e:
        logger.warning("Failed to load FanDuel CSV (%s): %s", fd_path, e)

    if pp_path:
        try:
            df_pp = pd.read_csv(pp_path)
        except pd.errors.EmptyDataError:
            df_pp = pd.DataFrame()
        except Exception as e:
            logger.warning("Failed to load PrizePicks CSV (%s): %s", pp_path, e)

    # --- Build PlayerMatcher from season stats + the league-wide roster ---
    # season_stats only contains players with GP > 0, so at the start of a season
    # it cannot cover the upcoming slate (measured 2026-10-20: 41 stats players vs
    # 147 DraftKings players, zero overlap -> every prop unresolved). The player
    # index is GP-independent, so union the two. Season-stats records go FIRST so
    # they win on duplicates: they carry the live team, which is more current than
    # the roster endpoint for anyone recently traded.
    stats_records = df_stats[['PLAYER_ID', 'PLAYER_NAME', 'TEAM_ABBREVIATION']].to_dict('records')
    roster_records = []
    try:
        from utils.player_index import get_player_index
        known_pids = {int(r['PLAYER_ID']) for r in stats_records if r.get('PLAYER_ID') is not None}
        roster_records = [
            r for r in get_player_index()
            if int(r['PLAYER_ID']) not in known_pids
        ]
        if roster_records:
            log_status(logger, "INFO", "Extended matcher roster with league player index",
                       stats_players=len(stats_records), index_players=len(roster_records))
    except Exception as exc:
        logger.warning("Player index unavailable, matching on season stats only: %s", exc)

    matcher = PlayerMatcher(stats_records + roster_records)
    team_by_pid = {
        int(row['PLAYER_ID']): str(row.get('TEAM_ABBREVIATION', '') or '').strip()
        for _, row in df_stats.iterrows()
    }
    schedule_rows = load_schedule_rows(os.path.join(os.path.dirname(__file__), '..', 'data', 'current'))
    schedule_lookup = _build_schedule_lookup(schedule_rows)
    # PrizePicks is paused (cookie not refreshed) — skip loading archived PrizePicks
    # rows entirely so no "pp" rows enter `rows` below, which in turn means no pp
    # upserts and no stale-pp deletes (both are wasted Supabase I/O while paused).
    from scrapers import fetch_odds_prizepicks as prizepicks
    if prizepicks.prizepicks_enabled():
        archived_pp_rows, archived_pp_dates = _load_archived_live_prizepicks_rows(schedule_rows)
    else:
        archived_pp_rows, archived_pp_dates = [], 0

    if df_dk.empty and df_fd.empty and df_pp.empty and not archived_pp_rows:
        # Both books can legitimately have nothing posted yet this early relative to
        # tip (DK's board answers every category with zero props, FD's early-stop
        # heuristic sees no props on the games it checked) -- that's an absence of
        # upstream data, not a failed sync, and the next intraday refresh picks it up
        # once lines are posted. Treating it as a sync failure burned the daily
        # pipeline's whole MAX_PIPELINE_FAILURES_PER_DAY retry budget on 2026-12-09
        # chasing a 6-7am run that no amount of retrying would fix, and kept
        # job:pipeline / sync:supabase_props "broken" for the rest of the day.
        logger.warning("All sportsbook CSVs are empty — nothing to upsert.")
        return True

    # --- Build upsert rows ---
    rows = []
    resolved_from_schedule = 0
    unresolved_missing_dates = 0
    skipped_missing_line = 0
    skipped_live_game = 0
    corrected_pp_prop_type = 0
    for df, book in [(df_dk, 'dk'), (df_fd, 'fd'), (df_pp, 'pp')]:
        if df.empty:
            continue
        for _, row in df.iterrows():
            # The matchup's two clubs, for rows the book left without a team.
            team_opts = parse_team_options(row.get('team_options'))

            pid = matcher.match_player(
                row.get('player', ''),
                row.get('team', 'UNK'),
                team_opts
            )
            if not pid:
                continue

            canonical_team = team_by_pid.get(int(pid), row.get('team', 'UNK'))
            resolved_game_date, date_source = resolve_prop_game_date(
                row.get('game_date'),
                canonical_team=canonical_team,
                game_label=row.get('game', ''),
                schedule_rows=schedule_rows,
            )
            if date_source.startswith('schedule'):
                resolved_from_schedule += 1
            elif not resolved_game_date:
                unresolved_missing_dates += 1

            schedule_game = schedule_lookup.get((canonical_team, normalize_row_game_date(resolved_game_date)))
            if _is_live_or_final_schedule_game(schedule_game):
                skipped_live_game += 1
                continue

            raw_prop = str(row.get('prop_type', '') or '').strip()
            if book == 'pp':
                normalized_from_label = _normalize_pp_prop_type_from_label(row.get('prop_label'))
                if normalized_from_label and normalized_from_label != raw_prop:
                    raw_prop = normalized_from_label
                    corrected_pp_prop_type += 1
            stat_key = PROP_MAP.get(raw_prop, raw_prop).upper()
            line = _normalize_float(row.get('line'))
            if line is None:
                skipped_missing_line += 1
                continue

            rows.append({
                'player_id':  pid,
                'stat_type':  stat_key,
                'sportsbook': book,
                'line':       line,
                'over_odds':  _normalize_int(row.get('over_odds')),
                'under_odds': _normalize_int(row.get('under_odds')),
                'implied':    _normalize_float(row.get('implied_prob'), default=0.0),
                'game_date':  normalize_row_game_date(resolved_game_date),
            })

    if archived_pp_rows:
        rows.extend(archived_pp_rows)
        log_status(
            logger,
            "INFO",
            "Loaded archived PrizePicks pregame rows for live/final games",
            rows=len(archived_pp_rows),
            dates=archived_pp_dates,
        )

    if rows:
        deduped_rows = {}
        grouped_rows = {}
        for row in rows:
            grouped_rows.setdefault(_row_sync_key(row), []).append(row)

        resolved_pp_duplicates = 0
        skipped_pp_duplicate_candidates = 0
        for sync_key, candidate_rows in grouped_rows.items():
            if len(candidate_rows) == 1:
                deduped_rows[sync_key] = candidate_rows[0]
                continue

            if all(str(candidate.get("sportsbook") or "").strip().lower() == "pp" for candidate in candidate_rows):
                chosen_row = _choose_best_pp_candidate(candidate_rows)
                if chosen_row is not None:
                    deduped_rows[sync_key] = chosen_row
                    resolved_pp_duplicates += 1
                skipped_pp_duplicate_candidates += len(candidate_rows) - 1
                continue

            deduped_rows[sync_key] = candidate_rows[-1]

        rows = list(deduped_rows.values())

        if resolved_pp_duplicates:
            log_status(
                logger,
                "INFO",
                "Collapsed identical PrizePicks duplicate candidates before upsert",
                groups=resolved_pp_duplicates,
                rows=skipped_pp_duplicate_candidates,
            )
        elif skipped_pp_duplicate_candidates:
            log_status(
                logger,
                "WARN",
                "Skipped conflicting PrizePicks duplicate candidates before upsert",
                rows=skipped_pp_duplicate_candidates,
            )

    if not rows:
        logger.warning("No rows resolved — check matcher and CSV column names.")
        return False

    if resolved_from_schedule:
        log_status(logger, "INFO", "Resolved prop rows via schedule fallback", rows=resolved_from_schedule)
    if unresolved_missing_dates:
        log_status(
            logger,
            "WARN",
            "Prop rows fell back to the run date",
            rows=unresolved_missing_dates,
        )
    if skipped_missing_line:
        log_status(
            logger,
            "WARN",
            "Skipped prop rows missing a usable line",
            rows=skipped_missing_line,
        )
    if skipped_live_game:
        log_status(
            logger,
            "SKIP",
            "Skipped live/final player prop rows",
            rows=skipped_live_game,
        )
    if corrected_pp_prop_type:
        log_status(
            logger,
            "INFO",
            "Corrected PrizePicks prop types from prop labels",
            rows=corrected_pp_prop_type,
        )

    sync_state = _load_sync_state()
    next_sync_state = {}
    changed_rows = []
    for row in rows:
        sync_key = _row_sync_key(row)
        fingerprint = _row_fingerprint(row)
        next_sync_state[sync_key] = fingerprint
        if sync_state.get(sync_key) != fingerprint:
            changed_rows.append(row)

    active_pp_dates = {
        str(row.get("game_date") or "")
        for row in rows
        if str(row.get("sportsbook") or "").strip().lower() == "pp"
    }
    stale_pp_rows = []
    if active_pp_dates:
        for sync_key in sync_state:
            parsed_key = _parse_sync_key(sync_key)
            if not parsed_key:
                continue
            if parsed_key["sportsbook"] != "pp":
                continue
            if parsed_key["game_date"] not in active_pp_dates:
                continue
            if sync_key in next_sync_state:
                continue
            stale_pp_rows.append(parsed_key)

    if not changed_rows and not stale_pp_rows:
        log_status(logger, "SKIP", "player_props sync unchanged", date=game_date, rows=len(rows))
        try:
            _save_sync_state(next_sync_state)
        except Exception as exc:
            logger.warning("Could not persist player_props sync state: %s", exc)
        return True

    log_status(
        logger,
        "RUN",
        "player_props sync",
        changed=len(changed_rows),
        stale_pp=len(stale_pp_rows),
        prepared=len(rows),
        date=game_date,
    )

    # --- Batch upsert in chunks of 100 to avoid request size limits ---
    sb = get_supabase_client()
    all_chunks_ok = True
    for i in range(0, len(changed_rows), 100):
        chunk = changed_rows[i:i + 100]
        try:
            sb.table('player_props').upsert(
                chunk,
                on_conflict='player_id,stat_type,sportsbook,game_date'
            ).execute()
        except Exception as e:
            logger.error("Upsert failed for chunk %d-%d: %s", i, i + len(chunk), e)
            all_chunks_ok = False

    # --- Batch stale-row deletes by (stat_type, sportsbook, game_date) so each
    # distinct group is a single `IN (...)` request instead of one request per row ---
    stale_groups = {}
    for stale_row in stale_pp_rows:
        group_key = (stale_row['stat_type'], stale_row['sportsbook'], stale_row['game_date'])
        stale_groups.setdefault(group_key, []).append(stale_row['player_id'])

    for (stat_type, sportsbook, game_date), player_ids in stale_groups.items():
        for i in range(0, len(player_ids), 100):
            id_chunk = player_ids[i:i + 100]
            try:
                sb.table('player_props').delete().in_('player_id', id_chunk).eq(
                    'stat_type', stat_type
                ).eq('sportsbook', sportsbook).eq('game_date', game_date).execute()
            except Exception as e:
                logger.error(
                    "Delete failed for stale PrizePicks rows %s/%s/%s (%d ids): %s",
                    stat_type,
                    sportsbook,
                    game_date,
                    len(id_chunk),
                    e,
                )
                all_chunks_ok = False

    if all_chunks_ok:
        try:
            _save_sync_state(next_sync_state)
        except Exception as exc:
            logger.warning("Could not persist player_props sync state: %s", exc)
        log_status(
            logger,
            "OK",
            "player_props sync complete",
            changed=len(changed_rows),
            stale_pp_removed=len(stale_pp_rows),
            prepared=len(rows),
            date=game_date,
        )
    return all_chunks_ok


if __name__ == "__main__":
    # Quick smoke test — run from the backend/ directory with env vars set
    BASE = os.path.join(os.path.dirname(__file__), '..', 'data', 'current')
    run_odds_update(
        dk_path=os.path.join(BASE, 'draftkings.csv'),
        fd_path=os.path.join(BASE, 'fanduel.csv'),
        stats_path=os.path.join(BASE, 'season_stats.csv'),
    )
