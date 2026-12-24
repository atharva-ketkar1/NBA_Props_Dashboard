import os
import sys
import time
import json
import logging
import argparse
import atexit
import signal
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo
from dotenv import load_dotenv

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BASE_DIR not in sys.path:
    sys.path.append(BASE_DIR)

from utils import health_ledger, health_monitor
from utils.intraday_schedule import get_schedule_aware_intraday_interval_seconds
from utils.logging_utils import configure_logging, log_section, log_status
from utils.pregame_props import is_within_pregame_window

configure_logging()
logger = logging.getLogger("MasterCron")

load_dotenv(os.path.join(BASE_DIR, ".env"))
DATA_DIR = os.path.join(BASE_DIR, "data", "current")
LOGS_DIR = os.path.join(BASE_DIR, "logs")
os.makedirs(LOGS_DIR, exist_ok=True)

LOCK_FILE = os.path.join(LOGS_DIR, "master_cron.lock")
STATE_FILE = os.path.join(LOGS_DIR, "master_cron_state.json")
SCHEDULE_PATH = os.path.join(DATA_DIR, "today_schedule.json")
NBA_INJURY_REPORT_PATH = os.path.join(DATA_DIR, "nba_injury_report.json")
ACTION_NETWORK_PATH = os.path.join(DATA_DIR, "action_network_odds.json")
LOCK_STALE_SECONDS = 2700
_LOCK_REGISTERED = False

def get_et_now():
    return datetime.now(ZoneInfo("America/New_York"))


def get_intraday_interval_seconds(now=None):
    return get_schedule_aware_intraday_interval_seconds(SCHEDULE_PATH, now=now or get_et_now())


def get_game_status_refresh_interval_seconds():
    raw_value = os.getenv("GAME_STATUS_REFRESH_INTERVAL_SECONDS", "300")
    try:
        parsed = int(raw_value)
    except ValueError:
        parsed = 300
    return max(60, parsed)


def get_action_network_refresh_interval_seconds():
    raw_value = os.getenv("ACTION_NETWORK_REFRESH_INTERVAL_SECONDS", "3600")
    try:
        parsed = int(raw_value)
    except ValueError:
        parsed = 3600
    return max(300, parsed)


def get_nba_injury_report_refresh_interval_seconds():
    raw_value = os.getenv("NBA_INJURY_REPORT_REFRESH_INTERVAL_SECONDS", "3600")
    try:
        parsed = int(raw_value)
    except ValueError:
        parsed = 3600
    return max(300, parsed)


def get_pipeline_retry_cooldown_seconds():
    raw_value = os.getenv("PIPELINE_RETRY_COOLDOWN_SECONDS", "3600")
    try:
        parsed = int(raw_value)
    except ValueError:
        parsed = 3600
    return max(300, parsed)


def get_max_pipeline_failures_per_day():
    raw_value = os.getenv("MAX_PIPELINE_FAILURES_PER_DAY", "2")
    try:
        parsed = int(raw_value)
    except ValueError:
        parsed = 2
    return max(1, parsed)


def get_nba_injury_report_retry_cooldown_seconds():
    raw_value = os.getenv("NBA_INJURY_REPORT_RETRY_COOLDOWN_SECONDS", "900")
    try:
        parsed = int(raw_value)
    except ValueError:
        parsed = 900
    return max(300, parsed)


def get_max_nba_injury_report_failures_per_day():
    raw_value = os.getenv("MAX_NBA_INJURY_REPORT_FAILURES_PER_DAY", "4")
    try:
        parsed = int(raw_value)
    except ValueError:
        parsed = 4
    return max(1, parsed)


PIPELINE_RETRY_COOLDOWN_SECONDS = get_pipeline_retry_cooldown_seconds()
MAX_PIPELINE_FAILURES_PER_DAY = get_max_pipeline_failures_per_day()
# Shorter and more forgiving than the pipeline's hour/2: the injury artifact's own
# freshness target is 15 minutes on a game day, so an hour-long cooldown would
# guarantee a stale report after a single transient blip -- the cure causing the
# disease. 15 minutes x 4 still self-heals from a one-off worker 5xx while bounding
# a dead upstream to 4 doomed calls a day instead of 288.
NBA_INJURY_REPORT_RETRY_COOLDOWN_SECONDS = get_nba_injury_report_retry_cooldown_seconds()
MAX_NBA_INJURY_REPORT_FAILURES_PER_DAY = get_max_nba_injury_report_failures_per_day()


