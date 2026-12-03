<!-- Generated: 2026-12-02 | Files scanned: 439 | Token estimate: ~600 -->

# External Dependencies & Internal Libraries

**Last Updated:** 2026-12-02

## External Services (Production Dependencies)

### Supabase (PostgreSQL + Auth)
- **Role:** Source of truth for all durable data (players, props, pick ledger, health state)
- **Credentials:** Service key in `backend/.env` (SUPABASE_URL, SUPABASE_SERVICE_KEY)
- **Tables:** 13 tables (see data.md)
- **Migration Path:** Migrations in `supabase/migrations/` applied by hand; code tolerates missing tables
- **Downtime Handling:** 
  - Frontend falls back to stale-while-revalidate from CDN edge
  - Backend continues on local artifacts; upsert marked non-fatal
  - Next run retries props sync (bounded by MAX_PIPELINE_FAILURES_PER_DAY)

### Discord Webhooks
- **Role:** Alert channel for Signal Score picks (top 15)
- **Env Vars:**
  - `EDGE_SCORE_DISCORD_WEBHOOK_URL` — main alert channel
  - `EDGE_SCORE_DISCORD_PREVIEW_WEBHOOK_URL` — below-threshold preview (off by default)
  - `EDGE_SCORE_DISCORD_TRACKER_WEBHOOK_URL` — intraday edit log
  - `EDGE_SCORE_DISCORD_RESULTS_WEBHOOK_URL` — next-day grading
  - `EDGE_SCORE_DISCORD_LOG_WEBHOOK_URL` — fallback for tracker
- **Called From:** `edge_score.py:_post_to_discord()` (called 3 times per day min)
- **Failure Handling:** Silent drop (not fatal to pipeline); pick_ledger remains durable
- **Important:** Set to empty string locally (not unset!) to prevent live webhook re-arm via dotenv

### ntfy.sh (Push Notifications)
- **Role:** Health alert transport (failure incidents, recovery)
- **Env Var:** `HEALTH_NTFY_TOPIC` (blank = disabled)
- **Called From:** `alert_push.py:push_ntfy()` (once per incident open/recovery, hourly reminders)
- **Why Not Discord:** Alarms in read-for-fun channel get scrolled past; ntfy is dedicated
- **Contract:** Topic name is the credential (like API key)

### healthchecks.io (Uptime Monitoring)
- **Role:** Proves VM is alive (only monitoring that works when VM is down)
- **Env Var:** `HEALTH_HEARTBEAT_URL`
- **Called From:** `alert_push.py:send_heartbeat()` (once per master_cron tick)
- **Contract:** Simple GET; 2min timeout = incident
- **Note:** GitHub Actions watchdog has separate heartbeat secret

### Oracle Cloud VM (Linux)
- **Role:** Runs pipeline + cron scheduler
- **Specs:** 11 GiB RAM, 4 vCPU (Ampere A1 Compute, free tier)
- **Cron:** `master_cron.py` runs every 5 min
- **Deployment:** git pull (single-branch deploy; main only)
- **Data:** Persistent `/home/ubuntu/nba/backend/data/`
- **State:** Logs in `backend/logs/`, pipeline state in Supabase

