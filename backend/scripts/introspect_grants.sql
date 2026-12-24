-- The privilege surface of the public schema, one compact row per object. Changes nothing.
-- Lives here rather than supabase/ for the same reason as introspect_schema.sql and
-- diagnose_disk_io.sql: .gitignore:49 ignores /supabase/* except migrations/.
--
-- Separate from introspect_schema.sql because that one dumps every column, index and
-- constraint and is far too large to paste back through a chat window -- the first
-- attempt truncated at 50k characters having covered 4 of ~16 tables. This returns only
-- what the revoke migration needs in order to be correct.
--
-- WHY IT IS NEEDED AT ALL: the revoke list cannot be derived from the migration files.
-- Only 7 of these tables have a `create table` anywhere in the repo; the rest were
-- created by hand in the SQL editor and carry whatever Supabase's bootstrap default
-- privileges gave them. Two things the first (truncated) introspection run already
-- exposed that no amount of reading migrations would have found:
--
--   * `games` and `players` carry a second policy named "public read", granted to the
--     pseudo-role PUBLIC with `using (true)`, present in no migration in this repo.
--   * `cron_state` and `pick_ledger` -- documented as service-role-only -- hold
--     anon/authenticated SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES and
--     TRIGGER. RLS-with-no-policy is the only thing denying it, which is why probing
--     over PostgREST cannot see it, and why `disable row level security` on
--     pick_ledger would hand anon write access to the pick history.
--
-- HOW TO RUN
--   Supabase dashboard -> SQL Editor -> paste this whole file -> Run, then copy the
--   whole grid back. `schema_acl` repeats on every row (it is a property of the schema,
--   not the table): an entry beginning with `=` is the grant to PUBLIC, which a
--   named-role `revoke usage on schema public from anon` does NOT remove.

select
  rel.relname                                   as object,
  rel.relkind                                   as kind,       -- r table, v view, m matview, p partitioned, f foreign
  rel.relrowsecurity                            as rls,
  rel.relforcerowsecurity                       as rls_forced,

  -- Every privilege held by a role that is not service_role/postgres. This is the set
  -- the revoke migration has to cover; `-` means already clean.
  coalesce((
    select string_agg(distinct g.grantee || ':' || g.privilege_type, ' ')
    from information_schema.role_table_grants g
    where g.table_schema = 'public'
      and g.table_name = rel.relname
      and g.grantee in ('anon', 'authenticated', 'PUBLIC')
  ), '-')                                       as risky_grants,

  -- Policy name -> the roles it applies to. A policy naming `public` covers anon even
  -- though anon is never mentioned, which is how "public read" stayed hidden.
  coalesce((
    select string_agg(p.policyname || '->' || array_to_string(p.roles, '/'), ' | ')
    from pg_policies p
    where p.schemaname = 'public'
      and p.tablename = rel.relname
  ), '-')                                       as policies,

  (select array_to_string(nspacl, ' ')
   from pg_namespace where nspname = 'public')  as schema_acl

from pg_class rel
join pg_namespace ns on ns.oid = rel.relnamespace
where ns.nspname = 'public'
  -- Views and matviews included deliberately: RLS does not protect a view the way it
  -- protects a table, and a view owned by a privileged role reads straight through the
  -- underlying table's RLS. A table-only listing hides exactly the objects most likely
  -- to have been missed.
  and rel.relkind in ('r', 'v', 'm', 'p', 'f')
order by rel.relname;
