<!-- Generated: 2026-12-02 | Files scanned: 439 | Token estimate: ~750 -->

# Data Model & Supabase Codemap

**Last Updated:** 2026-12-02

## Supabase Tables (Core Schema)

| Table | Purpose | Rows | Updated By | Reads |
|-------|---------|------|-----------|-------|
| `players` | Master roster (nba_id, name, position, team, height, weight) | ~600 | aggregator | bootstrap.ts, all routes |
| `player_props` | Daily sportsbook lines (player_id, stat_type, line, odds, book) | ~50K/day | upsert_props.py | player.ts |
| `edge_scores_current` | Intraday top N picks (rank, signal_score, pick_status) | ~15–50 | edge_score.py | edge.ts |
| `line_movements` | Ephemeral intraday odds changes (delta-encoded) | 50–100/day | snapshot_manager.py | —(in-memory on frontend) |
| `pick_ledger` | Durable pick history + grading (created_at, game_date, resolved_at, clv) | ~1K/season | pick_ledger.py | track-record.ts |
| `game_markets` | Per-game market status + closing lines (game_id, game_date, closed_at) | ~300/season | upsert_game_markets.py | games.ts |
| `season_splits` | Per-opponent player aggregates (opponent, games_vs, pts_avg, etc.) | ~2M | aggregator | season-splits.ts |
| `players_roster_membership` | Current team-player link (season, player_id, team, is_current) | ~600 | roster_sync.py | — |
| `player_measurements` | Height + weight (nba_id, height_inches, weight_lbs) | ~600 | season_stats_scrape.py | players seed |
| `cron_state` | Scheduler state (job_id, last_run, next_run, state_json) | 3–5 | master_cron.py | master_cron.py |
| `pipeline_health` | Failure tracking (unit, status, last_success, consecutive_failures) | ~40 units | health_ledger.py | health_monitor.py, /api/edge |
| `nba_game_logs` | Historical per-game logs (player_id, game_date, pts, reb, ast, etc.) | ~100K/season | gamelogs.py | archive.ts (soft-deleted) |
| `nba_injury_report` | Player status + notes (nba_id, status, date, reason, return_date) | ~100/day | upsert_nba_injury_report.py | edge_score.py |

## Relationships

```
players (master roster)
  ├─ 1:∞ player_props (today's lines)
  ├─ 1:∞ player_measurements (height/weight)
  ├─ 1:∞ nba_game_logs (historical per-game)
  └─ 1:∞ season_splits (per-opponent aggregates)

game_markets (each game)
  ├─ 1:∞ player_props (props in that game)
  └─ Has closing_line_time (pre_game capture)

pick_ledger (each pick)
  ├─ References player_id + game_date
  └─ Graded against nba_game_logs box score

edge_scores_current (intraday top N)
  └─ References player_id + game_date

line_movements (ephemeral, rolling window)
  └─ Delta-encoded snapshots (synced to Supabase, archived to disk)

cron_state (scheduler state machine)
  └─ Serialized job_state (JSON)

pipeline_health (failure tracking)
  └─ One row per monitored unit
```

## Migration History (Chronological)

| Date | File | Changes | Notes |
|------|------|---------|-------|
| 2026-03-21 | `20260321_public_dashboard_readonly_rls.sql` | Create public RLS policies; dashboard read-only access | Initial public schema |
| 2026-03-29 | `20260329_dashboard_query_indexes.sql` | Add indexes on player_id, game_date, sportsbook | Performance baseline |
| 2026-04-01 | `20260401_edge_scores_current.sql` | Create edge_scores_current table (intraday picks) | Signal Score v1 |
| 2026-10-19 | `20261019_cron_state.sql` | Create cron_state table (scheduler persistence) | Master cron tracking |
| 2026-10-21 | `20261021_game_markets_closing.sql` | Create game_markets table (closing line capture) | Pre-game snapshot |
| 2026-10-21 | `20261021_players_roster_membership.sql` | Create players_roster_membership (current team link) | Season roster tracking |
| 2026-10-22 | `20261022_season_splits.sql` | Create season_splits (per-opponent aggregates) | Opponent-specific stats |
| 2026-11-23 | `20261123_pipeline_health.sql` | Create pipeline_health (failure ledger + incident promotion) | Health monitoring v1 |
| 2026-11-24 | `20261124_player_measurements.sql` | Create player_measurements (height + weight) | Similar players archetype |
| 2026-12-02 | `20261202_pick_ledger.sql` | Create pick_ledger (durable picks + CLV grading) | Track record panel |

## Critical Contracts

