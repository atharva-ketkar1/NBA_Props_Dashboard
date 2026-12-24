-- Read-only diagnostic for "disk IO budget about to be exhausted". Changes nothing.
-- Lives here rather than supabase/ for the same reason as introspect_schema.sql:
-- .gitignore:49 ignores /supabase/* except migrations/.
--
-- WHY THIS EXISTS: the Supabase CLI's `inspect db` commands need either a linked
-- project or a direct Postgres connection string+password; this repo only carries
-- PostgREST keys (service role / secret / anon) in backend/.env, which can't open a
-- direct Postgres connection. This query substitutes for that, using only
-- pg_stat_user_tables/pg_statio_user_tables (always available) plus pg_stat_statements
-- (used only if the extension is already enabled -- checked first, never assumed).
--
-- HOW TO RUN
--   1. Supabase dashboard -> SQL Editor -> paste this whole file -> Run.
--   2. Read each result set top-to-bottom; the heaviest table/query floats to the top.
--
-- Candidates going in, per CLAUDE.md: line_movements is upserted on every cron tick
-- (every 5 min, ~57x/day) and Postgres rewrites the whole TOASTed jsonb value on each
-- upsert even after delta-encoding -- that's the prime suspect for sustained write IO.
-- pipeline_health/cron_state write just as often but are small rows. pick_ledger and
-- the frontend's player-detail/archive API routes are read-side candidates.

-- 1) Per-table heap + TOAST I/O (blocks read from disk vs served from cache).
--    A table with a high ratio of heap_blks_read to heap_blks_hit, or where
--    toast_blks_read/hit dominates, is one that forces disk hits rather than cache hits.
select
  relname as table_name,
  heap_blks_read,
  heap_blks_hit,
  round(100.0 * heap_blks_hit / nullif(heap_blks_hit + heap_blks_read, 0), 1) as heap_cache_hit_pct,
  toast_blks_read,
  toast_blks_hit,
  idx_blks_read,
  idx_blks_hit
from pg_statio_user_tables
order by (coalesce(heap_blks_read, 0) + coalesce(toast_blks_read, 0) + coalesce(idx_blks_read, 0)) desc
limit 20;

-- 2) Per-table write activity -- tuples updated/inserted/deleted, autovacuum/autoanalyze
--    counts and timing. A table with a huge n_tup_upd relative to its row count (see
--    query 4) and frequent autovacuum is the upsert-rewrite pattern described above.
select
  relname as table_name,
  n_tup_ins,
  n_tup_upd,
  n_tup_del,
  n_tup_hot_upd,
  n_live_tup,
  n_dead_tup,
  last_autovacuum,
  autovacuum_count,
  last_autoanalyze,
  autoanalyze_count
from pg_stat_user_tables
order by n_tup_upd desc
limit 20;

-- 3) On-disk size per table, including TOAST and indexes -- a jsonb column whose rows
--    are individually small but whose TOAST table is huge means lots of small, frequent
--    out-of-line writes rather than one big table.
select
  relname as table_name,
  pg_size_pretty(pg_total_relation_size(relid)) as total_size,
  pg_size_pretty(pg_relation_size(relid)) as table_size,
  pg_size_pretty(pg_total_relation_size(relid) - pg_relation_size(relid)) as toast_plus_index_size
from pg_stat_user_tables
order by pg_total_relation_size(relid) desc
limit 20;

-- 4) Top queries by actual I/O time, if pg_stat_statements is enabled (most Supabase
--    projects have it on by default under extensions; this just checks rather than
--    assuming). shared_blks_read/dirtied are the direct disk-IO-budget cost.
select exists (
  select 1 from pg_extension where extname = 'pg_stat_statements'
) as pg_stat_statements_enabled;

-- If the above returns true, run this separately (commented out so the first pass
-- never errors on projects without the extension):
--
-- select
--   query,
--   calls,
--   total_exec_time,
--   shared_blks_read,
--   shared_blks_dirtied,
--   shared_blks_written,
--   round(shared_blks_dirtied::numeric / nullif(calls, 0), 1) as dirtied_per_call
-- from pg_stat_statements
-- order by shared_blks_dirtied desc
-- limit 20;
