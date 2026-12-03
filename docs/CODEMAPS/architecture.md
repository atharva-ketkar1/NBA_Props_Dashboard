<!-- Generated: 2026-12-02 | Files scanned: 439 | Token estimate: ~850 -->

# NBA Dashboard Architecture

**Last Updated:** 2026-12-02

## System Diagram

```
┌─────────────────────── ORACLE VM (Linux) ──────────────────────┐
│                                                                   │
│  ┌──────────────────────── PIPELINE ──────────────────────┐     │
│  │                                                           │     │
│  │  14 Scrapers (Sequential)                               │     │
│  │  Schedule → Zones → Odds → Stats → Logs → Boxscores    │     │
│  │  (backend/scrapers/*.py)                                │     │
│  │          ↓                                               │     │
│  │  ┌─ Aggregator (backend/utils/aggregator.py) ─┐        │     │
│  │  │  Merge player stats, opponent overlays,     │        │     │
│  │  │  spatial/play-style features                │        │     │
│  │  │  → master_feed.json (canonical player obj) │        │     │
│  │  └─────────────────────────────────────────────┘        │     │
│  │          ↓                                               │     │
│  │  ┌─ ML Inference (utils/ml_inference.py) ──┐           │     │
│  │  │  CatBoost model                           │           │     │
│  │  │  (prop_modeling/exported_regression_model/) │        │     │
│  │  │  Predict projections + injury/rest adjust │          │     │
│  │  └────────────────────────────────────────┘           │     │
│  │          ↓                                               │     │
│  │  ┌─ Signal Score (utils/edge_score.py) ────┐           │     │
│  │  │  Score recommended picks                  │           │     │
│  │  │  Post to Discord (webhooks)              │           │     │
│  │  │  Store to Supabase edge_scores_current   │           │     │
│  │  └────────────────────────────────────────┘           │     │
│  │                                                           │     │
│  └───────────────────────────────────────────────────────────┘     │
│                                                                     │
│  cron_jobs/master_cron.py (runs every 5 min)                      │
│  → picks daily pipeline, closing-line capture, or line snapshot   │
│                                                                     │
│  Scheduler State: utils/cron_state_store.py + Supabase table      │
│  Health Alerting: health_ledger.py + alert_push.py → ntfy        │
│                                                                     │
└─────────────────────────────────────────────────────────────────────┘
              ↓ DB sync (Supabase)         ↓ API (Vercel serverless)
         ┌─────────────────┐              ┌──────────────────────┐
         │   SUPABASE      │              │  VERCEL API ROUTES   │
         │   (PostgreSQL)  │              │  (Node.js)           │
         │                 │              │                      │
         │ Tables:         │              │  frontend/api/:      │
         │ • players       │◄─────────────│  • bootstrap.ts      │
         │ • player_props  │              │  • player.ts         │
         │ • edge_scores   │              │  • games.ts          │
         │ • line_movements│              │  • similar.ts        │
         │ • pick_ledger   │              │  • track-record.ts   │
         │ • game_markets  │              │  • edge.ts           │
         │ • season_splits │              │  • operator-access.ts│
         │ • pipeline_health              │  Auth gauntlet:      │
         │ • cron_state    │              │  _lib/http.ts (CORS) │
         │                 │              │  _lib/access.ts (JWT)│
         └─────────────────┘              └──────────────────────┘
                                                     ↑
                                            (Supabase service key)
         ┌────────────────────────────────────────────────────────┐
         │  FRONTEND (React/Vite + TypeScript)                    │
         │                                                        │
         │  Mode Selection: VITE_USE_DB                          │
         │  • false: JSON mode (master_feed.json only)           │
         │  • true: DB mode (Vercel serverless routes)           │
         │                                                        │
         │  Components:                                          │
         │  App.tsx → Layout + (Header|Sidebar) + BarChart       │
         │  BarChart (SVG), ShootingZones, ShotTypeAnalysis      │
         │  PlayTypeAnalysis, SimilarPlayers, AssistZones        │
         │  EdgeBoardPanel, TrackRecordPanel, FiltersPanel       │
         │  LineMovementSparkline, MobileViewSwitcher            │
         │                                                        │
         │  Utils: similarPlayers ranking (archetype + line)     │
         │         propResolution, dashboardApi, filterOverlays   │
         └────────────────────────────────────────────────────────┘
```