def parse_mock_time(value):
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(
            "mock time must be ISO format like 2026-03-18T21:20:00 or 2026-03-18T21:20:00-04:00"
        ) from exc

    if dt.tzinfo is None:
        return dt.replace(tzinfo=ZoneInfo("America/New_York"))
    return dt.astimezone(ZoneInfo("America/New_York"))

def load_state():
    default_state = {
        "last_pipeline_date": "",
        "scraped_closing_games": [],
        "last_intraday_time": 0,
        "last_game_status_refresh_time": 0,
        "last_nba_injury_report_refresh_time": 0,
        "last_action_network_refresh_time": 0,
        "pipeline_failure_date": "",
        "pipeline_failures_today": 0,
        "last_pipeline_attempt_ts": 0,
        "nba_injury_report_failure_date": "",
        "nba_injury_report_failures_today": 0,
        "last_nba_injury_report_attempt_ts": 0,
    }
    # Scheduler state lives in Supabase so a rebuilt VM resumes mid-season; STATE_FILE
    # is kept in sync as a local cache for when Supabase is unreachable.
    from utils.cron_state_store import load_state as _load_durable_state
    return _load_durable_state(STATE_FILE, default_state)

def save_state(state):
    from utils.cron_state_store import save_state as _save_durable_state
    _save_durable_state(STATE_FILE, state)


def _is_pid_running(pid):
    if not pid or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _load_lock_info():
    if not os.path.exists(LOCK_FILE):
        return {}

    try:
        with open(LOCK_FILE, "r") as f:
            raw = f.read().strip()
    except Exception:
        return {}

    if not raw:
        return {}

    try:
        payload = json.loads(raw)
        if isinstance(payload, dict):
            return payload
    except json.JSONDecodeError:
        pass

    try:
        return {"created_at": float(raw)}
    except ValueError:
        return {}


def _write_lock_info():
    payload = {
        "pid": os.getpid(),
        "created_at": time.time(),
    }
    with open(LOCK_FILE, "w") as f:
        json.dump(payload, f)


def _current_process_owns_lock():
    lock_info = _load_lock_info()
    return lock_info.get("pid") == os.getpid()


def _handle_termination(signum, _frame):
    signal_name = signal.Signals(signum).name
    logger.warning("Received %s. Releasing cron lock before exit.", signal_name)
    release_lock()
    raise SystemExit(128 + signum)

