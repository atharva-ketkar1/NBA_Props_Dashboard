<!-- Generated: 2026-12-02 | Files scanned: 439 | Token estimate: ~950 -->

# Backend Pipeline Codemap

**Last Updated:** 2026-12-02  
**Entry Points:** `backend/run_pipeline.py`, `backend/cron_jobs/master_cron.py`

## 14 Scrapers (Sequential, Memory Safe)

Registered in `run_pipeline.py:main()` lines 379–395. Order: Schedule → Zones → Odds → Stats → Logs → Boxscores.

| Scraper | Module | Critical | Output Path | Purpose |
|---------|--------|----------|-------------|---------|
| Schedule | `scrapers/fetch_todays_games.py` | YES | `today_schedule.json` | NBA game calendar + team rosters |
| Shooting Zones | `scrapers/shooting_zones.py` | — | `shooting_zones.json` | Player court heatmaps |
| Assist Zones | `scrapers/assist_zones.py` | — | `assist_zones.json` | Assisted shot clusters |
| Opp Assist Zones | `scrapers/opp_assist_zones.py` | — | `opp_assist_zones.json` | Team assist defense |
| Opp Def Zones | `scrapers/opp_def_zones.py` | — | `opp_def_zones.json` | Opponent perimeter defense |
| Opp Team Advanced | `scrapers/opp_team_advanced.py` | — | `opp_team_advanced.json` | Pace, def rating, positional points |
| Shot Type Analysis | `scrapers/shot_type_analysis.py` | — | `shot_type_analysis.json` | 2pt/3pt/FT mix |
| Opp Shot Type | `scrapers/opp_shot_type_analysis.py` | — | `opponent_defensive_ranks.json` | Team defensive rankings by type |
| Play Type Analysis | `scrapers/play_type_analysis.py` | — | `play_type_analysis.json` | Isolation, pick-and-roll, cuts, etc. |
| DraftKings | `scrapers/fetch_odds_draftkings.py` | — | `draftkings.csv` | Player prop lines |
| FanDuel | `scrapers/fetch_odds_fanduel.py` | — | `fanduel.csv` | Player prop lines |
| PrizePicks | `scrapers/fetch_odds_prizepicks.py` | — | `prizepicks.csv` | Player prop lines (ENABLE_PRIZEPICKS) |
| Season Stats | `scrapers/season_stats_scrape.py` | YES | `season_stats.csv` | Cumulative player stats (PLAYER_ID, TEAM, etc.) |
| Game Logs | `scrapers/gamelogs.py` | — | `gamelogs_<SEASON>.csv` | Per-game historical stats (soft failure = continue) |
| Boxscores | `scrapers/boxscores.py` | — | `boxscores.json` | Today's box score results (async fetch) |

## Aggregator Pipeline

**Entry:** `run_pipeline.py:main()` line 460  
**Module:** `backend/utils/aggregator.py:run_aggregation()`

```
Input paths (14 artifacts):
  stats_path, dk_path, fd_path, pp_path, logs_path,
  shooting_path, assists_path, opp_assist_path, opp_def_path,
  opp_team_advanced_path, games_path, shot_type_path,
  opp_shot_type_path, play_type_path, boxscores_path

  ↓

PlayerMatcher (utils/player_matcher.py)
  Fuzzy + team-aware disambiguation of sportsbook vs NBA names

  ↓

Feature Engineering
  • Composite stats (PTS+REB+AST, STL+BLK, etc.)
  • Opponent overlays (defense strength vs target opponent)
  • Spatial features (shooting zones, play-type distribution)
  • Usage vacuums (teammates out, rest bounces)
  • Injury availability weights (Questionable = 58% play rate)

  ↓

Supabase Upsert (non-fatal)
  • players table (nba_id, name, position, team, etc.)
  • season_splits table (per-opponent aggregates)

  ↓

Output: master_feed.json
  Canonical player object: {
    "player_id": {...stats, composites, opponent_overlays...},
    ...
  }
```

## Signal Score (Edge Score Refresh)

**Called from:** 3 places
- `run_pipeline.py` line 576 → `refresh_label="pipeline"`
- `cron_jobs/cron_line_movement.py` → `refresh_label="intraday"` (after each odds snapshot)
- `cron_jobs/cron_closing_lines.py` → `refresh_label="pre_game"` (pre-tip capture)

**Module:** `backend/utils/edge_score.py` (~7,000 lines)

```
run_edge_score_refresh(refresh_label)
  ↓
Load master_feed.json + ML model predictions
  ↓
For each game/player combination:
  • Fetch injury report (utils/upsert_nba_injury_report.py)
  • Apply injury/rest/blowout adjustments (after ML, not inside)
  • Compute composite scoring (normalized across available books)
  • Compare to market implied probability
  • Rank by signal strength
  ↓
Dedup state (edge_score_notification_state.json)
  Track what's been alerted, avoid re-posting same pick
  ↓
Discord posts (if score ≥ EDGE_SCORE_DISCORD_MIN_SIGNAL_SCORE)
  Webhook URLs from env (EDGE_SCORE_DISCORD_*):
  • EDGE_SCORE_DISCORD_WEBHOOK_URL (main alert channel)
  • EDGE_SCORE_DISCORD_PREVIEW_WEBHOOK_URL (below-threshold preview)
  • EDGE_SCORE_DISCORD_TRACKER_WEBHOOK_URL (intraday edit log)
  • EDGE_SCORE_DISCORD_RESULTS_WEBHOOK_URL (next-day grading)
  ↓
Supabase Upsert
  • edge_scores_current table (intraday top N picks)
  • pick_ledger table (durable, graded for CLV next day)
  ↓
Result Recap Grading (next day, waits for box scores)
```

