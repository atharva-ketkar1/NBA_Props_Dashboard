-- Revoke every anon/authenticated privilege on the public schema.
--
-- 20260321_public_dashboard_readonly_rls.sql opened six tables to `anon` with
-- `for select ... using (true)` back when the browser talked to Supabase directly.
-- It no longer does: nothing under frontend/ imports supabase-js, and the only
-- createClient call in live code is server-side in frontend/api/_lib/supabaseAdmin.ts.
-- The browser reaches data exclusively through /api/*.
--
-- While those grants stand, the entire API gauntlet -- the x-propx-client header
-- check and per-route limiter in api/_lib/http.ts, and the short-lived signed tokens
-- that api/_lib/access.ts requires for player, archive and track-record reads -- is
-- bypassable by anyone holding the anon key and talking to PostgREST directly. The
-- only thing preventing that is the key not being published anywhere.
--
-- ==========================================================================
-- READ THIS BEFORE APPLYING: the table list below must be confirmed against
-- live introspection, not against these migration files. Run
-- backend/scripts/introspect_schema.sql first and reconcile `anon_grants`.
-- ==========================================================================
--
-- Why that warning exists, learned the expensive way. This file was first written
-- by enumerating grants from the migrations, which produced 10 tables. That was
-- wrong, because **the schema is not in the migrations**: only 7 of these tables
-- have a `create table` anywhere in the repo. The rest were created by hand in the
-- SQL editor, so they carry whatever Supabase's default privileges gave them and no
-- migration mentions them at all.
--
-- Measured against the live project with the anon key on 2026-12-23:
--   * The 10 tables enumerated from migrations: all readable.
--   * historical_player_props, game_markets_current, nba_injury_reports_current --
--     absent from every migration, read by live code, and **also readable**.
-- So the real count is 13. A check that probes only the tables already on the list
-- cannot discover one that is missing from it.
--
-- Three structural corrections over the first draft, each verified on a scratch
-- PostgreSQL 17.6 cluster:
--
--  1. `revoke usage on schema public from anon, authenticated` is a NO-OP on its
--     own. Schema public carries an implicit USAGE grant to the pseudo-role PUBLIC
--     (the `=U/` entry in nspacl), so a named-role revoke leaves it intact and
--     has_schema_privilege('anon','public','USAGE') stays true. It only takes effect
--     once PUBLIC is revoked too, which is why the line below does that -- and note
--     that is deliberately broader: it removes usage from every role not holding it
--     explicitly, so service_role is re-granted immediately after.
--  2. `revoke select` leaves INSERT/UPDATE/DELETE behind. Tables created by hand got
--     `anon=arwdDxtm` from the bootstrap default privileges, and 20261022 never
--     revoked writes at all. Use `revoke all`.
--  3. Default privileges must revoke ALL on tables, and cover sequences and
--     functions, which the bootstrap also grants (anon=rwU on sequences, anon=X on
--     functions).
--
-- Tables deliberately already service-role-only, left untouched: cron_state,
-- pipeline_health, pick_ledger.
--
-- REVERSAL IS NOT A SINGLE RE-RUN. Re-running 20260321 restores the schema usage
-- grant and the six original policies, but: it does not undo the `alter default
-- privileges` lines, and -- more dangerous -- it re-grants schema usage while the
-- three un-enumerated tables below have been revoked, so a "clean revert" would
-- restore a *different* privilege set than existed before. If you need to roll back,
-- do it from the introspection output captured before applying this, not from here.

begin;

-- Tables with policies from 20260321_public_dashboard_readonly_rls.sql
drop policy if exists public_dashboard_read_players on public.players;
drop policy if exists public_dashboard_read_player_props on public.player_props;
drop policy if exists public_dashboard_read_line_movements on public.line_movements;
drop policy if exists public_dashboard_read_games on public.games;
drop policy if exists public_dashboard_read_archive_gamelogs on public.archive_gamelogs;
drop policy if exists public_dashboard_read_historical_odds on public.historical_odds;

-- ... and from the three migrations that each added their own afterwards
drop policy if exists public_dashboard_read_edge_scores_current on public.edge_scores_current;
drop policy if exists public_dashboard_read_game_markets_closing on public.game_markets_closing;
drop policy if exists public_dashboard_read_player_season_splits on public.player_season_splits;
drop policy if exists public_dashboard_read_team_season_defense on public.team_season_defense;

-- All 13 anon-readable tables. `revoke all`, not `revoke select` -- see correction 2.
-- A table missing from an environment makes this statement ERROR and, inside the
-- begin/commit, roll the whole migration back. That is the intended failure mode:
-- a clean total no-op plus a loud error, never a partial apply.
revoke all on table public.players from anon, authenticated;
revoke all on table public.player_props from anon, authenticated;
revoke all on table public.line_movements from anon, authenticated;
revoke all on table public.games from anon, authenticated;
revoke all on table public.archive_gamelogs from anon, authenticated;
revoke all on table public.historical_odds from anon, authenticated;
revoke all on table public.edge_scores_current from anon, authenticated;
revoke all on table public.game_markets_closing from anon, authenticated;
revoke all on table public.player_season_splits from anon, authenticated;
revoke all on table public.team_season_defense from anon, authenticated;

-- The three that exist only in the live project, with no DDL in this repo. These
-- are the ones the first draft missed; they are read by frontend/api and backend.
revoke all on table public.historical_player_props from anon, authenticated;
revoke all on table public.game_markets_current from anon, authenticated;
revoke all on table public.nba_injury_reports_current from anon, authenticated;

-- Catch anything the list still misses, including views and materialised views,
-- which per-table revokes above do not cover and which RLS does not protect.
revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on all functions in schema public from anon, authenticated;

-- Future objects. Scope caveat: default privileges attach to the role that CREATES
-- the object, so this covers tables made by the role running this migration (the
-- SQL editor's postgres role, which is how every table here was made) and not those
-- made by another role. A safety net, not a guarantee.
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke all on functions from anon, authenticated;

-- Broadest, and the one that actually closes un-enumerated objects. Must include
-- PUBLIC or it does nothing at all -- see correction 1.
revoke usage on schema public from anon, authenticated;
revoke usage on schema public from public;

-- Restore what the platform needs. service_role holds usage via an explicit grant in
-- nspacl, but re-granting is idempotent and makes the intent legible; postgres keeps
-- access through ownership.
grant usage on schema public to service_role;
grant usage on schema public to postgres;

commit;

-- Verify after applying, in the SQL editor -- inspection of nspacl is not enough:
--   select has_schema_privilege('anon','public','USAGE');          -- expect false
--   select has_schema_privilege('authenticated','public','USAGE'); -- expect false
--   select has_schema_privilege('service_role','public','USAGE');  -- expect true
-- Then re-probe with the anon key over PostgREST and expect a permission error on
-- all 13 tables. Do not trust a 200 with an empty [] as proof of anything.
