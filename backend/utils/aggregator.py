import pandas as pd
import json
import os
import numpy as np
import gc
import hashlib
import logging
import time
from collections import Counter
from datetime import datetime
from zoneinfo import ZoneInfo
from utils.logging_utils import log_status
from utils.odds_csv import parse_team_options
from utils.player_matcher import PlayerMatcher
from utils.prop_date_resolver import resolve_prop_game_date
from utils.pregame_props import is_pregame_schedule_game, is_prop_pregame_by_time
from utils.prop_types import PROP_MAP
from utils.team_names import ABBR_TO_FULL as _ABBR_TO_FULL, TEAM_FULL_NAMES as _TEAM_FULL_NAMES

logger = logging.getLogger(__name__)
UNDATED_PROP_KEY = '__undated__'

# Per-player season-average stat keys attached to each DNP entry in a game
# log's `dnps` list, so the hover tooltip can show "what they average" for
# whichever stat is selected. Shared with scripts/build_season_archive.py,
# which attaches the same shape to archived (past-season) game logs.
DNP_STAT_KEYS = [
    'PTS', 'AST', 'REB', 'FG3M', 'STL', 'BLK', 'TOV',
    'PTS+REB+AST', 'PTS+REB', 'PTS+AST', 'REB+AST', 'STL+BLK',
    '1Q_PTS', '1Q_AST', '1Q_REB', '1H_PTS',
]


PLAYERS_SYNC_STATE_PATH = os.path.join(
    os.path.dirname(__file__), '..', 'data', 'current', 'players_upsert_sync_state.json'
)


def _load_players_sync_state() -> dict:
    try:
        with open(PLAYERS_SYNC_STATE_PATH, 'r') as f:
            return json.load(f)
    except Exception:
        return {}


def _save_players_sync_state(state: dict):
    try:
        os.makedirs(os.path.dirname(PLAYERS_SYNC_STATE_PATH), exist_ok=True)
        tmp_path = PLAYERS_SYNC_STATE_PATH + '.tmp'
        with open(tmp_path, 'w') as f:
            json.dump(state, f)
        os.replace(tmp_path, PLAYERS_SYNC_STATE_PATH)
    except Exception as e:
        logger.warning("Could not persist players sync state: %s", e)


def _row_fingerprint(row: dict) -> str:
    """Hash of a players row's mutable payload (everything but 'id')."""
    payload = {k: v for k, v in row.items() if k != 'id'}
    serialized = json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha1(serialized.encode('utf-8')).hexdigest()


def _is_retryable_players_upsert_error(error) -> bool:
    message = str(error).lower()
    return (
        "statement timeout" in message
        or "canceling statement due to statement timeout" in message
        or "timed out" in message
        or "connection" in message
        or "temporarily unavailable" in message
        or "429" in message
        or "57014" in message
    )

# ==========================================
# DB HELPERS
# ==========================================

def _opponents_from_log(game_log):
    """Distinct opponent tricodes from a player's game log.

    MATCHUP is 'HOU vs. PHX' or 'HOU @ PHX', so the opponent is the last token
    either way. Sorted for a stable fingerprint: this field feeds
    `_row_fingerprint`, and an unstable ordering would make every player look
    changed on every run and defeat the skip-unchanged-rows optimisation.
    """
    opponents = set()
    for game in game_log or []:
        matchup = str((game or {}).get("MATCHUP") or "").strip()
        if not matchup:
            continue
        token = matchup.split()[-1].strip().upper()
        if token and token.isalpha() and len(token) <= 4:
            opponents.add(token)
    return sorted(opponents)


# Columns added after the table shipped; see the guard below for why that matters.
MEASUREMENT_COLUMNS = ("height_inches", "weight_lbs", "opponents_played")


def _without_measurements(chunk):
    return [
        {k: v for k, v in row.items() if k not in MEASUREMENT_COLUMNS}
        for row in chunk
    ]


def _is_missing_measurement_column(error):
    """True when PostgREST rejected the write for an unknown measurement column.

    PostgREST answers an unknown column with an error, not by ignoring it, so
    this has to be detected rather than hoped away.
    """
    message = str(error).lower()
    if not any(column in message for column in MEASUREMENT_COLUMNS):
        return False
    return (
        ("column" in message and "does not exist" in message)
        or "could not find the" in message
        or "schema cache" in message
    )


def _opt_number(value):
    """Native float, or None for NaN/missing.

    A left-merge leaves NaN for players absent from the index response, and NaN
    is not valid JSON -- it serialises to the bare token `NaN`, which
    `JSON.parse` rejects outright. None is the honest representation of "not
    listed" and survives the trip to both master_feed.json and Supabase.
    """
    if value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return None if number != number else number  # NaN is the only x != x


def _safe_json(obj):
    """
    Recursively cast numpy scalar types to native Python types.
    Supabase rejects np.float64 / np.int64 values in JSONB columns.
    """
    if isinstance(obj, dict):
        return {k: _safe_json(v) for k, v in obj.items()}
    elif isinstance(obj, list):
        return [_safe_json(i) for i in obj]
    elif isinstance(obj, np.integer):
        return int(obj)
    elif isinstance(obj, np.floating):
        if not np.isfinite(obj):
            return None
        return float(obj)
    elif isinstance(obj, float):
        if not np.isfinite(obj):
            return None
        return obj
    elif isinstance(obj, np.bool_):
        return bool(obj)
    return obj


