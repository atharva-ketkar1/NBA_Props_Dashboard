# Improvement Checklist

> **Status (2026-12-23):** Section 1 implemented 2026-10-21 and reviewed. The `[M]`
> helper-consolidation item in Section 1 was deliberately deferred (see the note on it).
>
> Sections 2-6 are **no longer untouched** — this header claimed so until 2026-12-23 and
> was misleading by then:
>
> - **Section 2 alerting is done**, and larger than what was asked for:
>   `utils/health_ledger.py` + `utils/alert_push.py` + `utils/health_monitor.py` track 26
>   units with a promotion rule, ntfy delivery and a heartbeat. See CLAUDE.md's "Failure
>   alerting". The artifact-validation item under it is still open.
> - **Section 6 CI is done** — `.github/workflows/ci.yml` runs pytest, `tsc --noEmit` and
>   the similar-players recall gate. "2 unit tests for about 32k lines" is now 50 test
>   files and 891 passing tests, so the Section 6 test item is substantially done too.
> - **Sections 7 and 8 migrations are applied.** `player_season_splits` holds 579 player
>   rows and `team_season_defense` 30 — exactly the predicted counts — and roster stamping
>   is live (the live read returns 541 of 665 players).
> - **Section 3 is in progress as of 2026-12-23** — see the per-item notes below.
>
> Sections 4 and 5 (refactors and perf) are genuinely untouched, and `edge_score.py` has
> grown from 6,540 lines to 9,388 since this was written.

Actionable follow-ups from the full-flow review of 2026-10-20. Paths are repo-relative;
line numbers were accurate at commit `b9fb890` and may drift.

Tags: **[S]** small (< 1h) · **[M]** medium (a few hours) · **[L]** large (a day or more)

## Suggested order

1. Section 1 (correctness) and Section 2 (ops alerting + artifact validation) — this is where
   data loss and silent wrongness live.
2. Section 3 (revoke anon RLS) — one migration, removes the whole bypass path.
3. Section 6 (CI + tests on pure logic) — makes everything after it safe.
4. Sections 4-5 (refactors, perf) — these buy velocity, not safety. Do them when the
   above is green.

---

## 1. Correctness risks

- [x] **[S] Enforce the team check on tier-2 fuzzy matches.** `backend/utils/player_matcher.py:105-123`
  returns `candidates[0]['id']` at cutoff 85 with no team agreement, although the comment
  below it intends one. A wrong ID attaches a prop line to the wrong player, in both
  `master_feed.json` and the `player_props` table. Tier 3 already does this correctly —
  reuse `_check_team_match` and return `None` when it fails.

- [x] **[S] De-circularize the alias table.** `backend/utils/player_matcher.py:17-29` contains
  both `nic claxton -> nicolas claxton` and the reverse (same for `cam thomas`/`cameron thomas`,
  `nicolas claxton`/`nic claxton`). Lookup is applied once, so one direction of each pair maps
  *away* from the canonical NBA name and falls through to fuzzy, where
  `fuzz.ratio("nicolas claxton", "nic claxton")` is about 84 — under the cutoff. Make aliases
  one-directional into canonical NBA stats names, or resolve to a fixpoint.

- [x] **[S] Log unmatched prop rows.** `backend/utils/aggregator.py:727` and the equivalent in
  `backend/cron_jobs/cron_closing_lines.py` drop rows silently on `if not pid or pid not in
  master_data: continue`. Add a counter plus the top N unmatched names per run so a book
  renaming a player is visible instead of just missing.

- [x] **[S] Single-source `PROP_MAP`.** Defined three times and currently identical:
  `backend/utils/aggregator.py:117`, `backend/cron_jobs/cron_closing_lines.py:44`,
  `backend/utils/upsert_props.py:51`. Drift means the feed and the DB disagree about what a
  stat type is. Move to one module (e.g. `backend/utils/prop_types.py`) and import.

- [ ] **[M] Consolidate the other duplicated helpers.** `get_et_now` has 8 definitions;
  `normalize_game_date` / `safe_float` / `_safe_float` about 22 near-duplicates across
  `scrapers/`, `utils/`, and `cron_jobs/`. A shared `backend/utils/time_utils.py` +
  `numeric_utils.py` removes the drift surface.