### players Table
- **Source of Truth:** aggregator.py upserts after every daily run
- **Seed:** nba_id, name, position, team, height_inches (from playerindex), weight_lbs
- **Updated:** created_at (first seen), updated_at (each pipeline run)
- **Cardinality:** ~600 active per season (soft-deleted rows remain searchable)

### player_props Table
- **Source of Truth:** upsert_props.py from odds CSVs (DK + FD + PP)
- **Key:** (player_id, stat_type, sportsbook, game_date)
- **Life Cycle:** Created at scrape time, updated on line changes, unchanged post-game
- **Archive:** Rows persist year-round; soft-deleted season predates before next season starts

### edge_scores_current Table
- **Source of Truth:** edge_score.py (run_edge_score_refresh)
- **Key:** (player_id, game_date, stat_type)
- **Updated:** Every refresh (pipeline, intraday, pre_game)
- **Rows:** Top N (default 15, configurable EDGE_SCORE_LIMIT)
- **Dedup:** State in edge_score_notification_state.json (local); alerts guard against repeat posts

### pick_ledger Table
- **Source of Truth:** pick_ledger.py during edge_score.py run
- **Key:** created_at timestamp (unique per pick)
- **Status:** pending → open (game started) → resolved (box score available) → graded (CLV computed)
- **Durable:** Never deleted; graded rows stay for track-record history
- **Grading:** Next day, after box scores complete (EDGE_SCORE_RESULTS_RECAP_GRACE_HOURS timeout)

### cron_state Table
- **Source of Truth:** Supabase; local JSON cache for fast reads
- **Fallback:** File-only if Supabase unavailable (safe on new deploy)
- **Serialization:** state_json holds job_id, last_run, next_run, scheduler fields
- **Lock File:** backend/logs/master_cron.lock (45 min stale timer)

### pipeline_health Table
- **Source of Truth:** health_ledger.py
- **Local Cache:** backend/data/current/pipeline_health.json
- **Columns:** unit, status (healthy/warn/broken), consecutive_failures, last_success, last_failure, last_notified
- **Promotion:** 3+ consecutive failures + duration floor → `broken` → ntfy push
- **Terminal States:** Scheduler exhausted retries, staleness window exceeded, 3 empty successes

## Read-Only Access (RLS)

**Policy:** public.dashboard_readonly_policy
- Grants SELECT on most tables
- Prevents INSERT/UPDATE/DELETE from frontend
- Service key (backend) bypasses RLS entirely

**Token-Gated Routes:**
- Issued by `api/access.ts` (HttpOnly cookie)
- Verified in `api/player.ts`, `api/archive.ts`, `api/season-splits.ts`
- Prevents unauthorized heavy-detail fetches

## Load Implications

| Operation | Frequency | Impact | Mitigation |
|-----------|-----------|--------|-----------|
| player_props upsert | Daily 1× | O(50K) rows | Batch insert, non-blocking |
| edge_scores refresh | 3× daily (pipeline, intraday, pre_game) | Rewrite top N | Only 15–50 rows |
| line_movements delta | Every 5 min (intraday) | ~5KB per snapshot | Delta-encoded (was O(N²) TOAST before 2026-11-23) |
| pick_ledger append | Every refresh | ~1–10 rows | Append-only, no updates |
| season_splits upsert | Daily 1× | ~2M rows (~6GB indexed) | Batch, non-blocking, cached |

**2026-11-23 Incident:** line_movements full-snapshot rewrites caused O(N²) jsonb WAL cost; migrated to delta encoding.

## Scraper Data Flow to Tables

```
Odds Scrapers (DK, FD, PP)
  ↓ CSVs: draftkings.csv, fanduel.csv, prizepicks.csv
  ↓ upsert_props.py
  ↓ player_props table

Schedule Scraper
  ↓ JSON: today_schedule.json
  ↓ upsert_games_to_db()
  ↓ game_markets table (non-fatal)

Season Stats Scraper
  ↓ CSV: season_stats.csv
  ↓ aggregator + upsert_players()
  ↓ players table

Game Logs Scraper
  ↓ CSV: gamelogs_<SEASON>.csv
  ↓ Lazy-loaded by prior_season.py
  ↓ nba_game_logs table (soft-deleted after season)

Edge Score
  ↓ Grades pick_ledger rows against nba_game_logs
  ↓ Updates pick_ledger.resolved_at, p_over, implied_clv
```

## Performance Notes

- **Indexes on:** player_id, game_date, sportsbook, unit (pipeline_health)
- **Cache:** Routes use sMaxAge + stale-while-revalidate + stale-if-error
- **Lazy Loading:** Heavy detail (logs, projections) fetched on-demand by routes
- **CDC:** No real-time subscriptions; frontend polls every 15–60 sec (depends on route)