def upsert_players_to_db(master_data: dict):
    """
    Bulk-upsert player base data into the Supabase `players` table.
    master_data is keyed by player_id (int) — iterate .values().
    Props are NOT written here; they go through upsert_props.py.
    Wrapped in try/except: DB failure never blocks local JSON save.
    """
    try:
        from utils.supabase_client import get_supabase_client
        sb = get_supabase_client()
    except Exception as e:
        logger.warning("Supabase client unavailable, skipping DB upsert: %s", e)
        return

    def _as_smallint(value):
        # `players.height_inches`/`weight_lbs` are smallint, but `_opt_number`
        # hands back a native float (e.g. 81.0). PostgREST binds upsert params
        # in text format, and smallint's input parser rejects any text with a
        # decimal point -- '81.0'::smallint fails even though the numeric
        # literal 81.0::smallint would round fine -- so a float here fails the
        # whole row, not just this column.
        return None if value is None else int(round(value))

    rows = []
    for data in master_data.values():  # .values() — master_data is keyed by player_id
        rows.append({
            'id':                          data['id'],
            'name':                        data['name'],
            'team':                        data['team'],
            'position':                    data.get('position'),
            'height_inches':               _as_smallint(data.get('height_inches')),
            'weight_lbs':                  _as_smallint(data.get('weight_lbs')),
            'opponents_played':            data.get('opponents_played') or [],
            'stats':                       _safe_json(data.get('stats', {})),
            'game_log':                    _safe_json(data.get('game_log', [])),
            'shooting_zones':              _safe_json(data.get('shooting_zones')),
            'assist_zones':                _safe_json(data.get('assist_zones')),
            'opp_def_zones':               _safe_json(data.get('opp_def_zones')),
            'opp_def_zones_positional':    _safe_json(data.get('opp_def_zones_positional')),
            'opp_assist_zones':            _safe_json(data.get('opp_assist_zones')),
            'opp_assist_zones_positional': _safe_json(data.get('opp_assist_zones_positional')),
            'shot_type_analysis':          _safe_json(data.get('shot_type_analysis')),
            'play_type_analysis':          data.get('play_type_analysis', []),  # already a list
        })

    # Skip rows whose payload hasn't changed since the last successful upsert —
    # this table carries wide JSONB columns (game_log, shooting/assist zones, etc.)
    # and rewriting all ~450+ players every run burns Supabase disk-I/O credits
    # for players whose underlying data didn't move that day.
    sync_state = _load_players_sync_state()
    next_sync_state = {}
    changed_rows = []
    for row in rows:
        key = str(row['id'])
        fingerprint = _row_fingerprint(row)
        next_sync_state[key] = fingerprint
        if sync_state.get(key) != fingerprint:
            changed_rows.append(row)

    skipped = len(rows) - len(changed_rows)
    logger.info(
        "Upserting %d/%d players to Supabase (%d unchanged, skipped)...",
        len(changed_rows), len(rows), skipped,
    )

    if not changed_rows:
        _save_players_sync_state(next_sync_state)
        logger.info("✅ players upsert skipped — no changes.")
        return

    # Batch in smaller chunks to stay within PostgREST request size and timeout limits.
    # Track which ids actually made it to the DB so a failed chunk gets retried
    # (not silently marked "synced") on the next run.
    chunk_size = 25
    failed_ids = set()
    # Set once if the measurement columns turn out not to exist yet, so the
    # remaining chunks skip straight to the lean payload instead of each
    # burning a failed round trip to learn the same thing.
    drop_measurements = False
    for i in range(0, len(changed_rows), chunk_size):
        chunk = changed_rows[i:i + chunk_size]
        last_error = None
        for attempt in range(1, 4):
            try:
                payload = _without_measurements(chunk) if drop_measurements else chunk
                sb.table('players').upsert(payload).execute()
                last_error = None
                break
            except Exception as e:
                last_error = e
                # Deploying before applying 20261124_player_measurements.sql
                # would otherwise fail EVERY chunk on EVERY run, which stops the
                # players table syncing altogether -- a much worse outcome than
                # losing height and weight. Strip them and carry on.
                if not drop_measurements and _is_missing_measurement_column(e):
                    drop_measurements = True
                    logger.warning(
                        "players.height_inches/weight_lbs not present; upserting "
                        "without them. Apply supabase/migrations/"
                        "20261124_player_measurements.sql to store player size.")
                    continue
                if attempt >= 3 or not _is_retryable_players_upsert_error(e):
                    break
                time.sleep(1.5 * attempt)
        if last_error is not None:
            failed_ids.update(str(row['id']) for row in chunk)
            logger.error("players upsert failed for chunk %d–%d: %s", i, i + chunk_size, last_error)

    if failed_ids:
        for key in failed_ids:
            next_sync_state.pop(key, None)
        logger.warning("%d players failed to upsert — will retry next run.", len(failed_ids))

    # Unchanged rows from this run still belong in the persisted state (merged
    # onto whatever succeeded), so the next run's comparison stays correct.
    merged_state = dict(sync_state)
    merged_state.update(next_sync_state)
    for key in failed_ids:
        merged_state.pop(key, None)
    _save_players_sync_state(merged_state)

    logger.info("✅ players upsert complete (%d/%d rows).", len(changed_rows) - len(failed_ids), len(rows))

# ==========================================
# 1. CONFIGURATION MAPPINGS
# ==========================================
# PROP_MAP (betting prop -> internal column name) now lives in utils/prop_types.py,
# shared with the closing-line cron and the props upsert.

# The explicit list of stats to send to the Frontend
DISPLAY_STATS = [
    # Basic
    'PLAYER_ID', 'TEAM_ABBREVIATION', 'MIN', 'GP',
    # Scoring
    'PTS', 'FGM', 'FGA', 'FG_PCT', 'FG3M', 'FG3A', 'FG3_PCT', 'FTM', 'FTA', 'FT_PCT', 'PLUS_MINUS',
    # Traditional
    'REB', 'OREB', 'DREB', 'AST', 'TOV', 'STL', 'BLK', 'PF',
    # Advanced / Calculated
    'POTENTIAL_AST', 'DRIVES', 'DRIVE_PTS', 'REB_CHANCES', 
    'PTS+REB+AST', 'PTS+REB', 'PTS+AST', 'REB+AST', 'STL+BLK', 'USG_PCT'
]

# The "Play Types" pills in the frontend's Opp Rankings tab (FiltersPanel.tsx) --
# everything except DPT (the player's own top play type, handled separately via
# dpt_key_raw) and the types the UI doesn't surface (Free Throws, Cut, Misc).
# Keys here are what ride on each game_log item's `opp_ranks`, matching the
# `filterId` strings `filterOverlays.ts` binds to.
PLAY_TYPE_OPP_RANK_KEYS = {
    'transition': 'transition',
    'pnr_ball_handler': 'pickAndRollBallHandler',
    'isolation': 'isolation',
    'spot_up': 'spotUp',
    'off_screen': 'offScreen',
    'post_up': 'postUp',
    'handoff': 'handoff',
    'pnr_roll_man': 'pickAndRollRollMan',
    'putback': 'putback',
}