- [x] **[S] Paginate the `players` read.** `frontend/api/_lib/dashboardData.ts:580` does a bare
  `.select(selectClause)` while every other hot read loops `PAGE_SIZE = 1000`. PostgREST caps
  the response, so this truncates silently once the table crosses the ceiling.
  - [ ] Run `select count(*) from players;` first to see how close it already is. (Local reference: `season_stats.csv` has 518 rows this season and the upsert writes at least that many every day, against a 1000-row response ceiling.)
  - [x] Decide whether `backend/utils/aggregator.py:822` should upsert `master_data` (includes
        roster-only skeletons with zeroed stats) or the filtered `final_output`. **Resolved:
        keep `master_data`** — the GP==0 skeletons are this season's rookies and are wanted.
        Presentation is handled on read instead, by roster membership (below).
  - [x] Add a retention/prune policy — nothing currently removes players from past seasons.
        **Resolved by roster membership stamping** (`players.roster_season`,
        `backend/utils/roster_sync.py`): retirees age out of the live read without being
        deleted, so archive seasons stay browsable. Hard deletion is still open — see
        Section 7.

- [x] **[S] Fix the `scipy` dependency gap.** `backend/utils/ml_inference.py:1249` imports
  `scipy.stats.norm` inside `hit_probability`, reachable from `backend/utils/edge_score.py:3085`,
  and `scipy` is not in `requirements-vm.txt`. Dormant only because current models emit
  quantiles; a single-output retrain silently kills the edge board, because the caller swallows
  the failure as a WARN. Preferred fix: replace `norm.cdf` with `math.erf` and drop the
  dependency entirely.

- [x] **[S] Delete the dead fuzzy helper.** `backend/utils/aggregator.py:147` (`get_best_match_id`)
  calls `difflib`, which is never imported — a latent `NameError` if anything ever calls it.
  `PlayerMatcher` superseded it.

## 2. Operational gaps

- [ ] **[M] Add operational alerting.** Discord webhooks are wired for picks only — there is no
  alert path for failures. After `MAX_PIPELINE_FAILURES_PER_DAY` (default 2) the daily refresh
  gives up for the day in silence. Add a failure/heartbeat webhook covering:
  - [ ] daily pipeline failed / gave up for the day
  - [ ] Supabase sync incomplete (`run_pipeline.py` already logs this as ERROR)
  - [ ] closing-line window missed for a game
  - [ ] a daily "pipeline ok, N players, M props" heartbeat so silence is itself a signal

- [ ] **[M] Validate artifacts after the pipeline.** On the 2026-10-20 run, `assist_zones.json`,
  `opp_assist_zones.json`, `opp_def_zones.json`, and `opponent_defensive_ranks.json` were **2
  bytes** and `shot_type_analysis.json` / `play_type_analysis.json` were 38 bytes — the pipeline
  still reported OK, so most matchup overlays were empty and nothing flagged it. Add a post-run
  contract check with a per-artifact row-count floor plus staleness check, wired to the alert
  path above. (Already listed in `PROJECT_AUDIT_ROADMAP.md`; the empty files confirm it.)

- [ ] **[S] Move closing-line capture to the front of the priority chain.**
  `backend/cron_jobs/master_cron.py:618-635` runs game-status unconditionally, then injury (P4)
  returns early, then closing lines (P2). P2 is the only job with a hard, unrecoverable deadline
  (a 12-minute window, roughly 2 cron ticks) and the only one whose output is a permanent
  archive. Check it first, or exempt it from the one-job-per-tick rule.

- [ ] **[S] Collapse the duplicate closing-line state.** `scraped_closing_games` lives in
  Supabase-backed cron state, while `backend/cron_jobs/cron_closing_lines.py:40` keeps its own
  `logs/cron_state_today.json` locally. On a rebuilt VM the two disagree. Keep the durable one.

- [ ] **[S] Rotate and prune logs.** `backend/logs` is 43MB across 71 unrotated
  `master_cron/cron_output_*.log` files. Add logrotate (or a prune step) on the VM.

- [ ] **[S] Stop truncating `pipeline.log`.** `backend/run_pipeline.py:166` opens it with `'w'`
  each run, so a failing run's log is gone by the time you look after the next attempt. Append,
  or write per-run files with retention.