def run_pipeline_if_needed(now, state, dry_run=False):
    """Priority 1: Full Pipeline at or after 6:00 AM ET once a day."""
    today_str = now.strftime("%Y-%m-%d")
    
    # Check if we should run it
    if now.hour >= 6:
        if state.get("last_pipeline_date") != today_str:
            failed_today = state.get("pipeline_failure_date") == today_str
            failures_today = int(state.get("pipeline_failures_today", 0) or 0) if failed_today else 0
            last_attempt_ts = float(state.get("last_pipeline_attempt_ts", 0) or 0)
            seconds_since_attempt = now.timestamp() - last_attempt_ts if last_attempt_ts else None

            if failed_today and failures_today >= MAX_PIPELINE_FAILURES_PER_DAY:
                # The budget is spent: nothing further will be attempted today. This
                # is the terminal state that used to be logged on every tick and
                # heard by nobody -- recorded now, and paged on the second such day.
                if not dry_run:
                    health_ledger.record_budget_exhausted(
                        "job:pipeline", today_str,
                        detail=f"{failures_today} failed attempts, "
                               f"max {MAX_PIPELINE_FAILURES_PER_DAY}/day",
                    )
                log_status(
                    logger,
                    "WARN",
                    "Skipping full pipeline after repeated failures",
                    date=today_str,
                    failures=failures_today,
                )
                return False

            if (
                failed_today
                and seconds_since_attempt is not None
                and seconds_since_attempt < PIPELINE_RETRY_COOLDOWN_SECONDS
            ):
                return False

            log_section(logger, "Priority 1 - Full pipeline", date=today_str, dry_run=dry_run)
            pipeline_ok = True
            attempt_ts = now.timestamp()
            if not dry_run:
                try:
                    sys.path.append(BASE_DIR)
                    import run_pipeline
                    pipeline_result = run_pipeline.main()
                    if pipeline_result is False:
                        pipeline_ok = False
                except Exception as e:
                    log_status(logger, "FAIL", "Pipeline failed", error=e)
                    pipeline_ok = False

                # Purge stale player_props and line_movements rows (rolling window)
                # historical_odds is intentionally NOT purged — it's our full-season archive.
                # line_movements_sync_state.json is pruned on the same window by
                # _prune_line_movement_sync_state, so the state never claims a deleted
                # row is still synced. The durable copy of the series is the disk
                # archive written by SnapshotManager._archive_snapshot.
                if pipeline_ok:
                    try:
                        from utils.upsert_market_history import purge_stale_props_history
                        cutoff = purge_stale_props_history()
                        log_status(logger, "OK", "Pruned stale props history", cutoff=cutoff)
                    except Exception as e:
                        log_status(logger, "WARN", "Stale DB cleanup failed", error=e)

            if not pipeline_ok:
                if not dry_run:
                    health_ledger.record_failure(
                        "job:pipeline",
                        "pipeline run reported failure",
                        detail=f"attempt {failures_today + 1} of "
                               f"{MAX_PIPELINE_FAILURES_PER_DAY} today",
                    )
                state["pipeline_failure_date"] = today_str
                state["pipeline_failures_today"] = failures_today + 1
                state["last_pipeline_attempt_ts"] = attempt_ts
                if not dry_run:
                    save_state(state)
                log_status(
                    logger,
                    "WARN",
                    "Full pipeline attempt failed; deferring retry",
                    date=today_str,
                    failures_today=state["pipeline_failures_today"],
                    retry_cooldown_s=PIPELINE_RETRY_COOLDOWN_SECONDS,
                )
                return False

            if not dry_run:
                health_ledger.record_success("job:pipeline")
            state["last_pipeline_date"] = today_str
            # Reset scraped games for the new day
            state["scraped_closing_games"] = []
            state["pipeline_failure_date"] = ""
            state["pipeline_failures_today"] = 0
            state["last_pipeline_attempt_ts"] = attempt_ts
            if not dry_run:
                save_state(state)
            return True
            
    return False

def check_closing_lines(now, state, dry_run=False):
    """Priority 2: Pre-tip props refresh plus local closing archive."""
    if not os.path.exists(SCHEDULE_PATH):
        return False
        
    try:
        with open(SCHEDULE_PATH, 'r') as f:
            sched = json.load(f)
    except Exception as e:
        logger.error(f"Could not load schedule JSON: {e}")
        return False
        
    games_to_scrape = []
    today_str = now.strftime("%Y-%m-%d")
    
    # Safety reset if somehow pipeline didn't reset it
    if state.get("last_pipeline_date") != today_str:
         state["scraped_closing_games"] = []
    
    for game in sched.get("games", []):
        game_id = game.get("game_id")
        deadline_str = game.get("closing_scrape_deadline")
        if not deadline_str or not game_id:
            continue
            
        if game_id in state.get("scraped_closing_games", []):
            continue
            
        try:
            deadline_dt = datetime.fromisoformat(deadline_str)
            if is_within_pregame_window(game, 12, now_et=now):
                games_to_scrape.append({
                    "game_id": game_id,
                    "deadline": deadline_dt,
                    "matchup": game.get("matchup", "Unknown")
                })
        except ValueError:
            pass
            
    if games_to_scrape:
        log_section(
            logger,
            "Priority 2 - Pre-tip props refresh",
            games=len(games_to_scrape),
            matchups=[g["matchup"] for g in games_to_scrape],
            dry_run=dry_run,
        )
        closing_ok = True
        if not dry_run:
            try:
                from utils.game_markets_closing import capture_closing_game_markets
                capture_closing_game_markets([g["game_id"] for g in games_to_scrape])
            except Exception as e:
                log_status(logger, "WARN", "Closing game markets capture failed", error=e)
            try:
                sys.path.append(os.path.dirname(os.path.abspath(__file__)))
                import cron_closing_lines
                # Modify the state of the cron_closing_lines strictly locally if needed,
                # but we will just call scrape_and_shape_odds directly via a wrapper to ensure single run.
                # Since cron_closing_lines.main() manages its own state, it's safer to just call it.
                closing_ok = bool(
                    cron_closing_lines.main(
                        dry_run=False,
                        preselected_games=games_to_scrape,
                    )
                )
            except Exception as e:
                log_status(logger, "FAIL", "Pre-tip props refresh failed", error=e)
                closing_ok = False
                
        if not closing_ok:
            if not dry_run:
                health_ledger.record_failure("job:closing_lines",
                                             "pre-tip props refresh reported failure")
            return False

        for g in games_to_scrape:
            if g["game_id"] not in state["scraped_closing_games"]:
                state["scraped_closing_games"].append(g["game_id"])

        if not dry_run:
            health_ledger.record_success("job:closing_lines")
            save_state(state)
        return [g['matchup'] for g in games_to_scrape]
        
    return False

