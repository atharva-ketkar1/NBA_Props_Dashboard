-- Durable, narrow, append-only record of every published pick, so the Signal Score's
-- live performance survives VM loss and outlives the two rolling JSON files it exists
-- in today (edge_scores_history.json capped at 120, edge_score_results_history.json
-- capped at 60), neither of which is in Supabase or read by the frontend.
--
-- One row per pick, NOT one jsonb row per date. CLAUDE.md records why that shape is
-- dangerous: `line_movements` was one jsonb row per game_date, Postgres rewrote and
-- WAL-logged the whole TOASTed value on every upsert, and that took the database down
-- on 2026-11-23. Volume here is small (~15 picks/slate x ~170 slates ~= 2,500 rows a
-- season), and a narrow row means a tick only ever touches the rows it changed.
--
-- Three field groups, matched to backend/utils/pick_ledger.py's `build_ledger_rows`:
--   * identity   -- which prop this is.
--   * published  -- the price taken, immutable once first recorded. `pick_ledger.py`
--                   guards this in application code (a later sync carries the first-
--                   seen values forward), not with a trigger, so the guard lives next
--                   to the fingerprinting logic it has to agree with.
--   * closing / result -- the only two groups a later tick may still change.

create table if not exists public.pick_ledger (
    game_date               date        not null,
    recommendation_key      text        not null,

    -- identity
    player_id               bigint,
    player_name             text,
    team                    text,
    opponent                text,
    game_id                 text,
    stat_type               text,
    pick                    text,
    sportsbook              text,

    -- published (immutable once first recorded)
    line                    double precision,
    odds                    double precision,
    opposite_odds           double precision,
    edge_score              double precision,
    confidence              double precision,
    model_prob_pick         double precision,
    market_prob_pick        double precision,
    origin                  text,
    first_logged_at         timestamptz,
    refresh_label           text,

    -- closing
    closing_line            double precision,
    closing_odds            double precision,
    closing_opposite_odds   double precision,

    -- result
    result_status           text        not null default 'pending',
    final_value              double precision,
    result_note              text,
    graded_at                timestamptz,

    -- bookkeeping
    updated_at               timestamptz not null default now(),

    primary key (game_date, recommendation_key)
);

comment on table public.pick_ledger is
    'One durable row per published pick: the price taken, the closing price, and the graded result. Read by backend/utils/pick_ledger.py and (once built) the operator track-record panel.';

create index if not exists pick_ledger_game_date_idx on public.pick_ledger (game_date);
create index if not exists pick_ledger_result_status_idx on public.pick_ledger (result_status);
create index if not exists pick_ledger_edge_score_idx on public.pick_ledger (edge_score);

-- Service role (the VM) only, same shape as pipeline_health: RLS on, no anon policy.
-- The frontend reads this through a serverless route holding the service key, not
-- directly, so no anon grant is needed.
alter table public.pick_ledger enable row level security;

create or replace function public.pick_ledger_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
    new.updated_at = now();
    return new;
end;
$$;

drop trigger if exists pick_ledger_set_updated_at on public.pick_ledger;
create trigger pick_ledger_set_updated_at
    before update on public.pick_ledger
    for each row
    execute function public.pick_ledger_touch_updated_at();