## ML Inference Pipeline

**Module:** `backend/utils/ml_inference.py`

```
get_ml_predictor() [singleton]
  Loads CatBoost model from prop_modeling/exported_regression_model/
  (~69 features, trained on historical player-game logs)
  ↓
Predict for tonight's slate:
  • Per-player quantile projections (0.05, 0.25, 0.50, 0.75, 0.95)
  • Baseline from same-season games or prior season (early season blend)
  ↓
Adjustment Layer (after model, not inside):
  • Usage vacuums (injured teammate absence)
  • Blowout penalties (minutes reduction if game spreads wide)
  • Rest bounces (extra minutes if back-to-back eligible)
  • Injury discount (Questionable player = P(plays) * projection)
```

**Early-Season Fallback:**
- Player < 3 same-season games → `utils/prior_season.py` shrinks toward `archive_gamelogs`
- Prior history cached in `run_pipeline.py` before scoring (1 min warm-up)

## Scheduler & State Management

**Module:** `backend/cron_jobs/master_cron.py` (runs every 5 min on VM)

```
Lock file: backend/logs/master_cron.lock (stale after 45 min)
  ↓
Job Selection (one per tick):
  1. Daily Pipeline (after 6:00 AM ET)
     → run_pipeline.py:main()
  2. Closing-Line Capture (pre-tip window)
     → cron_closing_lines.py (pre_game snapshot)
  3. Intraday Line-Movement Snapshot (during games)
     → cron_line_movement.py
  ↓
State Persistence:
  • Primary: Supabase table cron_state (source of truth)
  • Cache: Local JSON file (backend/cron_state.json)
  • Fallback: file-only if Supabase unavailable
```

**Snapshots (Two Homes, Different Shapes):**
- **Local**: `line_movements_today.json` (every snapshot verbatim, rolled at midnight)
- **Supabase**: `line_movements` table (delta-encoded: only lines that moved since last snap)
- **Archive**: `backend/data/archive/line_movements/<date>.json` (durable, never purged)

## Failure Alerting & Health Monitoring

**Three separate modules (by design):**

| Module | Responsibility | Sends? |
|--------|-----------------|--------|
| `utils/health_ledger.py` | Record successes/failures, promotion rule (3+ consecutive + duration floor), terminal states | No |
| `utils/alert_push.py` | Transport (ntfy.sh), wording, heartbeat | Yes |
| `utils/health_monitor.py` | Glue; called once per `master_cron` tick | Coordinates |

**Unit Registry** (`health_ledger.py:UNITS`):
- `scraper:*` (14 scrapers)
- `sync:supabase_props` (daily props upload)
- `score:edge_refresh` (signal score)
- `cron:*` (intraday jobs)
- etc.

**Promotion to Incident:**
- 3+ consecutive failures AND duration ≥ cadence-scaled floor, OR
- Scheduler exhausted daily retry budget on 2 separate days, OR
- 3 consecutive successes returning zero rows, OR
- No success within staleness window

**Alert Destinations:**
- **ntfy** (HEALTH_NTFY_TOPIC) — one push on open, hourly reminders, one on recovery
- **healthchecks.io** (HEALTH_HEARTBEAT_URL) — proves VM is alive (only part that works when VM is down)

## Utilities & Supporting Code

| Module | Purpose |
|--------|---------|
| `utils/odds_csv.py` | Write odds CSVs atomically, preserve on empty |
| `utils/http_client.py` | Proxy support (PROXY_*), rate limiting, circuit breaker |
| `utils/player_matcher.py` | Fuzzy matching sportsbook names to NBA names |
| `utils/player_index.py` | Static NBA player registry (name, position, team, ID) |
| `utils/injury_availability.py` | P(plays) table per status (Questionable = 58.1%) |
| `utils/supabase_client.py` | Service key client, upsert/query wrappers |
| `utils/cron_state_store.py` | Supabase ↔ file-system cache for scheduler state |
| `utils/snapshot_manager.py` | Line movement snapshot archival to disk |
| `utils/book_toggles.py` | Sportsbook stale-data cutoff checks |
| `utils/prior_season.py` | Lazy-load historical player logs (early season baseline) |
| `utils/pick_ledger.py` | Durable pick recording, CLV tracking |
| `utils/game_markets_closing.py` | Pre-tip market closing detection |
| `utils/intraday_schedule.py` | Carry forward active games into next snapshot window |

## Dependencies

| Package | Used for | Version |
|---------|----------|---------|
| `pandas` | Data frames (scraper output, aggregation) | — |
| `numpy` | Feature engineering (CatBoost features) | — |
| `requests` | HTTP scraping (NBA, sportsbooks) | — |
| `catboost` | ML inference (quantile regression) | 1.2.10 |
| `supabase` | DB client | — |
| `python-dotenv` | Load .env (backend/.env → webhook URLs) | — |
| `pytest` | Test runner | — |

**Note:** `backend_old/`, `frontend_old/`, `Propsmadness-Mock-UI/` are dead reference code (kept for comparison, not maintained).