# ==========================================
# 2. HELPER FUNCTIONS
# ==========================================
def safe_float(x):
    """Converts to float safely, handling errors."""
    try:
        number = float(x)
    except:
        return 0.0
    if not np.isfinite(number):
        return 0.0
    return number


def safe_prop_number(value, *, default=None, as_int=False):
    if value is None:
        return default
    try:
        if pd.isna(value):
            return default
    except Exception:
        pass
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    if not np.isfinite(number):
        return default
    if as_int:
        return int(number)
    return number

# DraftKings' Action Network book_id, used as the canonical book for the closing
# game-level spread/total overlays -- same book treated as primary everywhere else
# in this app (draftkings.csv is the primary odds source). Falls back to whatever
# book is present when DK didn't post that market.
CLOSING_MARKETS_BOOK_ID = '15'

# PostgREST caps a single response at the project's configured row limit --
# measured at 5000 here -- with no error when a response is truncated, so an
# unpaginated `.execute()` on a table past that size silently returns an
# arbitrary subset rather than failing loudly. historical_player_props crossed
# that line this season (16k+ PTS rows), which is what made CL Pts read as
# "missing" for most players even though every one of their closing lines was
# actually in the table -- the query just never reached them. 1000 stays well
# under the cap regardless of how a given project has it configured.
_SUPABASE_PAGE_SIZE = 1000


def _fetch_all_rows(build_query) -> list:
    """Collect every row from a Supabase query, paging past PGRST's row cap.

    `build_query` is called fresh each page (rather than reusing one query
    object across `.range()` calls) because chaining `.range()` onto an
    already-executed postgrest builder is not guaranteed to behave like a new
    request.
    """
    rows: list = []
    start = 0
    while True:
        page = (build_query().range(start, start + _SUPABASE_PAGE_SIZE - 1).execute().data or [])
        rows.extend(page)
        if len(page) < _SUPABASE_PAGE_SIZE:
            return rows
        start += _SUPABASE_PAGE_SIZE


def _load_closing_game_markets() -> dict:
    """game_id -> {'markets', 'home_team_tricode', 'away_team_tricode'} from the
    Supabase `game_markets_closing` table (one row per game_id, written once near
    tip-off by master_cron -- see utils/game_markets_closing.py). Soft-fails to {}:
    the table may not exist yet (migrations are applied by hand) or Supabase may be
    unreachable in a local/offline run, same tolerance as every other Supabase read
    in this module.
    """
    try:
        from utils.supabase_client import get_supabase_client
        sb = get_supabase_client()
        rows = _fetch_all_rows(lambda: (
            sb.table('game_markets_closing')
            .select('game_id,markets,home_team_tricode,away_team_tricode')
            .order('game_id')
        ))
    except Exception as e:
        logger.warning("Could not load game_markets_closing for CL Spread/Total overlay: %s", e)
        return {}
    return {row['game_id']: row for row in rows if row.get('game_id')}


def _load_closing_pts_lines() -> dict:
    """(player_id, game_date) -> closing PTS prop line from Supabase
    `historical_player_props`, preferring DraftKings ('dk') over FanDuel ('fd')
    when both captured a closing line for the same game. Soft-fails to {}.
    """
    try:
        from utils.supabase_client import get_supabase_client
        sb = get_supabase_client()
        rows = _fetch_all_rows(lambda: (
            sb.table('historical_player_props')
            .select('player_id,game_date,sportsbook,line')
            .eq('stat_type', 'PTS')
            .eq('is_closing_line', True)
            .order('player_id')
            .order('game_date')
            .order('sportsbook')
        ))
    except Exception as e:
        logger.warning("Could not load historical_player_props for CL Pts overlay: %s", e)
        return {}

    lines: dict = {}
    for row in rows:
        player_id, game_date = row.get('player_id'), row.get('game_date')
        if player_id is None or not game_date:
            continue
        key = (player_id, game_date)
        existing_book = lines.get(key, (None, None))[1]
        if existing_book != 'dk':
            lines[key] = (row.get('line'), row.get('sportsbook'))
    return {key: value[0] for key, value in lines.items()}


def _closing_market_book(markets_row: dict) -> dict:
    markets = (markets_row or {}).get('markets') or {}
    return markets.get(CLOSING_MARKETS_BOOK_ID) or next(iter(markets.values()), {})


def _closing_spread_for_team(markets_row: dict, team_tricode: str):
    if not markets_row or not team_tricode:
        return None
    book = _closing_market_book(markets_row)
    spread = book.get('spread') or {}
    if team_tricode == markets_row.get('home_team_tricode'):
        return safe_prop_number(spread.get('home', {}).get('line'))
    if team_tricode == markets_row.get('away_team_tricode'):
        return safe_prop_number(spread.get('away', {}).get('line'))
    return None


def _closing_total_for_game(markets_row: dict):
    if not markets_row:
        return None
    book = _closing_market_book(markets_row)
    return safe_prop_number((book.get('total') or {}).get('line'))


def load_csv(path):
    """Loads a CSV if it exists, else empty DF."""
    if os.path.exists(path):
        try:
            return pd.read_csv(path)
        except:
            return pd.DataFrame()
    return pd.DataFrame()

def load_json(path):
    """Loads a JSON if it exists, else empty dict."""
    if os.path.exists(path):
        try:
            with open(path, "r") as f:
                return json.load(f)
        except:
            return {}
    return {}


def normalize_game_date(raw_value):
    if not raw_value:
        return ""
    if isinstance(raw_value, str):
        stripped = raw_value.strip()
        if len(stripped) >= 10 and stripped[4] == "-" and stripped[7] == "-":
            if len(stripped) == 10:
                return stripped
            try:
                dt = datetime.fromisoformat(stripped.replace("Z", "+00:00"))
                return dt.astimezone(ZoneInfo("America/New_York")).strftime("%Y-%m-%d")
            except ValueError:
                return stripped[:10]
    return str(raw_value)