- [ ] **[M] Commit a baseline schema migration.** `.gitignore` asserts migrations are the schema
  source of truth, but only `cron_state` and `edge_scores_current` have DDL. `players`,
  `player_props`, `games`, `line_movements`, `historical_odds`, `archive_gamelogs`,
  `game_markets_current`, `nba_injury_reports_current`, and `historical_player_props` exist only
  in the live Supabase project — the DB is currently not rebuildable. One
  `supabase db dump --schema-only` into `supabase/migrations/` fixes it.
  **In progress 2026-12-23.** `supabase db dump` is not available: the Supabase CLI is not
  installed, Docker is not installed, and — the binding constraint — **no direct Postgres
  credential exists in this repo or on the dev machine**. Every Supabase credential here is a
  PostgREST API key, which cannot execute DDL or read `information_schema`; `pg_dump` is
  installed (postgresql@17) but has nothing to connect with. Two ways forward: fetch the DB
  password from the dashboard (Settings → Database) and dump for real, or introspect from the
  SQL editor. Taking the second — `backend/scripts/introspect_schema.sql` emits the whole
  public schema as one JSON cell to paste back, needing no new credential. It is **not** a
  migration and must not be applied as one; it also lives outside `supabase/` because
  `.gitignore:49` would silently untrack it there.
  - Why not reconstruct from code: the writer dicts and `*.jsonl.gz` dumps give good column
    names and primary keys for 5 of 9 tables, but types, nullability and defaults would be
    guesses that *read* as authoritative in a migration file. Worse than nothing.

## 3. Security

- [x] **[S] Revoke `anon` select.** `supabase/migrations/20260321_public_dashboard_readonly_rls.sql`
  grants `anon`/`authenticated` `select ... using (true)` on every table. No client code imports
  supabase-js any more and the built bundle is clean (verified: no anon key, no project URL in
  `dist/`), so the browser does not need anon access at all. Revoking it is strictly stronger
  than the `x-propx-client` header check and the in-memory limiter, and it is one migration.
  **Done 2026-12-23** via `supabase/migrations/20261223_revoke_anon_read.sql`. Two corrections
  to the description above, both found while doing it:
  - It was **not** "one migration" worth of grants — it is **10 tables plus a schema-level
    `grant usage`**, across four files. `20260401` (`edge_scores_current`), `20261021`
    (`game_markets_closing`) and `20261022` (`player_season_splits`, `team_season_defense`)
    each added their own after this item was written. Revoking only the original six leaves
    the data behind `/api/edge` and `/api/season-splits` readable and looks finished.
  - Measured before revoking: all 10 returned rows to the anon key over PostgREST, so the
    exposure was real rather than theoretical.

- [x] **[S] Remove the unused `VITE_SUPABASE_*` vars** from `frontend/.env` and the Vercel project,
  so a future `import.meta.env.VITE_SUPABASE_ANON_KEY` reference cannot re-inline the key into
  the bundle. **Code side done 2026-12-23**: `getSupabaseAdmin()` no longer falls back to
  `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY`. That fallback mattered more than "unused"
  suggests — it was the server client's last-resort key, so a missing service key degraded
  *silently* onto the anon role instead of failing. Deleting the vars from Vercel (set on
  production, preview and development) is the manual half of this item.

- [x] **[S] Set a dedicated `API_SIGNING_SECRET`.** `frontend/api/_lib/access.ts:44` falls back to
  signing access tokens with the Supabase secret key. Key reuse, not an exposure — but cheap to
  separate. **Documented 2026-12-23** in README's env block (it appeared in no doc at all,
  alongside `OPERATOR_ACCESS_SECRET`); setting the value in Vercel is a manual step. Note it
  is itself a rotation: every outstanding token breaks, bounded by the 10-minute TTL, and
  `propx_sid` is unsigned so sessions survive.

- [ ] **[S] Bound the rate-limit map.** `frontend/api/_lib/http.ts:25` never evicts bucket keys;
  entries accumulate per IP for the life of the serverless instance. Evict empty buckets on
  sweep, or move to the Upstash-backed limiter the README already recommends.
  **Attempted and reverted 2026-12-23 — a TTL sweep does not fix this. Do not retry that
  shape.** Measurements, so the next attempt starts from evidence:
  - A TTL sweep evicts a key only once its newest timestamp is older than the longest window
    (24h). Memory pressure comes from *many young* keys, not old idle ones, so it reclaims
    nothing where it matters: 60,000 distinct young keys pushed through `enforceRateLimit`,
    then a forced sweep, reclaimed **0**.
  - For any eviction at all, one lambda must live **>24h** *and* hold ≥5,000 keys at that
    moment. Vercel reaps idle instances in minutes and this repo redeploys production on
    every push to `main`, so that state barely occurs. The committed version would have cost
    a per-request branch and a periodic O(size) scan to handle a case that does not happen.
  - Steady-state ceiling is `24h × distinct-key arrival rate`, not the sweep threshold:
    10 new keys/sec ≈ 864,000 entries ≈ 180–215MB of lambda heap at ~200–250B/entry.
  - **The real fix is a hard size ceiling**, evicting keys whose entire array already sits
    outside their own window. That needs `windowMs` stored per key (it is not today), i.e. a
    `Map<string, {windowMs, timestamps}>` — a design change, not a patch.
  - The trap any attempt must respect: `track-record.ts:86` keeps a 500-per-24h quota keyed by
    *session id*, folded into the bucket name, so those keys are both long-lived and unbounded
    in cardinality. Any eviction TTL under 24h silently hands a session a fresh 500 requests.
    Test that boundary at `now - (DAY_MS - 1)`, not at 23h: a fixture anchored at 23h passes
    for every TTL down to 23h − 399ms, leaving the whole dangerous 23–24h band green.