def run_intraday_if_needed(now, state, dry_run=False):
    """Priority 3: Intraday props refresh plus snapshot sync."""
    last_run = state.get("last_intraday_time", 0)
    current_timestamp = now.timestamp()
    interval_seconds = get_intraday_interval_seconds(now=now)

    if current_timestamp - last_run >= interval_seconds:
        log_section(logger, "Priority 3 - Intraday props refresh", every_s=interval_seconds, dry_run=dry_run)
        intraday_ok = True
        if not dry_run:
            try:
                sys.path.append(os.path.dirname(os.path.abspath(__file__)))
                import cron_line_movement
                intraday_ok = bool(cron_line_movement.run_intraday_refresh())
            except Exception as e:
                log_status(logger, "FAIL", "Intraday props refresh failed", error=e)
                intraday_ok = False

        if not intraday_ok:
            if not dry_run:
                health_ledger.record_failure("job:intraday",
                                             "intraday props refresh reported failure")
            return False
                
        # Anchor the interval to the completion time, not the start time.
        # Otherwise a long-running scrape can immediately retrigger on the next
        # cron tick and create a write-amplification loop.
        state["last_intraday_time"] = time.time()
        if not dry_run:
            health_ledger.record_success("job:intraday")
            save_state(state)
        return True
        
    return False