### Vercel (Frontend Hosting & Serverless)
- **Role:** React app + 11 serverless routes (api/*)
- **Env Vars:** VITE_USE_DB (true=DB mode), VITE_API_BASE_URL (JSON mode fallback)
- **Deployment:** Auto-deploy on push to main (GitHub Actions)
- **Functions:** `frontend/api/*.ts` run on-demand, cold starts ~100ms
- **Storage:** Artifacts in `/opt/builddirs/` (no persistent FS)
- **Cache:** Vercel's CDN edge caches per route (sMaxAge, stale-while-revalidate)

### NBA Stats APIs
- **stats.nba.com** — Season stats (season_stats_scrape.py), boxscores (live scores)
- **nba.com** — Injury report (fetch_nba_injury_report.py)
- **Via http_client.py:** Proxy support (PROXY_*), rate limiting, circuit breaker
- **Fallback:** Existing local artifacts on repeated failure

### Sportsbook APIs (Rate-Limited)
- **DraftKings** — Fetch via http_client.py (PROXY_DRAFTKINGS optional)
- **FanDuel** — Fetch via http_client.py (PROXY_FANDUEL optional)
- **PrizePicks** — Behind ENABLE_PRIZEPICKS flag; needs live cookie/CSRF (fetch_odds_prizepicks.py)
- **ActionNetwork** — Consensus lines (fetch_action_network_odds.py, optional)
- **Circuit Breaker:** 3 failures → 10 min cooldown; stat-code dependent (443 IP ban vs 429 rate limit)

### CatBoost (ML)
- **Model:** `backend/prop_modeling/exported_regression_model/`
- **Task:** Quantile regression (5 quantiles: 0.05, 0.25, 0.50, 0.75, 0.95)
- **Features:** ~69 (z-scored player stats, opponent defense, play-type dist, etc.)
- **Training:** Colab notebook (`notebooks/retrain_on_colab.ipynb`); CPU-only (MultiQuantile loss)
- **Versioning:** Provenance stamped (git_sha, training_date, training_dataset sha256)
- **Fallback:** Cold model falls back to prior_season.py shrinkage (early-season blend)

## Internal Shared Libraries

### Python Backend Utilities

| Module | Purpose | Callers |
|--------|---------|---------|
| `utils/supabase_client.py` | Supabase admin client (service key) | aggregator, all upsert_* modules |
| `utils/http_client.py` | HTTP requests w/ proxy + circuit breaker | All scrapers |
| `utils/player_matcher.py` | Fuzzy match sportsbook vs NBA names | aggregator, edge_score |
| `utils/player_index.py` | Static NBA roster + position + team + height/weight | aggregator, season_stats |
| `utils/injury_availability.py` | P(plays) table per status (Questionable = 58.1%) | ml_inference, edge_score |
| `utils/prior_season.py` | Lazy-load archive_gamelogs + early-season blend | ml_inference, run_pipeline |
| `utils/ml_inference.py` | CatBoost quantile predictions | edge_score |
| `utils/odds_csv.py` | Write odds CSVs atomically, preserve on empty | draftkings, fanduel, prizepicks |
| `utils/cron_state_store.py` | Supabase ↔ file cache for scheduler state | master_cron |
| `utils/health_ledger.py` | Record successes/failures, promotion rule | run_pipeline, cron_jobs, edge_score |
| `utils/health_monitor.py` | Execute promotion logic, dispatch alerts | master_cron |
| `utils/alert_push.py` | Transport to ntfy + healthchecks | health_monitor |
| `utils/pick_ledger.py` | Durable pick recording + CLV tracking | edge_score |
| `utils/game_markets_closing.py` | Pre-tip market closing detection | cron_closing_lines |
| `utils/snapshot_manager.py` | Line movement snapshot archival to disk | cron_line_movement |
| `utils/book_toggles.py` | Stale-data cutoff checks (90 min by default) | book-preview route, edge_score |
| `utils/team_names.py` | Static team name ↔ tricodes mapping | Multiple |
| `utils/scrape_cadence.py` | Intraday throttle gates (line snapshot every 15 min) | cron_line_movement |
| `utils/intraday_schedule.py` | Carry forward active games into next snapshot | cron_line_movement |
| `utils/roster_sync.py` | Stamp current-roster membership after aggregation | run_pipeline |
| `utils/upsert_props.py` | Supabase player_props upsert from odds CSVs | run_pipeline |
| `utils/upsert_market_history.py` | Sync historical odds → market_history table | run_pipeline |
| `utils/upsert_nba_injury_report.py` | Scrape + upsert NBA injury report | edge_score |
| `utils/pregame_props.py` | Query game start time, determine if pregame | edge_score, cron_jobs |
| `utils/logging_utils.py` | Structured logging (log_section, log_status) | run_pipeline, cron_jobs |

### TypeScript Frontend Utilities

| Module | Purpose | Callers |
|--------|---------|---------|
| `utils/dashboardApi.ts` | Fetch* functions (bootstrap, player, games, edge, etc.) | App.tsx + components |
| `utils/similarPlayers.ts` | rankSimilarPlayers() — z-scored Euclidean distance | SimilarPlayers.tsx |
| `utils/propResolution.ts` | playerHasSportsbookProp(), getResolvedPlayerGameDate() | Multiple |
| `utils/dashboardDate.ts` | Season/game-date resolution (UTC → ET) | App.tsx, header components |
| `utils/sportsbooks.ts` | Book availability, priority fallback (DK→FD→PP) | BarChart.tsx, components |
| `utils/statLabels.ts` | STAT_LABELS (friendly names), TAB_ORDER | BarChart.tsx, FiltersPanel |
| `utils/filterOverlays.ts` | Composite stat definitions (PTS+REB+AST, STL+BLK) | BarChart.tsx, filters |
| `utils/useSeasonSplits.ts` | usePanelSeasons(), useSeasonSplits() hooks | App.tsx, components |
| `utils/network.ts` | fetchApiJson() — JSON fetch wrapper | dashboardApi.ts |
| `utils/TAILWIND_REFERENCE.md` | Design token translation (class ↔ design) | BarChart.tsx comments |

### Vercel API Shared Libs

| Module | Purpose | Called By |
|--------|---------|-----------|
| `api/_lib/http.ts` | jsonResponse(), errorResponse(), rate limiting | All routes |
| `api/_lib/access.ts` | Token issue/verify, HttpOnly cookie management | access.ts, protected routes |
| `api/_lib/supabaseAdmin.ts` | Supabase client (service key) | bootstrap, player, edge, etc. |
| `api/_lib/dashboardData.ts` | readCached(), per-lambda in-memory cache | Multiple routes |
| `api/_lib/dashboardDate.ts` | Server-side date resolution | bootstrap, games, edge |
| `api/_lib/trackRecord.ts` | Grade pick logic, CLV computation | track-record.ts |

## Package Versions & Notes

### Backend (Python)

```
pandas                 — DataFrames (scraper output, aggregation)
numpy                  — Arrays (CatBoost features, stats)
requests               — HTTP (all scrapers, outbound)
catboost==1.2.10       — ML inference (must match VM/Colab)
supabase               — DB client (async via HTTPX)
python-dotenv          — Load backend/.env
pytest                 — Test runner
psutil                 — Memory monitoring (run_pipeline logs)
```

### Frontend (TypeScript)

```
react                  — Component framework
vite                   — Build tool
typescript             — Type checking (npm run build, npx tsc)
tailwindcss            — CSS (CDN + embedded config)
@supabase/supabase-js  — DB client (DB mode only)
```

### Infrastructure

```
GitHub Actions         — CI (runs every 30 min; deployer watchdog)
Vercel                 — Frontend hosting + serverless functions
Supabase             — PostgreSQL + auth
Discord API           — Webhook POST
ntfy.sh                — HTTP POST for push notifications
healthchecks.io        — Heartbeat endpoint
```

## Deprecated & Dead Code

| Path | Status | Note |
|------|--------|------|
| `backend_old/` | Dead | Kept for reference; do not edit |
| `frontend_old/` | Dead | Kept for reference; do not edit |
| `Propsmadness-Mock-UI/` | Dead | Kept for reference; do not edit |
| `LLM_CONTEXT.md` | Stale | Predates ML engine and VM migration; use README.md + CLAUDE.md |

## Deployment Checklist

- [ ] Supabase migrations applied by hand before code push
- [ ] Service key in backend/.env (SUPABASE_URL, SUPABASE_SERVICE_KEY)
- [ ] Discord webhooks blank (not unset!) if running locally
- [ ] ntfy.sh topic in HEALTH_NTFY_TOPIC (blank = disabled)
- [ ] healthchecks.io heartbeat URL in HEALTH_HEARTBEAT_URL
- [ ] CatBoost model in backend/prop_modeling/exported_regression_model/
- [ ] `git pull` on VM triggers both Vercel + pipeline (single branch deploy)
- [ ] cron_state.json exists locally (created on first master_cron run)
