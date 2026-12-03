<!-- Generated: 2026-12-02 | Files scanned: 439 | Token estimate: ~850 -->

# Frontend & API Codemap

**Last Updated:** 2026-12-02  
**Entry Points:** `frontend/index.tsx`, `frontend/App.tsx`

## Component Tree (React/Vite)

```
index.tsx (entry point)
  ↓
App.tsx (main container)
  ├─ useState: playerInFocus, mobileView, filters, season, dashboard date
  ├─ useEffect: fetch bootstrap/edge/hot data
  ├─ Conditional render based on VITE_USE_DB:
  │  ├─ JSON mode: fetch static JSON files from VITE_API_BASE_URL
  │  └─ DB mode: call Vercel serverless routes
  │
  ├─ Layout.tsx
  │  ├─ Header.tsx (title bar)
  │  ├─ TopNav.tsx (tabs, season picker)
  │  ├─ Sidebar.tsx
  │  │  ├─ FiltersPanel.tsx (team, stat, min games, etc.)
  │  │  ├─ EdgeBoardPanel.tsx (top edge picks + Signal Score legend)
  │  │  ├─ TrackRecordPanel.tsx (pick history, CLV, win %)
  │  │  └─ HelpModal.tsx (glossary, shortcuts)
  │  │
  │  ├─ Main Content Area
  │  │  ├─ BarChart.tsx (hand-written SVG, main viz)
  │  │  ├─ ShootingZones.tsx (zone heatmap overlay)
  │  │  ├─ AssistZones.tsx (assist density)
  │  │  ├─ ShotTypeAnalysis.tsx (2pt/3pt/FT mix)
  │  │  ├─ PlayTypeAnalysis.tsx (isolation, PnR, cuts)
  │  │  ├─ SimilarPlayers.tsx
  │  │  │  └─ rankSimilarPlayers() [hard filter: opponent]
  │  │  │  └─ Two tabs: By Position (archetype only)
  │  │  │             By Prop (archetype + line proximity)
  │  │  ├─ LineMovementSparkline.tsx (intraday odds graph)
  │  │  └─ TopSpotsHelpModal.tsx
  │  │
  │  └─ MobileViewSwitcher.tsx (responsive layout)
  │     └─ MobileView (enum: DASHBOARD, SIMILAR, TRADES)
  │
  └─ Modals (overlay on demand)
     ├─ GlossaryModal.tsx
     └─ HelpModal.tsx
```

## Dual Delivery Modes

**Switch:** `VITE_USE_DB` environment variable (read in `App.tsx`, `Sidebar.tsx`, `BarChart.tsx`)

### JSON Mode (VITE_USE_DB = false / unset)

```
App.tsx → fetchDashboardBootstrap()
  ↓
frontend/api/bootstrap.ts (Vercel route)
  Returns static JSON files:
  • master_feed.json (canonical player object)
  • today_schedule.json (games, rosters)
  • line_movements_today.json (intraday snapshots)
  • shooting_zones.json, assist_zones.json, etc.
  ↓
App.tsx filters/processes in memory
  renderPlayerList(), filterByTeam(), filterByStat(), etc.
  ↓
Components render from state
```

**Caching:** Browser cache 24h (Cache-Control: max-age=86400)

**Use Cases:** Local dev, offline fallback, edge CDN cache

### DB Mode (VITE_USE_DB = true)

```
App.tsx → fetchDashboardBootstrap() → api/bootstrap.ts
  Returns light player rows only:
  {
    player_id, name, team, position, nba_season,
    opponents_played (sorted), created_at, updated_at
  }

  ↓

User selects player → fetchDashboardPlayer(player_id, game_date)
  ↓
frontend/api/player.ts (Vercel route)
  1. Load from Supabase players table (light)
  2. Fetch player_props for selected game_date
  3. Apply RLS policy (dashboard access)
  4. Lazy-fetch heavy detail only when needed
  5. Cache per player: 1h (sMaxAge), 24h stale-while-revalidate

  ↓

User views similar players → fetchDashboardSimilar()
  ↓
frontend/api/similar.ts (Vercel route)
  1. Load from players table with opponents_played
  2. rankSimilarPlayers() (utils/similarPlayers.ts)
  3. Hard filter by target opponent (opponent filter!)
  4. Score on scale-free vector: per-36 rates, shot mix, play-type dist, height/weight
  5. Return ranked comps for selected opponent only

  ↓

Edge board (top picks) → fetchDashboardEdge()
  ↓
frontend/api/edge.ts (Vercel route)
  Returns edge_scores_current from Supabase
  Includes Signal Score, pick status, Discord alerts
```

## Vercel Serverless Routes