def run_nba_injury_report_if_needed(now, state, dry_run=False):
    """Priority 4: Hourly official injury report refresh."""
    last_run = state.get("last_nba_injury_report_refresh_time", 0)
    current_timestamp = now.timestamp()
    interval_seconds = get_nba_injury_report_refresh_interval_seconds()

    if current_timestamp - last_run < interval_seconds:
        return False

    # A failing refresh must not retry on every 5-minute tick. The old code returned
    # before advancing last_nba_injury_report_refresh_time, so when NBA moved the
    # injury report page this job fired ~288 times a day and failed every time,
    # spending the proxy budget DraftKings and FanDuel share. Same shape as Priority 1.
    today_str = now.strftime("%Y-%m-%d")
    failed_today = state.get("nba_injury_report_failure_date") == today_str
    failures_today = int(state.get("nba_injury_report_failures_today", 0) or 0) if failed_today else 0
    last_attempt_ts = float(state.get("last_nba_injury_report_attempt_ts", 0) or 0)
    seconds_since_attempt = current_timestamp - last_attempt_ts if last_attempt_ts else None

    if failed_today and failures_today >= MAX_NBA_INJURY_REPORT_FAILURES_PER_DAY:
        # The 2026-11-20 incident lived here for three days: this exact branch, on
        # every five-minute tick, writing a WARN that nothing read.
        if not dry_run:
            health_ledger.record_budget_exhausted(
                "scraper:nba_injury_report", today_str,
                detail=f"{failures_today} failed attempts, "
                       f"max {MAX_NBA_INJURY_REPORT_FAILURES_PER_DAY}/day",
            )
        log_status(
            logger,
            "WARN",
            "Skipping NBA injury report after repeated failures",
            date=today_str,
            failures=failures_today,
        )
        return False

    if (
        failed_today
        and seconds_since_attempt is not None
        and seconds_since_attempt < NBA_INJURY_REPORT_RETRY_COOLDOWN_SECONDS
    ):
        return False

    log_section(
        logger,
        "Priority 4 - NBA injury report refresh",
        every_s=interval_seconds,
        dry_run=dry_run,
    )

    injury_ok = True
    # Row count carried out of the try block: a refresh that "succeeds" with zero
    # player rows is the failure mode that looks healthy from every other angle,
    # and three in a row is an incident (see utils/health_ledger.py).
    injury_rows = None
    if not dry_run:
        try:
            from scrapers import fetch_nba_injury_report

            result = fetch_nba_injury_report.refresh_nba_injury_report_if_needed(
                output_path=Path(NBA_INJURY_REPORT_PATH),
                schedule_path=Path(SCHEDULE_PATH),
                min_refresh_interval_seconds=interval_seconds,
            )
            payload = result.get("payload") if isinstance(result, dict) else {}
            # Only evidence when there are games to report on AND the league has
            # actually released the report for them: zero player rows is the correct
            # answer both on a gameless day and in the hours before every team's
            # report is due (every team still shows NOT YET SUBMITTED), and three of
            # those in a row is the empty-streak threshold. Without the second check,
            # the pre-deadline window on every game day -- not just a real break --
            # trips the same "broken" promotion as the 2026-11-20 incident.
            game_count = (payload or {}).get("game_count") or 0
            not_submitted_teams = (payload or {}).get("not_submitted_team_count") or 0
            injury_rows = (
                None
                if not game_count or not_submitted_teams >= 2 * game_count
                else (payload or {}).get("player_row_count")
            )
            log_status(
                logger,
                "OK",
                "NBA injury report ready",
                refreshed=bool(result.get("refreshed")) if isinstance(result, dict) else False,
                games=(payload or {}).get("game_count", 0),
                player_rows=(payload or {}).get("player_row_count", 0),
                not_submitted_teams=(payload or {}).get("not_submitted_team_count", 0),
            )

            try:
                from utils.upsert_nba_injury_report import upsert_nba_injury_report_from_file

                upsert_nba_injury_report_from_file(NBA_INJURY_REPORT_PATH)
            except Exception as e:
                log_status(logger, "WARN", "nba_injury_reports_current sync failed", error=e)
        except Exception as e:
            log_status(logger, "FAIL", "NBA injury report refresh failed", error=e)
            health_ledger.record_failure("scraper:nba_injury_report", e)
            injury_ok = False

    if not injury_ok:
        state["nba_injury_report_failure_date"] = today_str
        state["nba_injury_report_failures_today"] = failures_today + 1
        state["last_nba_injury_report_attempt_ts"] = current_timestamp
        if not dry_run:
            save_state(state)
        log_status(
            logger,
            "WARN",
            "NBA injury report attempt failed; deferring retry",
            date=today_str,
            failures_today=state["nba_injury_report_failures_today"],
            retry_cooldown_s=NBA_INJURY_REPORT_RETRY_COOLDOWN_SECONDS,
        )
        return False

    if not dry_run:
        health_ledger.record_success("scraper:nba_injury_report", rows=injury_rows)
    state["last_nba_injury_report_refresh_time"] = time.time()
    state["nba_injury_report_failure_date"] = ""
    state["nba_injury_report_failures_today"] = 0
    state["last_nba_injury_report_attempt_ts"] = 0
    if not dry_run:
        save_state(state)
    return True


