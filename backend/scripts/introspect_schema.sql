-- Dump the public schema's shape as one JSON cell, for rendering into a baseline
-- migration. NOT a migration: it changes nothing and must never be applied as one.
-- It lives here rather than in supabase/ because .gitignore:49 ignores /supabase/*
-- except migrations/, so a file there would be silently untracked.
--
-- WHY THIS EXISTS: nine core tables -- players, player_props, games, line_movements,
-- archive_gamelogs, historical_odds, historical_player_props, game_markets_current,
-- nba_injury_reports_current -- have no DDL anywhere in the repo. They exist only in
-- the live Supabase project, so the database is not rebuildable from a checkout. That
-- matters most for pick_ledger: the code is reproducible from git, the CLV measurement
-- history is not.
--
-- WHY NOT pg_dump: no direct Postgres credential exists in this repo or on the dev
-- machine -- only PostgREST API keys (service role / secret / anon), which cannot
-- execute DDL or read information_schema. pg_dump is installed but has nothing to
-- connect with. This query is the substitute that needs no new credential.
--
-- HOW TO RUN
--   1. Supabase dashboard -> SQL Editor -> paste this whole file -> Run.
--   2. The result is a single row, single column named schema_json. Copy the cell.
--   3. Hand it back; it gets rendered into supabase/migrations/*_baseline_schema.sql.
--
-- It selects no application rows -- only catalog metadata -- so the output carries
-- column names and types, never player or odds data. The one field worth a glance
-- before pasting is `anon_grants`, which names roles and privileges only.

with cols as (
  select
    c.table_name,
    jsonb_agg(
      jsonb_build_object(
        'column', c.column_name,
        'position', c.ordinal_position,
        'type', c.data_type,
        'udt', c.udt_name,
        'max_length', c.character_maximum_length,
        'numeric_precision', c.numeric_precision,
        'numeric_scale', c.numeric_scale,
        'nullable', c.is_nullable,
        'default', c.column_default,
        'identity', c.is_identity,
        'comment', col_description(
          (quote_ident(c.table_schema) || '.' || quote_ident(c.table_name))::regclass,
          c.ordinal_position
        )
      )
      order by c.ordinal_position
    ) as columns
  from information_schema.columns c
  where c.table_schema = 'public'
  group by c.table_name
),

idx as (
  select
    i.tablename as table_name,
    jsonb_agg(
      jsonb_build_object('name', i.indexname, 'def', i.indexdef)
      order by i.indexname
    ) as indexes
  from pg_indexes i
  where i.schemaname = 'public'
  group by i.tablename
),

pol as (
  select
    p.tablename as table_name,
    jsonb_agg(
      jsonb_build_object(
        'name', p.policyname,
        'permissive', p.permissive,
        'roles', p.roles,
        'cmd', p.cmd,
        'using', p.qual,
        'with_check', p.with_check
      )
      order by p.policyname
    ) as policies
  from pg_policies p
  where p.schemaname = 'public'
  group by p.tablename
),

cons as (
  select
    rel.relname as table_name,
    jsonb_agg(
      jsonb_build_object(
        'name', con.conname,
        'type', con.contype,
        'def', pg_get_constraintdef(con.oid)
      )
      order by con.conname
    ) as constraints
  from pg_constraint con
  join pg_class rel on rel.oid = con.conrelid
  join pg_namespace ns on ns.oid = rel.relnamespace
  where ns.nspname = 'public'
  group by rel.relname
),

-- Roles and privileges only, no data. This is also the authoritative answer to
-- "which tables can anon still read?", which the migration files alone got wrong:
-- they implied six, and the real count was ten.
grants as (
  select
    g.table_name,
    jsonb_agg(distinct (g.grantee || ':' || g.privilege_type)) as role_grants
  from information_schema.role_table_grants g
  where g.table_schema = 'public'
    and g.grantee in ('anon', 'authenticated', 'PUBLIC')
  group by g.table_name
),

tbl as (
  select
    rel.relname as table_name,
    rel.relkind as kind,
    rel.relrowsecurity as rls_enabled,
    rel.relforcerowsecurity as rls_forced,
    obj_description(rel.oid) as table_comment
  from pg_class rel
  join pg_namespace ns on ns.oid = rel.relnamespace
  where ns.nspname = 'public'
    -- Deliberately not just 'r'. A view or materialised view granted to anon in the
    -- SQL editor is invisible to a plain-table listing, is not protected by RLS the
    -- way a table is, and can read straight through a table's RLS when it is owned
    -- by a privileged role -- so the objects most likely to be missed are exactly
    -- the ones an 'r' filter hides. r=table, v=view, m=matview, p=partitioned,
    -- f=foreign.
    and rel.relkind in ('r', 'v', 'm', 'p', 'f')
)

select jsonb_pretty(
  jsonb_build_object(
    'generated_at', now()::text,
    'database', current_database(),
    'anon_has_public_schema_usage', has_schema_privilege('anon', 'public', 'USAGE'),
    'authenticated_has_public_schema_usage',
      has_schema_privilege('authenticated', 'public', 'USAGE'),
    'tables', (
      select jsonb_object_agg(
        t.table_name,
        jsonb_build_object(
          'kind', t.kind,
          'rls_enabled', t.rls_enabled,
          'rls_forced', t.rls_forced,
          'comment', t.table_comment,
          'columns', coalesce(c.columns, '[]'::jsonb),
          'constraints', coalesce(k.constraints, '[]'::jsonb),
          'indexes', coalesce(i.indexes, '[]'::jsonb),
          'policies', coalesce(p.policies, '[]'::jsonb),
          'anon_grants', coalesce(g.role_grants, '[]'::jsonb)
        )
      )
      from tbl t
      left join cols c on c.table_name = t.table_name
      left join idx i on i.table_name = t.table_name
      left join pol p on p.table_name = t.table_name
      left join cons k on k.table_name = t.table_name
      left join grants g on g.table_name = t.table_name
    )
  )
) as schema_json;