# ==========================================
# 3. MAIN AGGREGATION LOGIC
# ==========================================
def run_aggregation(artifacts, output_path):
    """artifacts maps each scraper artifact's name to its path.

    Required keys: stats, dk, fd, logs, shooting, assists, opp_assist,
    opp_def, games, shot_type, opp_shot_type, play_type, boxscores.
    Optional (omit or set None if the artifact wasn't scraped): pp,
    opp_team_advanced.
    """
    print("   Aggregating Data...")

    # A. Load All Data
    df_stats = load_csv(artifacts["stats"])
    df_dk = load_csv(artifacts["dk"])
    df_fd = load_csv(artifacts["fd"])
    pp_path = artifacts.get("pp")
    df_pp = load_csv(pp_path) if pp_path else pd.DataFrame()
    df_logs = load_csv(artifacts["logs"])

    shooting_data = load_json(artifacts["shooting"])
    assists_data = load_json(artifacts["assists"])
    opp_assist_data = load_json(artifacts["opp_assist"])
    opp_def_data = load_json(artifacts["opp_def"])
    opp_team_advanced_path = artifacts.get("opp_team_advanced")
    opp_team_advanced_data = load_json(opp_team_advanced_path) if opp_team_advanced_path else {}
    games_data = load_json(artifacts["games"])
    shot_type_data = load_json(artifacts["shot_type"])
    opp_shot_type_data = load_json(artifacts["opp_shot_type"])
    play_type_data = load_json(artifacts["play_type"])
    boxscores_data = load_json(artifacts["boxscores"])

    # Closing-line overlays (CL Spread / CL Total Pts / CL Pts). Both of these
    # live only in Supabase -- there is no local scraper artifact for them, since
    # game_markets_closing and the closing rows in historical_player_props are
    # written straight to the DB by master_cron's existing pre-tip window. A
    # missing table or unreachable Supabase degrades to {}, same as every other
    # soft-failing enrichment in this function.
    closing_game_markets = _load_closing_game_markets()
    closing_pts_lines = _load_closing_pts_lines()

    print(f"      Loaded: Stats({len(df_stats)}), DK({len(df_dk)}), FD({len(df_fd)}), PP({len(df_pp)}), Logs({len(df_logs)}), Shooting({len(shooting_data)}), Assists({len(assists_data)}), OppAssist({len(opp_assist_data)}), OppDef({len(opp_def_data)}), ShotTypes({len(shot_type_data)}), OppShotTypes({len(opp_shot_type_data)}), PlayTypes({len(play_type_data.get('players', {}))})")

    if df_stats.empty:
        print("   No stats found. Aborting.")
        return

    # B. Prepare Stats Data (Calculate Combos)
    df_stats = df_stats.fillna(0)
    df_stats['PTS+REB+AST'] = df_stats['PTS'] + df_stats['REB'] + df_stats['AST']
    df_stats['PTS+REB'] = df_stats['PTS'] + df_stats['REB']
    df_stats['PTS+AST'] = df_stats['PTS'] + df_stats['AST']
    df_stats['REB+AST'] = df_stats['REB'] + df_stats['AST']
    df_stats['STL+BLK'] = df_stats['STL'] + df_stats['BLK']

    # Create Matcher Instance (using PlayerMatcher)
    stats_records = df_stats[['PLAYER_ID', 'PLAYER_NAME', 'TEAM_ABBREVIATION']].to_dict('records')

    # season_stats.csv only contains players with GP > 0, so at the start of a
    # season the matcher cannot resolve any player whose team has not played
    # yet -- which is most of the slate. Union in the league-wide roster so
    # tonight's and tomorrow's players are matchable from day one. See
    # utils/player_index.py for the measured numbers.
    roster_records = []
    try:
        from utils.player_index import get_player_index
        known_pids = {
            int(r['PLAYER_ID']) for r in stats_records
            if r.get('PLAYER_ID') is not None
        }
        roster_records = [
            r for r in get_player_index()
            if int(r['PLAYER_ID']) not in known_pids
        ]
        if roster_records:
            print(f"   Extended matcher roster with league player index "
                  f"(stats={len(stats_records)} index={len(roster_records)})")
    except Exception as exc:
        print(f"   Could not load league player index ({exc}); "
              f"matcher limited to players with games played")

    matcher = PlayerMatcher(stats_records + roster_records)

    # Build ID to Stats Map for DNP lookup
    id_to_stats_map = {}
    for _, row in df_stats.iterrows():
        id_to_stats_map[int(row['PLAYER_ID'])] = {
            k: safe_float(row.get(k, 0)) for k in DNP_STAT_KEYS
        }

    # C. Prepare Game Logs (Group by Player)
    logs_map = {}
    if not df_logs.empty and 'PLAYER_ID' in df_logs.columns:
        df_logs = df_logs.fillna(0)
        # Group by ID and convert to list of dicts
        for pid, group in df_logs.groupby('PLAYER_ID'):
            player_logs = group.to_dict(orient='records')
            for log in player_logs:
                game_id = str(log.get('GAME_ID', '')).zfill(10)
                if game_id in boxscores_data:
                    b_data = boxscores_data[game_id]
                    
                    team = str(log.get('TEAM_ABBREVIATION', ''))
                    if not team or team == '0' or team == '0.0':
                        matchup = str(log.get('MATCHUP', ''))
                        if ' @ ' in matchup:
                            team = matchup.split(' @ ')[0]
                        elif ' vs. ' in matchup:
                            team = matchup.split(' vs. ')[0]
                            
                    log['margin'] = b_data['margins'].get(team, 0)
                    
                    team_dnps = []
                    for dnp in b_data['dnps']:
                        if dnp['team'] == team:
                            dnp_pid = matcher.match_player(dnp['name'], team, [])
                            d_stats = id_to_stats_map.get(dnp_pid, {}) if dnp_pid else {}
                            if not d_stats:
                                d_stats = {k: 0.0 for k in DNP_STAT_KEYS}
                            
                            team_dnps.append({
                                'name': dnp['name'],
                                'reason': dnp['reason'],
                                'stats': d_stats,
                                'id': dnp_pid
                            })
                    log['dnps'] = team_dnps
            logs_map[int(pid)] = player_logs
            
    # Free df_logs and boxscores from memory
    del df_logs
    del boxscores_data
    gc.collect()

    # D. Map assist data from pbpstats to PLAYER_ID
    assists_by_pid = {}
    for p_name, data in assists_data.items():
        pid = matcher.match_player(p_name, 'UNK', [])
        if pid:
            assists_by_pid[pid] = data

    # The games api returns mascots ("Suns"), the stats api full names
    # ("Phoenix Suns") and the game logs tricodes ("PHX"). One shared map, so
    # this join and build_season_splits.py cannot drift apart.
    TEAM_FULL_NAMES = _TEAM_FULL_NAMES
    ABBR_TO_FULL = _ABBR_TO_FULL

    # D. Build Games Map
    team_games = {}
    active_game_date_by_team = {}
    fallback_game_date_by_team = {}
    now_et = datetime.now(ZoneInfo("America/New_York"))
    sorted_games = sorted(
        games_data,
        key=lambda g: (normalize_game_date(g.get('game_date')), g.get('game_time_utc') or ''),
    )
    schedule_game_by_team_date = {}
    for g in sorted_games:
        game_date = normalize_game_date(g.get('game_date'))
        if not game_date:
            continue
        for team in filter(None, [g.get('home_team_tricode', ''), g.get('away_team_tricode', '')]):
            schedule_game_by_team_date[(team, game_date)] = g

        if not is_pregame_schedule_game(g, now_et=now_et):
            continue

        deadline_dt = None
        deadline_str = g.get('closing_scrape_deadline')
        if deadline_str:
            try:
                deadline_dt = datetime.fromisoformat(deadline_str)
            except ValueError:
                deadline_dt = None
        for team in filter(None, [g.get('home_team_tricode', ''), g.get('away_team_tricode', '')]):
            fallback_game_date_by_team.setdefault(team, game_date)
            if (
                team not in active_game_date_by_team
                and deadline_dt is not None
                and deadline_dt > now_et
            ):
                active_game_date_by_team[team] = game_date

    for team, game_date in fallback_game_date_by_team.items():
        active_game_date_by_team.setdefault(team, game_date)

    for g in sorted_games:
        if not is_pregame_schedule_game(g, now_et=now_et):
            continue
        home_team = g.get('home_team_tricode', '')
        away_team = g.get('away_team_tricode', '')
        
        home_mascot = g.get('home_team_name', '')
        away_mascot = g.get('away_team_name', '')
        
        home_full = TEAM_FULL_NAMES.get(home_mascot, home_mascot)
        away_full = TEAM_FULL_NAMES.get(away_mascot, away_mascot)
        
        if home_team and home_team not in team_games:
            team_games[home_team] = {'opp_tricode': away_team, 'opp_name': away_full}
        if away_team and away_team not in team_games:
            team_games[away_team] = {'opp_tricode': home_team, 'opp_name': home_full}

    # E. Build Master Dictionary
    master_data = {}

    # Define simple position mapping
    def get_simple_pos(pos_str):
        if not pos_str: return 'G'
        if 'G' in pos_str: return 'G'
        if 'C' in pos_str: return 'C'
        if 'F' in pos_str: return 'F'
        return 'G'

    for _, row in df_stats.iterrows():
        pid = int(row['PLAYER_ID'])
        
        # 1. Extract Season Stats (Using DISPLAY_STATS list)
        season_stats = {}
        for k in DISPLAY_STATS:
            season_stats[k] = safe_float(row.get(k, 0))
        # Opponent ranks for the upcoming game ride inside `stats` (rather than
        # as new top-level player keys) so they reach both delivery modes for
        # free: `stats` is already a synced Supabase column and is already in
        # PLAYER_BASE_SELECT / PLAYER_DETAIL_SELECT -- a new top-level field
        # would need its own migration and SELECT changes. Filled in below,
        # once the upcoming opponent is known.
        season_stats['opp_pace_rank'] = None
        season_stats['opp_def_rating_rank'] = None
        season_stats['opp_pos_pts_rank'] = None
        season_stats['opp_fg3a_rank'] = None
        season_stats['opp_fta_rank'] = None

        # 2. Get opponent defense context
        team = str(row['TEAM_ABBREVIATION'])
        if team == '0.0' or team == '0':
            # Fallback to logs
            p_logs = logs_map.get(pid, [])
            if p_logs and len(p_logs) > 0 and 'TEAM_ABBREVIATION' in p_logs[0]:
                team = p_logs[0]['TEAM_ABBREVIATION']
        
        # Try getting exact position from season stats (from playerindex API), fallback to logs
        exact_pos = str(row.get('POSITION', ''))
        if not exact_pos or exact_pos == 'nan':
            exact_pos = 'G'
            p_logs = logs_map.get(pid, [])
            if p_logs and len(p_logs) > 0 and 'START_POSITION' in p_logs[0]:
                exact_pos = p_logs[0]['START_POSITION'] or 'G'
        
        sim_pos = get_simple_pos(exact_pos)

        opp_info = team_games.get(team, None)
        opp_def_zones = None
        opp_def_zones_positional = None
        opp_assist_zones = None
        opp_assist_zones_positional = None

        if opp_info:
            opp_name = opp_info['opp_name']

            team_advanced = opp_team_advanced_data.get(opp_name)
            if team_advanced:
                season_stats['opp_pace_rank'] = _opt_number(team_advanced.get('pace_rank'))
                season_stats['opp_def_rating_rank'] = _opt_number(team_advanced.get('def_rating_rank'))
                season_stats['opp_pos_pts_rank'] = _opt_number(team_advanced.get('pos_pts_rank', {}).get(sim_pos))
                season_stats['opp_fg3a_rank'] = _opt_number(team_advanced.get('fg3a_allowed_rank'))
                season_stats['opp_fta_rank'] = _opt_number(team_advanced.get('fta_allowed_rank'))

            if opp_name in opp_def_data:
                team_def_data = opp_def_data[opp_name]
                if 'ALL' in team_def_data:
                    opp_def_zones = team_def_data['ALL']
                elif sim_pos in team_def_data: # Fallback
                    opp_def_zones = team_def_data[sim_pos]
                
                if sim_pos in team_def_data:
                    opp_def_zones_positional = team_def_data[sim_pos]
                else:
                    print(f"DEBUG: Found {opp_name} but missing pos {sim_pos}")
            else:
                print(f"DEBUG: Could not find team {opp_name} in opp_def_data keys: {list(opp_def_data.keys())[:5]}")
                
            if opp_name in opp_assist_data:
                team_ast_data = opp_assist_data[opp_name]
                if 'ALL' in team_ast_data:
                    opp_assist_zones = team_ast_data['ALL']
                elif sim_pos in team_ast_data:
                    opp_assist_zones = team_ast_data[sim_pos]
                    
                if sim_pos in team_ast_data:
                    opp_assist_zones_positional = team_ast_data[sim_pos]

        # --- SHOT TYPE ANALYSIS LOGIC ---
        player_shot_type = shot_type_data.get('players', {}).get(row['PLAYER_NAME'], {}).copy()
        
        # 1. Calculate the player's total points strictly from Field Goals
        total_pts = season_stats.get('PTS', 0)
        ftm = season_stats.get('FTM', 0)
        floor_pts = total_pts - ftm 

        # 2. Get the raw points from Catch & Shoot and Pull Ups
        pts_by_shot = player_shot_type.get('pointsByShotType', {})
        matches_played = pts_by_shot.get('matchesPlayed', 1)
        if matches_played == 0: matches_played = 1
        
        cs_pts = pts_by_shot.get('catchAndShoot', 0) / matches_played
        pu_pts = pts_by_shot.get('pullups', 0) / matches_played

        # 3. The Remainder is strictly <10ft points
        lt10_pts = max(0, floor_pts - cs_pts - pu_pts)

        # 4. Convert to Percentages
        cs_pct, pu_pct, lt10_pct = 0, 0, 0
        if floor_pts > 0:
            cs_pct = round((cs_pts / floor_pts) * 100)
            pu_pct = round((pu_pts / floor_pts) * 100)
            lt10_pct = 100 - cs_pct - pu_pct 

        # 5. Format the Player Object
        player_shot_type = {
            'catch_and_shoot': {'points': round(cs_pts, 1), 'percentage': cs_pct},
            'pull_up': {'points': round(pu_pts, 1), 'percentage': pu_pct},
            'less_than_10_ft': {'points': round(lt10_pts, 1), 'percentage': lt10_pct}
        }
            
        # 6. Get the Opponent Defensive Ranks
        opp_shot_type_def = {}
        if opp_info:
            opp_name = opp_info['opp_name']
            
            opp_ranks = opp_shot_type_data.get(opp_name, {}).get('rankings', {})
            
            # Map the camelCase keys from opp_shot_type_analysis to the underscore keys we use
            opp_shot_type_def = {
                'catch_and_shoot': {'rank': opp_ranks.get('catchAndShoot', 15)},
                'pull_up': {'rank': opp_ranks.get('pullups', 15)},
                'less_than_10_ft': {'rank': opp_ranks.get('lessThanTenFeet', 15)}
            }

        # --- PLAY TYPE ANALYSIS LOGIC ---
        player_play_type = play_type_data.get('players', {}).get(row['PLAYER_NAME'], {}).get('points', {})
        
        opp_play_type_def = {}
        if opp_info:
            opp_name = opp_info['opp_name']
            opp_play_type_def = play_type_data.get('teams', {}).get(opp_name, {}).get('rankings', {})
            
        play_types_config = [
            ("Free Throws", "freeThrows"),
            ("Post Up", "postUp"),
            ("PNR Roll Man", "pickAndRollRollMan"),
            ("Putback", "putback"),
            ("Spot Up", "spotUp"),
            ("Cut", "cut"),
            ("Isolation", "isolation"),
            ("Transition", "transition"),
            ("PNR Ball Handler", "pickAndRollBallHandler"),
            ("Handoff", "handoff"),
            ("Off Screen", "offScreen"),
            ("Misc", "misc")
        ]

        total_play_type_pts = sum([player_play_type.get(key, {}).get('perMatch', 0) for _, key in play_types_config])
        
        play_type_array = []
        for label, key in play_types_config:
            pts = player_play_type.get(key, {}).get('perMatch', 0)
            pct = round((pts / total_play_type_pts) * 100) if total_play_type_pts > 0 else 0
            rank = opp_play_type_def.get(key, "N/A")
            
            if pts > 0:
                play_type_array.append({
                    "type": label,
                    "points": f"{pts} ({pct}%)",
                    "percent": f"{pct}%",
                    "rank": rank,
                    "raw_pts": pts
                })
                
        # Sort by points descending
        play_type_array.sort(key=lambda x: x['raw_pts'], reverse=True)
        # Remove raw_pts
        for item in play_type_array:
            del item['raw_pts']
            
        # Top Play Type and Shooting Zones for historical lookup
        dpt_key = play_type_array[0]['type'] if len(play_type_array) > 0 else None
        # Convert front-end label back to config key for looking up against opp_play_type_def
        dpt_key_raw = next((key for label, key in play_types_config if label == dpt_key), None)
        
        player_zones = shooting_data.get(row['PLAYER_NAME'], {})
        sorted_zones = sorted(
            [
                {'zone': k, 'pct': int(str(v['percentage']).rstrip('%'))}
                for k, v in player_zones.items()
                if 'percentage' in v and str(v['percentage']).rstrip('%').isdigit()
            ],
            key=lambda x: x['pct'], reverse=True
        ) if player_zones else []
        dsz_key = sorted_zones[0]['zone'] if len(sorted_zones) > 0 else None
        dsz2_key = sorted_zones[1]['zone'] if len(sorted_zones) > 1 else None

        # 7. Inject Historical Opponent Defensive Ranks into the Game Log
        player_log_items = logs_map.get(pid, [])
        for gl_idx, gl_item in enumerate(player_log_items):
            matchup = str(gl_item.get('MATCHUP', ''))
            parts = matchup.split(' ')
            if parts:
                opp_abbr = parts[-1] # "DEN"
                hist_opp_name = ABBR_TO_FULL.get(opp_abbr, 'N/A')
                
                # Default null ranks
                gl_item['opp_ranks'] = {
                    'dpt': None,
                    'dsz': None,
                    'dsz2': None,
                    'paint_allowed': None,
                    'pull_up': None,
                    'catch_and_shoot': None,
                    'pace': None,
                    'def_rating': None,
                    'pos_pts': None,
                    'fg3a_allowed': None,
                    'fta_allowed': None,
                    **{short_key: None for short_key in PLAY_TYPE_OPP_RANK_KEYS},
                }

                if hist_opp_name != 'N/A':
                    # 1. Play Type Def (DPT, plus every play-type pill the UI offers)
                    hist_opp_play_type = play_type_data.get('teams', {}).get(hist_opp_name, {}).get('rankings', {})
                    if dpt_key_raw: gl_item['opp_ranks']['dpt'] = hist_opp_play_type.get(dpt_key_raw, None)
                    for short_key, raw_key in PLAY_TYPE_OPP_RANK_KEYS.items():
                        gl_item['opp_ranks'][short_key] = hist_opp_play_type.get(raw_key, None)

                    # 2. Shot Zones (DSZ, DSZ2, Paint Allowed)
                    hist_opp_def_zones = None
                    if hist_opp_name in opp_def_data:
                        team_def = opp_def_data[hist_opp_name]
                        hist_opp_def_zones = team_def.get(sim_pos) or team_def.get('ALL', {})

                    if hist_opp_def_zones:
                        if dsz_key: gl_item['opp_ranks']['dsz'] = hist_opp_def_zones.get(dsz_key, {}).get('rank', None)
                        if dsz2_key: gl_item['opp_ranks']['dsz2'] = hist_opp_def_zones.get(dsz2_key, {}).get('rank', None)
                        gl_item['opp_ranks']['paint_allowed'] = hist_opp_def_zones.get('paint', {}).get('rank', None)

                    # 4. Pace / Def Rating / Points allowed to this player's position / attempts allowed
                    hist_team_advanced = opp_team_advanced_data.get(hist_opp_name)
                    if hist_team_advanced:
                        gl_item['opp_ranks']['pace'] = hist_team_advanced.get('pace_rank')
                        gl_item['opp_ranks']['def_rating'] = hist_team_advanced.get('def_rating_rank')
                        gl_item['opp_ranks']['pos_pts'] = hist_team_advanced.get('pos_pts_rank', {}).get(sim_pos)
                        gl_item['opp_ranks']['fg3a_allowed'] = hist_team_advanced.get('fg3a_allowed_rank')
                        gl_item['opp_ranks']['fta_allowed'] = hist_team_advanced.get('fta_allowed_rank')

                    # 3. Pull Up / Catch & Shoot Def
                    hist_opp_shot_type = opp_shot_type_data.get(hist_opp_name, {}).get('rankings', {})
                    gl_item['opp_ranks']['pull_up'] = hist_opp_shot_type.get('pullups', None)
                    gl_item['opp_ranks']['catch_and_shoot'] = hist_opp_shot_type.get('catchAndShoot', None)

            # 8. Closing-line overlays (CL Spread / CL Total Pts / CL Pts). Keyed by
            # GAME_ID/PLAYER_ID/GAME_DATE rather than opponent name, so unlike the
            # ranks above these don't need `parts` to resolve.
            # zfill(10): game_log's GAME_ID loses its leading zeros once pandas
            # reads the column as numeric (confirmed in gamelogs_*.csv, which mixes
            # 8- and 10-char GAME_ID strings depending on how the NBA API returned
            # each row) -- Supabase's game_markets_closing.game_id is always the
            # full 10-digit form, so the join misses every row without this.
            game_markets_row = closing_game_markets.get(str(gl_item.get('GAME_ID', '')).zfill(10))
            gl_item['cl_spread'] = _closing_spread_for_team(
                game_markets_row, str(gl_item.get('TEAM_ABBREVIATION', ''))
            )
            gl_item['cl_total'] = _closing_total_for_game(game_markets_row)
            gl_item['cl_pts'] = closing_pts_lines.get((pid, gl_item.get('GAME_DATE')))

        master_data[pid] = {
            "id": pid,
            "name": row['PLAYER_NAME'],
            "team": team,
            "position": exact_pos,
            # From the same playerindex response POSITION comes from, so these
            # cost no extra request. None when unlisted -- never imputed, since
            # a league-average height would make an unknown player look like a
            # typical one to the comparable-player ranking.
            "height_inches": _opt_number(row.get("HEIGHT_INCHES")),
            "weight_lbs": _opt_number(row.get("WEIGHT_LBS")),
            # Which teams this player has already faced. Precomputed because
            # the comparable-player panel ranks comps who have played tonight's
            # opponent ahead of those who have not -- and the DB-mode
            # similarity pool deliberately does not fetch game logs, so it has
            # no other way to answer the question. A list of <=30 tricodes is
            # a few hundred bytes against a season of logs.
            "opponents_played": _opponents_from_log(player_log_items),
            "stats": season_stats,
            "game_log": player_log_items, 
            "shooting_zones": shooting_data.get(row['PLAYER_NAME'], None),
            "assist_zones": assists_by_pid.get(pid, None),
            "opp_assist_zones": opp_assist_zones,
            "opp_assist_zones_positional": opp_assist_zones_positional,
            "opp_def_zones": opp_def_zones,
            "opp_def_zones_positional": opp_def_zones_positional,
            "shot_type_analysis": {
                "player": player_shot_type,
                "opp_def": opp_shot_type_def
            },
            "play_type_analysis": play_type_array,
            "props": {},
            "props_by_date": {}
        }

    # Give roster-only players (GP == 0) a skeleton entry so that process_odds
    # has somewhere to attach their props. Without this, matcher.match_player
    # can resolve the name but `pid not in master_data` drops the prop, and the
    # "props OR GP > 0" filter below can never admit a props-only player.
    # Context fields are left as None, exactly as they would be for a player
    # whose shooting/zone lookups miss.
    _zero_stats_template = {k: 0 for k in DISPLAY_STATS}
    for _rec in roster_records:
        _pid = int(_rec['PLAYER_ID'])
        if _pid in master_data:
            continue
        _stats = dict(_zero_stats_template)
        _stats['PLAYER_ID'] = _pid
        _stats['TEAM_ABBREVIATION'] = _rec.get('TEAM_ABBREVIATION') or 'UNK'
        master_data[_pid] = {
            "id": _pid,
            "name": _rec['PLAYER_NAME'],
            "team": _rec.get('TEAM_ABBREVIATION') or 'UNK',
            "position": None,
            "stats": _stats,
            "game_log": [],
            "shooting_zones": None,
            "assist_zones": None,
            "opp_assist_zones": None,
            "opp_assist_zones_positional": None,
            "opp_def_zones": None,
            "opp_def_zones_positional": None,
            "shot_type_analysis": {"player": None, "opp_def": None},
            "play_type_analysis": [],
            "props": {},
            "props_by_date": {}
        }

    # Free df_stats and spatial/JSON objects now that master_data is fully built
    # NOTE: del df_stats MUST be here, after the iterrows() loop above, not before it
    del df_stats
    del shooting_data
    del assists_data
    del opp_assist_data
    del opp_def_data
    del games_data
    del shot_type_data
    del opp_shot_type_data
    del play_type_data
    gc.collect()

    # E. Merge Betting Odds
    # A prop row whose player we cannot resolve is dropped entirely, which is
    # invisible in the output: the feed just has fewer props. When a sportsbook
    # renames a player the loss can be systematic, so count the drops and name
    # the worst offenders instead of failing silently.
    unmatched_by_book = {}

    # Helper to process odds files
    def process_odds(df, book_name):
        if df.empty: return
        unmatched_names = unmatched_by_book.setdefault(book_name, Counter())
        for _, row in df.iterrows():
            # Extract basic info
            player_name = row.get('player', '')
            team_context = row.get('team', 'UNK')
            
            # The matchup's two clubs, present only on rows whose own team the
            # book did not give us.
            team_opts = parse_team_options(row.get('team_options'))

            # Match Player using robust matcher
            pid = matcher.match_player(player_name, team_context, team_opts)

            if not pid or pid not in master_data:
                unmatched_names[str(player_name).strip() or '<blank>'] += 1
                continue
            canonical_team = master_data[pid]['team']
            row_game_date, _ = resolve_prop_game_date(
                row.get('game_date'),
                canonical_team=canonical_team,
                game_label=row.get('game', ''),
                schedule_rows=sorted_games,
                now_et=now_et,
            )
            schedule_game = schedule_game_by_team_date.get((canonical_team, row_game_date))
            if schedule_game and not is_pregame_schedule_game(schedule_game, now_et=now_et):
                continue
            if not schedule_game and not is_prop_pregame_by_time(row.get('start_time'), row_game_date, now_et=now_et):
                continue
            active_game_date = active_game_date_by_team.get(canonical_team)

            # Map prop type (e.g. 'points' -> 'PTS')
            raw_prop = row.get('prop_type', '')
            clean_key = PROP_MAP.get(raw_prop, raw_prop).upper()
            prop_date_key = row_game_date or UNDATED_PROP_KEY
            line = safe_prop_number(row.get('line'))
            if line is None:
                continue

            prop_payload = {
                "line": line,
                "over": safe_prop_number(row.get('over_odds'), as_int=True),
                "under": safe_prop_number(row.get('under_odds'), as_int=True),
                "implied": safe_prop_number(row.get('implied_prob')),
                "game_date": row_game_date or None,
            }

            # Preserve all available game dates for multi-game / future-game UI paths.
            if clean_key not in master_data[pid]['props_by_date']:
                master_data[pid]['props_by_date'][clean_key] = {}
            if book_name not in master_data[pid]['props_by_date'][clean_key]:
                master_data[pid]['props_by_date'][clean_key][book_name] = {}
            master_data[pid]['props_by_date'][clean_key][book_name][prop_date_key] = prop_payload

            # Keep a legacy flattened props view for the currently active game date.
            should_materialize = False
            if active_game_date:
                should_materialize = row_game_date == active_game_date
            elif clean_key not in master_data[pid]['props'] or book_name not in master_data[pid]['props'][clean_key]:
                should_materialize = True

            if should_materialize:
                if clean_key not in master_data[pid]['props']:
                    master_data[pid]['props'][clean_key] = {}
                master_data[pid]['props'][clean_key][book_name] = prop_payload

    process_odds(df_dk, "dk")
    process_odds(df_fd, "fd")
    process_odds(df_pp, "pp")

    for book_name, unmatched_names in unmatched_by_book.items():
        if not unmatched_names:
            continue
        log_status(
            logger,
            "WARN",
            "Dropped prop rows with unresolvable players",
            book=book_name,
            rows=sum(unmatched_names.values()),
            distinct_players=len(unmatched_names),
            top_unmatched=[
                f"{name} x{count}" for name, count in unmatched_names.most_common(10)
            ],
        )

    del df_dk
    del df_fd
    del df_pp
    gc.collect()

    # F. Filter & Save
    # Only save players who have EITHER stats OR odds (removes G-League noise)
    final_output = []
    for pid, data in master_data.items():
        if data['props'] or data['stats']['GP'] > 0:
            final_output.append(data)

    try:
        os.makedirs(os.path.dirname(output_path), exist_ok=True)
        with open(output_path, "w") as f:
            json.dump(_safe_json(final_output), f, indent=4, allow_nan=False)
        print(f"   Saved Master Feed ({len(final_output)} players) to {output_path}")
    except Exception as e:
        print(f"   Error saving JSON: {e}")

    # --- DB Upsert (non-fatal) ---
    # Only runs if SUPABASE_URL and SUPABASE_SERVICE_KEY are set.
    # A failure here never blocks the local master_feed.json save above.
    upsert_players_to_db(master_data)

if __name__ == "__main__":
    # Test Run
    from scrapers.season_type import resolve_season

    base = "backend/data/current"
    season = resolve_season()
    run_aggregation(
        {
            "stats": f"{base}/season_stats.csv",
            "dk": f"{base}/draftkings.csv",
            "fd": f"{base}/fanduel.csv",
            "logs": f"{base}/gamelogs_{season}.csv",
            "shooting": f"{base}/shooting_zones.json",
            "assists": f"{base}/assist_zones.json",
            "opp_assist": f"{base}/opp_assist_zones.json",
            "opp_def": f"{base}/opp_def_zones.json",
            "games": f"{base}/nba_dashboard_games.json",
            "shot_type": f"{base}/shot_type_analysis.json",
            "opp_shot_type": f"{base}/opponent_defensive_ranks.json",
            "play_type": f"{base}/play_type_analysis.json",
            "boxscores": f"{base}/boxscores.json",
        },
        f"{base}/master_feed.json",
    )