def run_action_network_if_needed(now, state, dry_run=False):
    """Priority 5: Hourly spreads/totals refresh from Action Network."""
    last_run = state.get("last_action_network_refresh_time", 0)
    current_timestamp = now.timestamp()
    interval_seconds = get_action_network_refresh_interval_seconds()

    if current_timestamp - last_run < interval_seconds:
        return False

    log_section(
        logger,
        "Priority 5 - Action Network markets refresh",
        every_s=interval_seconds,
        dry_run=dry_run,
    )

    action_ok = True
    if not dry_run:
        try:
            from scrapers import fetch_action_network_odds as action_network_odds

            result = action_network_odds.refresh_action_network_odds_if_needed(
                output_path=Path(ACTION_NETWORK_PATH),
                schedule_path=Path(SCHEDULE_PATH),
                min_refresh_interval_seconds=interval_seconds,
            )
            payload = result.get("payload") if isinstance(result, dict) else {}
            # Only evidence when there are games to report on: an injury report
            # with zero player rows is the correct answer on a gameless day, and
            # three of those in a row is the empty-streak threshold.
            injury_rows = ((payload or {}).get("player_row_count")
                           if (payload or {}).get("game_count") else None)
            log_status(
                logger,
                "OK",
                "Action Network markets ready",
                refreshed=bool(result.get("refreshed")) if isinstance(result, dict) else False,
                games=(payload or {}).get("matched_game_count", 0),
                schedule_games=(payload or {}).get("schedule_game_count", 0),
            )

            try:
                from utils.upsert_game_markets import upsert_game_markets_from_file

                upsert_game_markets_from_file(ACTION_NETWORK_PATH)
            except Exception as e:
                log_status(logger, "WARN", "game_markets_current sync failed", error=e)
        except Exception as e:
            log_status(logger, "FAIL", "Action Network markets refresh failed", error=e)
            health_ledger.record_failure("job:action_network", e)
            action_ok = False

    if not action_ok:
        return False

    state["last_action_network_refresh_time"] = time.time()
    if not dry_run:
        health_ledger.record_success("job:action_network")
        save_state(state)
    return True


def refresh_game_status_if_needed(now, state, dry_run=False):
    """Lightweight games table refresh for LIVE/FINAL status."""
    last_run = state.get("last_game_status_refresh_time", 0)
    current_timestamp = now.timestamp()
    interval_seconds = get_game_status_refresh_interval_seconds()

    if current_timestamp - last_run < interval_seconds:
        return False

    log_section(
        logger,
        "Game status refresh",
        every_s=interval_seconds,
        dry_run=dry_run,
    )

    refresh_ok = True
    # Falling back to the cached snapshot keeps the tick alive but did not refresh
    # anything, so it must not be recorded as a success -- that is how a dead
    # upstream hides behind a file that is still on disk.
    served_from_cache = False
    if not dry_run:
        try:
            from scrapers import fetch_todays_games as schedule

            df, raw_data = schedule.get_dashboard_data()

            games_path = os.path.join(DATA_DIR, "nba_dashboard_games.json")
            with open(games_path, "w") as f:
                json.dump(raw_data, f, indent=2, default=str)
            with open(SCHEDULE_PATH, "w") as f:
                json.dump({"games": raw_data}, f, indent=2, default=str)

            schedule.upsert_games_to_db(raw_data)
            log_status(
                logger,
                "OK",
                "Game status refresh complete",
                games=len(df),
            )
        except Exception as e:
            cached_schedule_exists = False
            try:
                with open(SCHEDULE_PATH, "r", encoding="utf-8") as handle:
                    payload = json.load(handle)
                    cached_schedule_exists = isinstance(payload, dict) and isinstance(payload.get("games"), list)
            except Exception:
                cached_schedule_exists = False

            if cached_schedule_exists:
                served_from_cache = True
                log_status(
                    logger,
                    "WARN",
                    "Game status refresh failed; using cached schedule snapshot",
                    error=e,
                    cached_schedule_path=SCHEDULE_PATH,
                )
            else:
                log_status(logger, "FAIL", "Game status refresh failed", error=e)
                refresh_ok = False

            if not dry_run:
                health_ledger.record_failure(
                    "job:game_status", e,
                    detail="served from cached schedule snapshot" if served_from_cache
                           else "no cached snapshot available",
                )

    if refresh_ok:
        state["last_game_status_refresh_time"] = time.time()
        if not dry_run:
            if not served_from_cache:
                health_ledger.record_success("job:game_status")
            save_state(state)

    return refresh_ok