## Service Boundaries

### Backend Pipeline (Oracle VM)
- **Scrapers**: 14 fetchers (odds, stats, logs, boxes, zones, etc.) run sequentially
- **Aggregator**: Merges scraped data into master canonical player object
- **ML Inference**: CatBoost model predicts player prop distributions
- **Signal Score**: Rates picks by edge, formats Discord alerts, tracks picks for grading
- **Scheduler**: master_cron every 5 min, manages daily/intraday/closing-line jobs
- **Health Monitor**: Tracks unit failures, pushes alerts via ntfy.sh

### Database (Supabase / PostgreSQL)
- **Source of Truth**: All durable data (props, game logs, health state, pick ledger)
- **Ephemeral Tables**: line_movements (rolling window), edge_scores_current (intraday)
- **Archive Tables**: Historical odds, line movements, edge score results
- **Durable State**: cron_state (scheduler), pipeline_health (failure tracking)

### Frontend API (Vercel Serverless)
- **Routes**: Each endpoint hydrates from Supabase, applies RLS/auth, caches aggressively
- **Auth Gauntlet**: CORS origin check, x-propx-client header, rate limiting per route
- **Token Gating**: access.ts issues short-lived signed tokens (HttpOnly cookie)
- **Stale on Error**: CDN s-maxage + stale-while-revalidate survives Supabase downtime

### Frontend App (React/Vite)
- **Dual Mode**: VITE_USE_DB flag switches between JSON (static) and DB (serverless) feeds
- **Components**: Render player props, edge scores, similar players, zone overlays
- **State**: Dashboard date, season, filters, selected player

## Data Flow

```
Scrapers (UTC 6am → 10:30pm ET)
  ↓
Aggregator (after scrapers complete)
  ↓
Supabase props sync (player_props, game_markets)
  ↓
Prior-Season history cache (ML baseline for early season)
  ↓
ML Inference + Signal Score (edge_score.py)
  ↓
Discord alert (if score ≥ EDGE_SCORE_DISCORD_MIN_SIGNAL_SCORE)
↓
Pick Ledger (durable, graded next day on box scores)
  ↓
Vercel API reads master feed or Supabase (depending on mode)
  ↓
Frontend displays to user
```

## Delivery Modes

| Mode | Data Source | Caching | Use Case |
|------|-------------|---------|----------|
| **JSON** | Static `/api/bootstrap` → master_feed.json (and 10 other JSON files) | Browser cache (24h) | Local dev, offline, CDN edge |
| **DB** | Vercel serverless routes → Supabase queries | Per-route cache (1-24h) + stale-on-error | Production, real-time updates |

## Critical Contracts

- **Supabase down** → Frontend falls back to stale-while-revalidate from CDN edge
- **Master feed absent** → Aggregator outputs nothing; edge_score skips; schedulers report failure
- **ML model missing/stale** → prior_season baseline fills gap, projections shrink toward archive_gamelogs
- **Discord webhook down** → alerts silently drop; pick_ledger remains durable; next run re-scores
- **Cron state table missing** → scheduler falls back to local JSON cache (safe on new deploy)

## Related Areas

- [Backend Pipeline](backend.md) — scrapers, aggregator, edge score, health ledger
- [Frontend & API](frontend.md) — components, delivery modes, auth routes
- [Data Model](data.md) — Supabase tables, migrations, schema
- [Dependencies](dependencies.md) — external services, internal libraries