## 4. Architecture

- [ ] **[L] Split `backend/utils/edge_score.py`** (6,540 lines, `run_edge_score_refresh` alone is
  about 480). It currently owns feature context, scoring, eligibility guardrails, Discord
  formatting/dedupe/rate-limiting, results grading, and Supabase sync. Suggested seams:
  - [ ] `edge_score/scoring.py` — components, candidate build, diversification
  - [ ] `edge_score/delivery.py` — Discord payloads, dedupe, message refs, rate limiting
  - [ ] `edge_score/grading.py` — results recaps, boxscore lookups
  - [ ] `edge_score/state.py` — notification state and history snapshots
  - Scoring becomes unit-testable, which is the real point.

- [ ] **[M] Deduplicate the DK/FD row handling.** `backend/cron_jobs/cron_closing_lines.py:238-390`
  is about 160 lines of near-identical loops that must be edited in lockstep. One function
  parameterized by book label.

- [ ] **[L] Decompose `frontend/App.tsx`** (2,328 lines, ~30 `useState`, ~15 effects in one
  component) into `useDashboardData`, `useFilters`, `useSelection` hooks plus memoized selectors.
  Prerequisite for most further UI work.

- [ ] **[S] Simplify the repeated edge-refresh calls** in
  `backend/cron_jobs/cron_line_movement.py` — `_run_edge_score_refresh` is invoked from four
  branches; a single `try/finally` expresses the same intent.

## 5. Performance

- [ ] **[M] Stop computing every ML prediction twice.** `MLPredictor.predict`
  (`backend/utils/ml_inference.py:1164`) takes no `line`/`side`, but
  `_compute_ml_regression_context` is called once per side, so each over/under pair rebuilds an
  identical feature dict and runs an identical single-row `model.predict([vector])`. Memoize per
  `(player_id, stat_type)` per refresh; optionally batch rows into one `Pool`. Current cost is
  modest (2.66s for 335 candidates on a 2-game slate) — this matters on a full 12-game slate.

- [ ] **[S] Build `schedule_context` once.** `backend/utils/edge_score.py:6090` and `:6125` build
  it twice per refresh.

- [ ] **[M] Replace the Tailwind Play CDN with build-time Tailwind.** `frontend/index.html:10`
  loads `cdn.tailwindcss.com` in production with about 450 lines of inline color config. Removes
  a render-blocking third-party script and the in-browser JIT. While there: fonts are hotlinked
  from `propsmadness.com` — self-host them.

- [ ] **[S] Dynamic-import `similarPlayers.ts`.** 1,022 lines, statically imported by
  `frontend/App.tsx:43` but never called in DB mode (`App.tsx:1932` uses `/api/similar`). An
  `await import()` in the JSON-mode branch drops it from the production bundle (currently a
  single 562KB chunk).

- [ ] **[M] Get the model binaries out of git.** `backend/prop_modeling/exported_regression_model`
  is 36MB of tracked `.cbm` files; `.git` is already 68MB and every retrain adds a permanent
  blob. Git LFS, or a versioned Supabase storage object pinned by hash.

## 6. Testing and hygiene

- [ ] **[M] Add CI.** No workflow exists. A GitHub Actions job running `pytest`,
  `npx tsc --noEmit`, and `npm run build` would have caught the `scipy` gap and will catch
  matcher regressions.

- [ ] **[M] Test the pure logic.** Currently 2 unit tests for about 32k lines of Python. Highest
  value per test, in order:
  - [ ] `utils/player_matcher.py` — aliases, suffixes, same-name disambiguation, the tier-2 fix above
  - [ ] `utils/prop_date_resolver.py` — the multi-date/undated prop paths
  - [ ] `utils/pregame_props.py` — window boundaries (partly covered already)
  - [ ] `utils/snapshot_manager.py` — gate 1/gate 2 and fallback selection
  - [ ] `utils/edge_score.py` component functions — once Section 4 splits them out