def check_mutual_exclusion():
    global _LOCK_REGISTERED
    if os.path.exists(LOCK_FILE):
        try:
            lock_info = _load_lock_info()
            lock_pid = lock_info.get("pid")

            if lock_pid and _is_pid_running(lock_pid):
                log_status(
                    logger,
                    "SKIP",
                    "Master cron run skipped; active instance holds lock",
                    pid=lock_pid,
                )
                return False

            if lock_pid and not _is_pid_running(lock_pid):
                log_status(logger, "WARN", "Removing orphaned cron lock", pid=lock_pid)
                os.remove(LOCK_FILE)
            else:
                mtime = os.path.getmtime(LOCK_FILE)
                if time.time() - mtime > LOCK_STALE_SECONDS:
                    log_status(logger, "WARN", "Removing stale cron lock")
                    os.remove(LOCK_FILE)
                else:
                    log_status(logger, "SKIP", "Master cron run skipped; active lock file present")
                    return False
        except Exception:
            return False
            
    # Create lock file
    try:
        _write_lock_info()
        if not _LOCK_REGISTERED:
            atexit.register(release_lock)
            signal.signal(signal.SIGTERM, _handle_termination)
            signal.signal(signal.SIGINT, _handle_termination)
            _LOCK_REGISTERED = True
        return True
    except Exception as e:
        log_status(logger, "FAIL", "Could not create cron lock", error=e)
        return False

def release_lock():
    if os.path.exists(LOCK_FILE) and _current_process_owns_lock():
        try:
            os.remove(LOCK_FILE)
        except Exception:
            pass

def _close_out_tick(dry_run=False, healthy=True):
    """Health bookkeeping that must happen however the tick ended.

    Three things, in this order, each independently guarded so none of them can
    take the scheduler down with it:

      1. Record that the scheduler ran at all. `job:master_cron` going stale is the
         only in-band evidence that cron itself has stopped.
      2. Classify every unit and push anything that has crossed from "failing" to
         "will not fix itself". This is why it lives in a finally: main() returns
         early after whichever job ran, so no single job's path can be trusted to
         reach it.
      3. Check in with the external dead-man's switch, which is the half of the
         monitoring that still works when the VM does not.
    """
    if dry_run:
        return
    try:
        if healthy:
            health_ledger.record_success("job:master_cron")
    except Exception as exc:
        logger.warning("health: could not record scheduler tick: %s", exc)
    try:
        health_monitor.evaluate_and_notify()
    except Exception as exc:
        logger.warning("health: evaluation failed: %s", exc)
    try:
        health_monitor.heartbeat(healthy=healthy)
    except Exception as exc:
        logger.warning("health: heartbeat failed: %s", exc)


def main(dry_run=False, mock_time=None):
    if not check_mutual_exclusion():
         # Deliberately no heartbeat: a tick that could not get the lock did no
         # work, and claiming otherwise would let a permanently stuck lock look
         # like a healthy scheduler. The lock self-clears after 45 minutes, which
         # is inside any sane heartbeat grace window.
         return

    tick_healthy = True
    try:
        now = mock_time if mock_time else get_et_now()
        
        state = load_state()
        
        # Check Priority 1
        ran_pipeline = run_pipeline_if_needed(now, state, dry_run=dry_run)
        if ran_pipeline:
            return

        refresh_game_status_if_needed(now, state, dry_run=dry_run)

        # Check Priority 4
        ran_injury_report = run_nba_injury_report_if_needed(now, state, dry_run=dry_run)
        if ran_injury_report:
            return

        # Check Priority 2
        ran_closing = check_closing_lines(now, state, dry_run=dry_run)
        if ran_closing:
            return
            
        # Check Priority 3
        ran_intraday = run_intraday_if_needed(now, state, dry_run=dry_run)
        if ran_intraday:
            return

        # Check Priority 5
        ran_action_network = run_action_network_if_needed(now, state, dry_run=dry_run)
        if ran_action_network:
            return

        logger.debug("No priority matched at this time.")

    except BaseException:
        # An exception escaping the job functions means the tick itself is broken,
        # not just one upstream. Say so to the dead-man's switch and re-raise.
        tick_healthy = False
        raise
    finally:
        _close_out_tick(dry_run=dry_run, healthy=tick_healthy)
        release_lock()

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true", help="Don't actually scrape, just log intent.")
    parser.add_argument(
        "--mock-time",
        type=parse_mock_time,
        help="Simulate an ET time in ISO format, e.g. 2026-03-18T21:20:00",
    )
    args = parser.parse_args()
    
    main(dry_run=args.dry_run, mock_time=args.mock_time)