| Route | Purpose | Cache | Auth |
|-------|---------|-------|------|
| `api/bootstrap.ts` | Light player list, games, today's schedule | 1h sMaxAge | x-propx-client header |
| `api/player.ts` | Heavy detail (logs, projections, comps) | 1h sMaxAge | Token (HttpOnly) |
| `api/similar.ts` | Comps by opponent (hard filter) | 1h sMaxAge | Token (HttpOnly) |
| `api/games.ts` | Game list + closures | 15m sMaxAge | x-propx-client header |
| `api/edge.ts` | Edge scores + pick grading history | 10m sMaxAge | x-propx-client header |
| `api/hot.ts` | High-volume players + proj movers | 1h sMaxAge | x-propx-client header |
| `api/archive.ts` | Historical props + logs by season | 24h sMaxAge | Token (HttpOnly) |
| `api/season-splits.ts` | Per-opponent aggregates (new 2026-10-22) | 24h sMaxAge | Token (HttpOnly) |
| `api/track-record.ts` | Pick ledger + CLV (new 2026-11-26) | 10m sMaxAge | Token (HttpOnly) |
| `api/operator-access.ts` | Access control grant (undocumented) | — | — |
| `api/access.ts` | Issue JWT token (HttpOnly) | — | — |
| `api/book-preview.ts` | Line preview before Supabase sync | 5m sMaxAge | — |

## Auth Gauntlet

**Applied in:** `frontend/api/_lib/http.ts`

```
Every route must call:
  1. Cross-site rejection
     ✓ Allowed origins (Vercel domain, localhost)
     ✗ Reject cross-origin fetches from other domains

  2. Navigation rejection
     ✓ Accept fetch, XHR, Supabase client
     ✗ Reject form navigations, iframes

  3. x-propx-client header check
     ✓ Must be "web"
     ✗ Missing or wrong value → 403

  4. Per-route in-memory rate limit
     ✓ Bucket-based, configurable per route
     ✗ Exceed limit → 429 (tokens reset every windowMs)

Additional (Player-Detail & Archive routes):
  5. Signed token (JWT) from access.ts
     ✓ Token in HttpOnly cookie (not exposed to JS)
     ✗ Missing, expired, or tampered → 401
```

**Token Lifecycle:**
```
User lands on frontend
  ↓
index.tsx → app.tsx → fetchDashboardAccess()
  ↓
api/access.ts
  Verifies x-propx-client header
  Issues short-lived JWT (issued_at, expires_in)
  Sets HttpOnly cookie (secure, sameSite=lax)
  ↓
Subsequent requests (player.ts, archive.ts, etc.)
  Cookie auto-sent with request
  Route extracts token from api/access.ts, verifies signature
  ✓ Valid → continue
  ✗ Expired → next fetch to access.ts auto-refreshes
```

## Key Libraries & Utilities

| File | Purpose |
|------|---------|
| `utils/dashboardApi.ts` | API client functions (fetch*Dashboard*) |
| `utils/similarPlayers.ts` | rankSimilarPlayers() — z-scored Euclidean on scale-free features |
| `utils/propResolution.ts` | playerHasSportsbookProp(), getResolvedPlayerGameDate(), etc. |
| `utils/filterOverlays.ts` | Composite stat definitions (PTS+REB+AST, STL+BLK, etc.) |
| `utils/sportsbooks.ts` | Book availability, priority fallback (DK→FD→PP) |
| `utils/dashboardDate.ts` | Season/game-date resolution (UTC → ET conversion) |
| `utils/statLabels.ts` | STAT_LABELS (friendly names), TAB_ORDER |
| `utils/TAILWIND_REFERENCE.md` | Design token translation (class ↔ design) |
| `utils/useSeasonSplits.ts` | usePanelSeasons(), useSeasonSplits() hooks |
| `components/BarChart.tsx` | Hand-written SVG (not chart library) |
| `components/HoverTooltip.tsx` | Tooltip positioning + styling |
| `components/ui/DashboardSkeleton.tsx` | Placeholder skeleton |
| `components/ui/ImageWithFallback.tsx` | Player photo fallback |

## Similar Players Ranking Algorithm

**Entry:** `utils/similarPlayers.ts:rankSimilarPlayers(targetPlayer, candidates, targetOpponent)`

```
Features (scale-free):
  • Per-36 rates (PTS, AST, REB, etc.)
  • Shot mix (2pt%, 3pt%, FT% of total shots)
  • Play-type distribution (11-dim: isolation, PnR, cuts, etc.)
  • Listed height/weight (z-scored vs league)
  • Missing size? Feature omitted, weights renormalized

Scoring:
  1. z-score each feature vs league
  2. Weighted Euclidean distance (height/weight weighted heaviest)
  3. Add production gap term: 0.60 * (book_line_diff or per36_diff)
  
Hard Filter:
  • Drop candidates who have never faced targetOpponent
  • Table shows only games vs that opponent (never imputed)
  
Two Tabs:
  • By Position: archetype only (no line)
  • By Prop: archetype + line proximity (Diff %)

Fallback:
  • scripts/fixtures/comps_pool.json (committed; CI uses when no live feed)
  • Regenerate with scripts/build_comps_fixture.py
```

## State Management

| State | Source | Lifecycle |
|-------|--------|-----------|
| `playerInFocus` | App.tsx state | User click on player → persist via URL |
| `filters` | FiltersPanel state | User adjusts filters (team, stat, min games) |
| `season` | URL + constants | LIVE_SEASON or archiveSeasonKey() |
| `dashboardDate` | getDashboardDate() | ET midnight rollover + UI picker |
| `mobileView` | MobileViewSwitcher | DASHBOARD \| SIMILAR \| TRADES |

## Tailwind & Design

- **Source:** `index.html` CDN + embedded config
- **Reference:** `utils/TAILWIND_REFERENCE.md` (class-by-class translation of design template)
- **Charts:** BarChart.tsx hand-written SVG (not recharts or plotly)