- [ ] **[S] Fix the requirements split.** `requirements.txt` is a dev-machine `pip freeze`
  (131 lines, jupyter/matplotlib/ipykernel) and is what the README tells you to install. Promote
  `requirements-vm.txt` to the runtime set; move notebook deps to `requirements-dev.txt`.

- [x] **[S] Reconcile the docs with reality.** **Resolved 2026-12-02** by deleting the
  stale docs rather than patching them: `docs/progress/automation_guide.md`,
  `docs/progress/GCP_DEPLOYMENT.md`, `docs/progress/prop_model_optimization.md`,
  `docs/progress/status.md`, `docs/audit/PROJECT_AUDIT_ROADMAP.md`,
  `docs/audit/daily_execution_audit.md`, `docs/onboarding/catch_up_guide.md`, and
  `docs/prompts/` all predated the Oracle VM migration, Signal Score, and health-ledger
  alerting and were superseded by this CLAUDE.md. README's `docs/deployment/` dead link
  is also fixed — it now points at `CLAUDE.md`, this checklist, `alerting_setup.md`, and
  the generated `CODEMAPS/`.

- [ ] **[S] Clear the dead weight on disk.** `backend_old/`, `frontend_old/`,
  `Propsmadness-Mock-UI/`, `.pycache/`, `catboost_info/`, and 13MB of
  `backend/data/preserved_pre_2026-10-20_run` are gitignored but still present locally.

## 7. Roster freshness (follow-up)

Implemented 2026-10-21: `players.roster_season` + `last_seen_at`
(`supabase/migrations/20261021_players_roster_membership.sql`), stamped by
`backend/utils/roster_sync.py` from `commonallplayers?IsOnlyCurrentSeason=1`, with the live
reads in `frontend/api/_lib/dashboardData.ts` filtered to the current season and failing open.
Rookies are included (the index ignores games played); retirees age out at the September
rollover without being deleted.

Verified against production on 2026-10-21:

- [x] **`PBPSTATS_PROXY_URL` is set on the VM** (`/home/ubuntu/NBA_Dashboard`, HEAD `b9fb890`).
- [x] **The proxy was set locally too** — `backend/.env` had it all along, but neither
  `http_client.py` nor `player_index.py` loaded `backend/.env`; only `master_cron.py` does,
  which is why the production path worked and every standalone entry point saw "not set".
  Fixed by loading it in `utils/http_client.py` (does not override already-set vars). The
  index now returns **519 players for 2026-27**, rookies included.
- [x] **Measured the actual drift:** `players` holds **665** rows, of which **519** are on a
  2026-27 roster and **146** are off-roster (Chris Paul, Kyle Lowry, Russell Westbrook, Kevin
  Love, …). All 519 current players already exist in the table, so the sweep only ever
  UPDATEs — it never needs to insert.
- [x] **The 1000-row ceiling is not yet biting** (665/1000), so the pagination fix in Section 1
  was preventive rather than a repair.
- [x] **Guards dry-run clean against production:** 519 candidates, cache season matches the
  resolved season. The `head=True`+`count` pattern behind the shrink guard was separately
  confirmed to work on an existing column, so that guard is live rather than silently dead.

Still open:

- [x] **Deploy order no longer matters.** The live read now treats a missing `roster_season`
  column as a fail-open case, not an error (a filter on a non-existent column returns a 400,
  which would otherwise have 500'd `/api/bootstrap`). Verified against production with the
  column absent: bootstrap succeeded and served all 665 rows unfiltered.
- [ ] **[S] Apply the migration.** This cannot be done with the service-role key — PostgREST
  does not execute DDL, and no direct Postgres credential exists in any env file on this
  machine or the VM (neither has `psql` or the Supabase CLI). Run
  `supabase/migrations/20261021_players_roster_membership.sql` in the Supabase SQL editor, or
  `supabase db push` with the project linked. It is additive and idempotent; the index build
  briefly locks writes on a 665-row table, so effectively instantly.
- [ ] **[S] Then run the first sweep.** `python3 -m utils.roster_sync` from `backend/` — expect
  `stamped=519`. Until it runs, every `roster_season` is NULL and the live read is on its
  fail-open path, i.e. current behaviour.
- [ ] **[S] Deploy before relying on the pipeline to do it.** The VM is at `b9fb890`, which
  predates `roster_sync.py`; the daily pipeline cannot stamp until the branch is pushed and
  pulled.
- [ ] **[M] Hard-delete genuinely dead rows, later.** Once stamping has run cleanly for a few
  weeks, delete players whose `roster_season` is older than the oldest entry in
  `ARCHIVE_SEASONS` *and* who have no `archive_gamelogs` / `historical_player_props` rows.
  Drive the cutoff off `ARCHIVE_SEASONS` so the DB and the UI cannot disagree about what is
  still reachable. Check for FK constraints first — no DDL for those tables is in the repo.
- [ ] **[S] Alert when the sync skips.** It is deliberately non-fatal and self-guarding, so a
  persistent skip is invisible. Fold it into the Section 2 alerting work.

## 8. Per-panel season splits (follow-up)

The four season-aggregate panels — Shooting Zones, Assist Zones, Shot Type Analysis, Play
Type Analysis — now carry their own season dropdown and an empty state that offers
`25/26` when the live season has nothing to show. Backed by two new tables,
`player_season_splits` and `team_season_defense`, filled by
`backend/scripts/build_season_splits.py`.

Why the tables exist rather than reusing what was there: `public.players` holds exactly
one copy of each aggregate and the pipeline overwrites it every run, and the on-disk
`backend/data/archive/season_2025-26/` is a 2026-05-09 **Playoffs** snapshot — 16 teams, a
subset of players, and `shooting_zones.json` empty at 2 bytes. Neither can answer "show me
last season". The script re-pulls the completed season with `SeasonType=Regular Season`
instead and caches the raw scrape to `backend/data/archive/season_splits_<season>.json`.

Still open:

- [ ] **[S] Apply the migration.** Same constraint as Section 7: PostgREST does not execute
  DDL and there is no direct Postgres credential on this machine or the VM. Run
  `supabase/migrations/20261022_season_splits.sql` in the Supabase SQL editor, or
  `supabase db push` with the project linked. It is additive and idempotent — two new
  tables, nothing existing is touched.
- [ ] **[S] Then load 25/26.** `python3 backend/scripts/build_season_splits.py --season 2025-26`
  from the repo root. The raw scrape is already cached, so this is an upsert only (no
  network): expect 579 player rows and 30 team rows. Until it runs, every panel's `25/26`
  option shows the same "No data for this season" state it is meant to resolve — the API
  treats the missing tables as a deployment state and fails open rather than 500ing.
- [ ] **[S] Re-pull once 25/26 is final if it was pulled mid-season.** The cache is a point
  in time; `--refresh` re-scrapes (several minutes, paced by `utils/http_client`).
- [ ] **[S] Run the script every October, right after `LIVE_SEASON` rolls over.**
  `PRIOR_PANEL_SEASON` is derived from `LIVE_SEASON` in `frontend/constants.ts`, so the
  label and the dropdown roll over on their own — the *data* does not. The season the UI
  starts offering is whichever one just ended, and until
  `build_season_splits.py --season <that season>` has run, the tables have nothing for it
  and every panel's fallback shows "No data for this season". The panels degrade honestly
  rather than breaking, but the offer is useless until the script runs.
- [ ] **[M] Decide whether to offer two seasons back.** The script takes any `--season`
  unchanged; `PANEL_SEASON_OPTIONS` currently derives exactly one prior season.
- [ ] **[M] Revisit `PANEL_MIN_GAMES` after a full season of use.** Set to 10: below that
  a panel shows "Not enough data for this season (N games played, 10 needed)" and offers
  the prior season instead of drawing the splits. The number is a judgement, not a
  measurement — these panels cut a season into six zones, twelve play types or three shot
  types, so each slice gets a fraction of an already small sample, and a one-game shot map
  draws just as confidently as a sixty-game one. Deliberately stricter than
  `PRIOR_SEASON_MIN_GAMES` (5), which answers the easier question of whether a season is
  substantial enough to be someone's prior season at all.
- [ ] **[M] Similar Players is wired but not backed.** Its dropdown exists and says so
  plainly. A prior-season version has to rank comps from that season's rosters and read
  `historical_player_props` rather than the live slate, which is a separate build.
- [ ] **[S] Watch the assist-zone team list.** `scrapers/assist_zones.py` derives its teams
  from the live `season_stats.csv` unless a caller passes `team_ids`. That is correct for
  the daily pipeline and was silently capping the 2025-26 pull at 115 players (8 teams)
  until the explicit list was added — the same trap waits for any other off-season caller.
