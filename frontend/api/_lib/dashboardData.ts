import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getOptionalEnv, getSupabaseAdmin } from './supabaseAdmin.js';
import {
  buildFutureDates,
  getDashboardDate,
  getFastRefreshDates,
} from '../../utils/dashboardDate.js';
import {
  PRIOR_SEASON_MIN_GAMES,
  liveSeasonKey,
  priorSeasonKeys,
} from '../../constants.js';
import { rankSimilarPlayersBothModes } from '../../utils/similarPlayers.js';
import { playerHasAnyProp } from '../../utils/propResolution.js';
import type {
  EdgeScorePayload,
  Player,
  PlayerPropsByDate,
  SportsbookId,
} from '../../types.js';
import type { PickLedgerRow } from './trackRecord.js';

const PLAYER_PROP_SELECT = 'player_id, stat_type, sportsbook, line, over_odds, under_odds, implied, game_date, game_id, updated_at';
const PLAYER_BASE_SELECT = 'id, name, team, position, height_inches, weight_lbs, stats';
const PLAYER_DETAIL_SELECT = 'game_log, shooting_zones, assist_zones, opp_def_zones, opp_def_zones_positional, opp_assist_zones, opp_assist_zones_positional, shot_type_analysis, play_type_analysis';
const PLAYER_SIMILAR_SELECT = 'id, name, team, position, height_inches, weight_lbs, opponents_played, stats, play_type_analysis, shot_type_analysis';
const HISTORICAL_ODDS_SELECT = 'game_date, props, source';
const HISTORICAL_PLAYER_PROP_SELECT = 'game_date, stat_type, sportsbook, line, over_odds, under_odds, implied, source, captured_at, is_closing_line';
const INITIAL_LINE_SELECT = 'game_date, snapshots, updated_at';
const LINE_META_SELECT = 'game_date, updated_at';
const SLATE_SELECT = 'game_id, game_date, home_team_tricode, away_team_tricode, is_live, is_final';
const GAME_MARKETS_SELECT = 'game_id, has_action_network_markets, markets, source, source_query_date, source_generated_at, updated_at';
const NBA_INJURY_REPORT_SELECT = 'game_id, game_date, has_injury_report, teams, source, source_query_date, report_timestamp_et, source_generated_at, updated_at';
const PAGE_SIZE = 1000;
const MAX_CONFIGURABLE_UPCOMING_PROP_DAYS = 7;
const DEFAULT_MAX_UPCOMING_PROP_DAYS = 7;
const MAX_UPCOMING_PROP_DAYS = Math.min(
  MAX_CONFIGURABLE_UPCOMING_PROP_DAYS,
  Math.max(1, getServerNumberEnv('DASHBOARD_MAX_UPCOMING_PROP_DAYS', DEFAULT_MAX_UPCOMING_PROP_DAYS)),
);
const DEFAULT_BOOTSTRAP_PROP_DAYS = MAX_UPCOMING_PROP_DAYS;
// Was `Math.min(2, MAX_UPCOMING_PROP_DAYS)`. The similar-players candidate
// pool is built from whoever has a prop within this window (see
// fetchSimilarCandidatesPayload), so 2 days meant "similar players" could
// only ever be players whose own team happened to play within the next day
// or two of the target's game -- for Paul George (BOS, playing DET on a
// Saturday) that was exactly 4 players leaguewide, all Memphis, because
// Memphis also played that Saturday. Matching bootstrap's full window fixes
// the pool size; it costs an extra prop-rows fetch, not an extra request,
// since fetchAllPlayerPropsForDates caches by its date list.
const DEFAULT_SIMILAR_PROP_DAYS = MAX_UPCOMING_PROP_DAYS;
const DEFAULT_PLAYERS_CACHE_MS = 60_000;
const DEFAULT_PROPS_CACHE_MS = 30_000;
const DEFAULT_GAMES_CACHE_MS = 60_000;
const DEFAULT_LINE_META_CACHE_MS = 15_000;
const DEFAULT_LINE_ROWS_CACHE_MS = 30_000;
const DEFAULT_PLAYER_DETAIL_CACHE_MS = 5 * 60_000;
const DEFAULT_ARCHIVE_CACHE_MS = 60 * 60_000;
const DEFAULT_SIMILAR_CACHE_MS = 60_000;
const DEFAULT_EDGE_CACHE_MS = 15_000;
const DEFAULT_HISTORICAL_LEGACY_FALLBACK = true;
const HISTORICAL_SOURCE_PRIORITY: Record<string, number> = {
  closing_line: 3,
  pre_game_snapshot_fallback: 2,
  last_snapshot_fallback: 1,
  line_movements_fallback: 1,
};
const LEGACY_HISTORICAL_BOOK_MAP: Record<string, string> = {
  dk: 'draftkings',
  fd: 'fanduel',
  pp: 'pp',
  draftkings: 'draftkings',
  fanduel: 'fanduel',
  prizepicks: 'pp',
};
const SUPPORTED_SPORTSBOOK_IDS: SportsbookId[] = ['dk', 'fd', 'mgm', 'cz', 'pp'];
const FALLBACK_SPORTSBOOK_PRIORITY: SportsbookId[] = ['pp', 'fd', 'dk', 'mgm', 'cz'];

declare global {
  // eslint-disable-next-line no-var
  var __propsmadnessDashboardCache:
    | Map<string, { expiresAt: number; value: unknown }>
    | undefined;
  // eslint-disable-next-line no-var
  var __propsmadnessDashboardInflight:
    | Map<string, Promise<unknown>>
    | undefined;
}

const dashboardCache = globalThis.__propsmadnessDashboardCache ??= new Map();
const dashboardInflight = globalThis.__propsmadnessDashboardInflight ??= new Map();
const currentFilePath = fileURLToPath(import.meta.url);
const currentDir = path.dirname(currentFilePath);
// A `vercel dev` convenience ONLY, and not production resilience: backend/data is
// gitignored, so neither file is ever deployed and both readers return null on
// Vercel. That is worth stating because the code below reads as protected and is
// not -- when Supabase went down on 2026-11-23 the "fallback" branch could not
// fire. The cross-instance safety net is the CDN (see the cache profiles in
// api/edge.ts and _lib/http.ts), not these paths.
const LOCAL_EDGE_SCORE_PATH = path.resolve(currentDir, '..', '..', '..', 'backend', 'data', 'current', 'edge_scores_top15.json');
const LOCAL_NBA_INJURY_REPORT_PATH = path.resolve(currentDir, '..', '..', '..', 'backend', 'data', 'current', 'nba_injury_report.json');

function parsePositiveInteger(rawValue: string, fallbackValue: number) {
  const parsed = Number(rawValue);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallbackValue;
}

function getServerNumberEnv(name: string, fallbackValue: number) {
  return parsePositiveInteger(getOptionalEnv(name), fallbackValue);
}

function getServerBooleanEnv(name: string, fallbackValue: boolean) {
  const rawValue = getOptionalEnv(name);
  if (!rawValue) return fallbackValue;

  const normalized = rawValue.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }
  return fallbackValue;
}

function isSportsbookId(value: unknown): value is SportsbookId {
  return typeof value === 'string' && SUPPORTED_SPORTSBOOK_IDS.includes(value as SportsbookId);
}

function clampPropDayWindow(days: number) {
  return Math.min(MAX_UPCOMING_PROP_DAYS, Math.max(1, days));
}

const BOOTSTRAP_PROP_DAYS = clampPropDayWindow(
  getServerNumberEnv('DASHBOARD_BOOTSTRAP_PROP_DAYS', DEFAULT_BOOTSTRAP_PROP_DAYS),
);
const SIMILAR_PROP_DAYS = clampPropDayWindow(
  getServerNumberEnv('DASHBOARD_SIMILAR_PROP_DAYS', DEFAULT_SIMILAR_PROP_DAYS),
);
const PLAYERS_CACHE_MS = getServerNumberEnv('DASHBOARD_PLAYERS_CACHE_MS', DEFAULT_PLAYERS_CACHE_MS);
const PROPS_CACHE_MS = getServerNumberEnv('DASHBOARD_PROPS_CACHE_MS', DEFAULT_PROPS_CACHE_MS);
const GAMES_CACHE_MS = getServerNumberEnv('DASHBOARD_GAMES_CACHE_MS', DEFAULT_GAMES_CACHE_MS);
const LINE_META_CACHE_MS = getServerNumberEnv('DASHBOARD_LINE_META_CACHE_MS', DEFAULT_LINE_META_CACHE_MS);
const LINE_ROWS_CACHE_MS = getServerNumberEnv('DASHBOARD_LINE_ROWS_CACHE_MS', DEFAULT_LINE_ROWS_CACHE_MS);
const PLAYER_DETAIL_CACHE_MS = getServerNumberEnv('DASHBOARD_PLAYER_DETAIL_CACHE_MS', DEFAULT_PLAYER_DETAIL_CACHE_MS);
const ARCHIVE_CACHE_MS = getServerNumberEnv('DASHBOARD_ARCHIVE_CACHE_MS', DEFAULT_ARCHIVE_CACHE_MS);
const SIMILAR_CACHE_MS = getServerNumberEnv('DASHBOARD_SIMILAR_CACHE_MS', DEFAULT_SIMILAR_CACHE_MS);
const EDGE_CACHE_MS = getServerNumberEnv('DASHBOARD_EDGE_CACHE_MS', DEFAULT_EDGE_CACHE_MS);
const HISTORICAL_ODDS_LEGACY_FALLBACK = getServerBooleanEnv(
  'HISTORICAL_ODDS_LEGACY_FALLBACK',
  DEFAULT_HISTORICAL_LEGACY_FALLBACK,
);

function assertNoError(error: { message?: string } | null, context: string) {
  if (error) {
    throw new Error(`[supabase] ${context}: ${error.message ?? 'Unknown error'}`);
  }
}

function isMissingRelationError(error: { message?: string } | null, tableName: string) {
  const message = String(error?.message ?? '').toLowerCase();
  const tableToken = tableName.toLowerCase();
  return (
    (message.includes('relation') && message.includes('does not exist') && message.includes(tableToken))
    || (message.includes('could not find the table') && message.includes(tableToken))
    || (message.includes('schema cache') && message.includes(tableToken))
  );
}

function isMissingColumnError(error: { message?: string } | null, columnName: string) {
  const message = String(error?.message ?? '').toLowerCase();
  const columnToken = columnName.toLowerCase();
  return (
    message.includes(columnToken)
    && (
      (message.includes('column') && message.includes('does not exist'))
      || message.includes('could not find the')
      || message.includes('schema cache')
    )
  );
}

function buildCacheKey(parts: Array<string | number>) {
  return parts.join('::');
}

function getIsoTimestampMs(value?: string | null) {
  if (!value) {
    return null;
  }

  const timestamp = Date.parse(String(value));
  return Number.isFinite(timestamp) ? timestamp : null;
}

function shouldPreferLocalEdgePayload(
  localPayload: EdgeScorePayload | null,
  remotePayload: EdgeScorePayload | null,
) {
  if (!localPayload) {
    return false;
  }

  if (!remotePayload) {
    return true;
  }

  const localTimestamp = getIsoTimestampMs(localPayload.generated_at);
  const remoteTimestamp = getIsoTimestampMs(remotePayload.generated_at);

  if (localTimestamp !== null && remoteTimestamp !== null) {
    return localTimestamp > remoteTimestamp;
  }

  if (localTimestamp !== null && remoteTimestamp === null) {
    return true;
  }

  return false;
}

function readLocalEdgePayloadFallback(): EdgeScorePayload | null {
  if (!fs.existsSync(LOCAL_EDGE_SCORE_PATH)) {
    return null;
  }

  try {
    const rawPayload = JSON.parse(fs.readFileSync(LOCAL_EDGE_SCORE_PATH, 'utf8')) as Partial<EdgeScorePayload> | null;
    if (!rawPayload || typeof rawPayload !== 'object') {
      return null;
    }

    return {
      generated_at: String(rawPayload.generated_at ?? ''),
      refresh_label: String(rawPayload.refresh_label ?? 'local'),
      game_dates: Array.isArray(rawPayload.game_dates) ? rawPayload.game_dates : [],
      summary: rawPayload.summary && typeof rawPayload.summary === 'object' ? rawPayload.summary : {},
      recommendations: Array.isArray(rawPayload.recommendations) ? rawPayload.recommendations : [],
      notification: rawPayload.notification && typeof rawPayload.notification === 'object' ? rawPayload.notification : {},
    } satisfies EdgeScorePayload;
  } catch (error) {
    console.error('[edge fallback] Could not read local edge score artifact.', error);
    return null;
  }
}

function readLocalNbaInjuryReportRowsFallback(dates: string[]) {
  if (!fs.existsSync(LOCAL_NBA_INJURY_REPORT_PATH)) {
    return [];
  }

  const requestedDates = new Set((dates ?? []).map((value) => String(value ?? '').trim()).filter(Boolean));

  try {
    const rawPayload = JSON.parse(fs.readFileSync(LOCAL_NBA_INJURY_REPORT_PATH, 'utf8')) as {
      games?: any[];
      query_date?: string | null;
      source?: string | null;
      generated_at?: string | null;
      report_timestamp_et?: string | null;
    } | null;
    const rows = Array.isArray(rawPayload?.games) ? rawPayload.games : [];

    return rows
      .filter((row: any) => row?.game_id && requestedDates.has(String(row?.game_date ?? '').trim()))
      .map((row: any) => ({
        game_id: row.game_id,
        game_date: row.game_date ?? rawPayload?.query_date ?? null,
        has_injury_report: Boolean(row?.teams),
        teams: row?.teams && typeof row.teams === 'object' ? row.teams : {},
        source: rawPayload?.source ?? 'nba_official_injury_report',
        source_query_date: rawPayload?.query_date ?? row.game_date ?? null,
        report_timestamp_et: rawPayload?.report_timestamp_et ?? null,
        source_generated_at: rawPayload?.generated_at ?? null,
        updated_at: rawPayload?.generated_at ?? null,
      }));
  } catch (error) {
    console.error('[injury fallback] Could not read local NBA injury report artifact.', error);
    return [];
  }
}

function getHistoricalSourcePriority(source?: string | null) {
  if (!source) return 0;
  return HISTORICAL_SOURCE_PRIORITY[source] ?? 0;
}

function reshapeHistoricalOddsRows(rows: any[]) {
  const byDate = new Map<string, {
    props: Record<string, any>;
    source: string | null;
    capturedAt: string | null;
  }>();

  for (const row of rows ?? []) {
    const gameDate = String(row?.game_date ?? '').trim();
    const statType = String(row?.stat_type ?? '').trim();
    const sportsbook = LEGACY_HISTORICAL_BOOK_MAP[String(row?.sportsbook ?? '').trim()] ?? String(row?.sportsbook ?? '').trim();

    if (!gameDate || !statType || !sportsbook) {
      continue;
    }

    const existing = byDate.get(gameDate) ?? {
      props: {},
      source: null,
      capturedAt: null,
    };

    existing.props[statType] ??= {};
    existing.props[statType][sportsbook] = {
      line: row.line,
      over: row.over_odds ?? null,
      under: row.under_odds ?? null,
      implied: row.implied ?? null,
    };

    if (getHistoricalSourcePriority(row.source) >= getHistoricalSourcePriority(existing.source)) {
      existing.source = row.source ?? existing.source;
    }

    if (row.captured_at && (!existing.capturedAt || String(row.captured_at) > existing.capturedAt)) {
      existing.capturedAt = String(row.captured_at);
    }

    byDate.set(gameDate, existing);
  }

  return Array.from(byDate.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([game_date, entry]) => ({
      game_date,
      props: entry.props,
      source: entry.source,
      captured_at: entry.capturedAt,
    }));
}

function unwrapHistoricalPropsTree(rawProps: any) {
  if (rawProps && typeof rawProps === 'object' && rawProps.props && typeof rawProps.props === 'object') {
    return rawProps.props;
  }
  return rawProps ?? {};
}

function mergeHistoricalPropsTrees(preferredProps: any, fallbackProps: any) {
  const normalizedFallbackProps = unwrapHistoricalPropsTree(fallbackProps);
  const normalizedPreferredProps = unwrapHistoricalPropsTree(preferredProps);
  const merged: Record<string, any> = {
    ...(normalizedFallbackProps ?? {}),
  };

  Object.entries(normalizedPreferredProps ?? {}).forEach(([statType, preferredBooks]) => {
    const normalizedPreferredBooks = preferredBooks && typeof preferredBooks === 'object'
      ? preferredBooks
      : {};

    merged[statType] = {
      ...(normalizedFallbackProps?.[statType] ?? {}),
      ...normalizedPreferredBooks,
    };
  });

  return merged;
}

function mergeHistoricalOddsRows(preferredRows: any[], fallbackRows: any[]) {
  const byDate = new Map<string, any>();

  for (const row of fallbackRows ?? []) {
    const gameDate = String(row?.game_date ?? '').trim();
    if (!gameDate) continue;
    byDate.set(gameDate, row);
  }

  for (const row of preferredRows ?? []) {
    const gameDate = String(row?.game_date ?? '').trim();
    if (!gameDate) continue;
    const fallbackRow = byDate.get(gameDate);
    if (!fallbackRow) {
      byDate.set(gameDate, row);
      continue;
    }

    byDate.set(gameDate, {
      ...fallbackRow,
      ...row,
      props: mergeHistoricalPropsTrees(row?.props, fallbackRow?.props),
      source: getHistoricalSourcePriority(row?.source) >= getHistoricalSourcePriority(fallbackRow?.source)
        ? row?.source ?? fallbackRow?.source ?? null
        : fallbackRow?.source ?? row?.source ?? null,
      captured_at: row?.captured_at ?? fallbackRow?.captured_at ?? null,
    });
  }

  return Array.from(byDate.values()).sort((a, b) => (
    String(a?.game_date ?? '').localeCompare(String(b?.game_date ?? ''))
  ));
}

async function readCached<T>(key: string, ttlMs: number, loader: () => Promise<T>) {
  const now = Date.now();
  const cachedEntry = dashboardCache.get(key);

  if (cachedEntry && cachedEntry.expiresAt > now) {
    return cachedEntry.value as T;
  }

  const inflightEntry = dashboardInflight.get(key);
  if (inflightEntry) {
    return inflightEntry as Promise<T>;
  }

  const loadPromise = (async () => {
    try {
      const value = await loader();
      dashboardCache.set(key, {
        expiresAt: Date.now() + ttlMs,
        value,
      });
      return value;
    } catch (error) {
      if (cachedEntry) {
        return cachedEntry.value as T;
      }
      throw error;
    } finally {
      dashboardInflight.delete(key);
    }
  })();

  dashboardInflight.set(key, loadPromise as Promise<unknown>);
  return loadPromise;
}

export function serializeLineMovementVersion(rows: Array<{ game_date?: string; updated_at?: string | null }>) {
  return (rows ?? [])
    .map((row) => `${row.game_date ?? ''}:${row.updated_at ?? ''}`)
    .sort()
    .join('|');
}

function buildPropsByDateMap(props: any[]): Record<number, PlayerPropsByDate> {
  const propsByDateMap: Record<number, PlayerPropsByDate> = {};

  for (const row of props ?? []) {
    const gameDateKey = row.game_date || '__undated__';
    if (!propsByDateMap[row.player_id]) propsByDateMap[row.player_id] = {};
    if (!propsByDateMap[row.player_id][row.stat_type]) propsByDateMap[row.player_id][row.stat_type] = {};
    if (!propsByDateMap[row.player_id][row.stat_type][row.sportsbook]) propsByDateMap[row.player_id][row.stat_type][row.sportsbook] = {};
    propsByDateMap[row.player_id][row.stat_type][row.sportsbook][gameDateKey] = {
      line: row.line,
      over: row.over_odds,
      under: row.under_odds,
      implied: row.implied,
      game_date: row.game_date,
      game_id: row.game_id,
      updated_at: row.updated_at,
    };
  }

  return propsByDateMap;
}

function buildSimilarityPlayers(players: any[], props: any[], selectedGameDate?: string | null): Player[] {
  const propsByDateMap = buildPropsByDateMap(props ?? []);

  return (players ?? []).map((player: any) => ({
    id: player.id,
    name: player.name,
    team: player.team,
    position: player.position,
    // These three are what make DB-mode ranking match JSON mode. They are
    // mapped explicitly like everything else here, so leaving them out would
    // silently make comps size-blind and opponent-blind on the served path
    // while working fine locally -- the worst kind of divergence.
    height_inches: player.height_inches ?? null,
    weight_lbs: player.weight_lbs ?? null,
    opponents_played: player.opponents_played ?? null,
    stats: player.stats ?? {},
    // Deliberately empty: PLAYER_SIMILAR_SELECT does not fetch game logs, which
    // is why `opponents_played` exists as a precomputed summary.
    game_log: [],
    props: {},
    props_by_date: propsByDateMap[player.id] ?? {},
    active_game_date: selectedGameDate ?? null,
    historical_odds: {},
    intraday_movements: [],
    detail_loaded: false,
    play_type_analysis: player.play_type_analysis ?? [],
    shot_type_analysis: player.shot_type_analysis ?? null,
  }));
}

async function fetchAllPlayerPropsForDates(
  gameDates: string[],
  selectClause = PLAYER_PROP_SELECT,
  sportsbook?: SportsbookId | null,
) {
  const normalizedDates = Array.from(new Set((gameDates ?? []).filter(Boolean))).sort();
  if (!normalizedDates.length) {
    return [];
  }

  return readCached(
    buildCacheKey(['player_props', selectClause, sportsbook ?? 'all', normalizedDates.join(',')]),
    PROPS_CACHE_MS,
    async () => {
      const supabase = getSupabaseAdmin();
      const allRows: any[] = [];

      for (let start = 0; ; start += PAGE_SIZE) {
        let query = supabase
          .from('player_props')
          .select(selectClause)
          .in('game_date', normalizedDates)
          .order('game_date', { ascending: true })
          .order('player_id', { ascending: true })
          .order('stat_type', { ascending: true })
          .order('sportsbook', { ascending: true });

        if (sportsbook) {
          query = query.eq('sportsbook', sportsbook);
        }

        const { data, error } = await query.range(start, start + PAGE_SIZE - 1);

        assertNoError(error, 'player_props');

        if (!data?.length) {
          return allRows;
        }

        allRows.push(...data);

        if (data.length < PAGE_SIZE) {
          return allRows;
        }
      }
    },
  );
}

function chooseFallbackSportsbook(
  availabilityRows: any[] = [],
  requestedSportsbook?: SportsbookId | null,
): SportsbookId | null {
  const rowCounts = new Map<SportsbookId, number>();

  for (const row of availabilityRows ?? []) {
    const sportsbook = row?.sportsbook;
    if (!isSportsbookId(sportsbook)) {
      continue;
    }
    rowCounts.set(sportsbook, (rowCounts.get(sportsbook) ?? 0) + 1);
  }

  if (!rowCounts.size) {
    return requestedSportsbook ?? null;
  }

  if (requestedSportsbook && (rowCounts.get(requestedSportsbook) ?? 0) > 0) {
    return requestedSportsbook;
  }

  const priorityIndex = (sportsbook: SportsbookId) => {
    const index = FALLBACK_SPORTSBOOK_PRIORITY.indexOf(sportsbook);
    return index >= 0 ? index : FALLBACK_SPORTSBOOK_PRIORITY.length;
  };

  return Array.from(rowCounts.entries())
    .sort(([leftBook, leftCount], [rightBook, rightCount]) => {
      if (rightCount !== leftCount) {
        return rightCount - leftCount;
      }
      return priorityIndex(leftBook) - priorityIndex(rightBook);
    })[0]?.[0] ?? requestedSportsbook ?? null;
}

/** One line slot: a book either has this player/stat/date priced or it doesn't. */
function propCoverageKey(row: any) {
  return `${row?.player_id}|${row?.stat_type}|${row?.game_date ?? ''}`;
}

/** Drop the priced columns; the client only needs to know the line exists. */
function toAvailabilityRows(propRows: any[] = []) {
  return propRows.map((row) => ({
    player_id: row?.player_id,
    stat_type: row?.stat_type,
    sportsbook: row?.sportsbook,
    game_date: row?.game_date,
  }));
}

/**
 * The active book's lines, plus other books' lines for the slots it hasn't
 * priced yet.
 *
 * Shipping the active book alone meant the sidebar could not show a game no book
 * but FanDuel had posted: early in a slate only one book has the later games up,
 * and those rows arrived with availability but no body, so they rendered as
 * permanently "updating". The client picks a book per game off these rows, and
 * the active book still wins every slot it has priced.
 */
function resolvePropsRowsForSportsbook(
  requestedSportsbook: SportsbookId,
  allBookRows: any[] = [],
) {
  const effectiveSportsbook = chooseFallbackSportsbook(allBookRows, requestedSportsbook)
    ?? requestedSportsbook;

  const effectiveRows: any[] = [];
  const otherBookRows: any[] = [];
  const pricedByEffectiveBook = new Set<string>();

  for (const row of allBookRows) {
    if (row?.sportsbook === effectiveSportsbook) {
      effectiveRows.push(row);
      pricedByEffectiveBook.add(propCoverageKey(row));
    } else {
      otherBookRows.push(row);
    }
  }

  const gapFillRows = otherBookRows.filter((row) => !pricedByEffectiveBook.has(propCoverageKey(row)));

  return {
    effectiveSportsbook,
    propsRows: [...effectiveRows, ...gapFillRows],
    requestedSportsbook,
  };
}

/** Returns null when `rosterSeason` is requested but the column does not exist yet. */
async function fetchPlayerRows(selectClause: string, rosterSeason: string | null) {
  const supabase = getSupabaseAdmin();
  const allRows: any[] = [];

  // PostgREST caps rows per response, so an unpaginated select truncates
  // silently once the table outgrows the ceiling -- and nothing prunes
  // `players`, so it only grows. Page it like every other bulk read here,
  // ordered by id so pages neither overlap nor skip.
  for (let start = 0; ; start += PAGE_SIZE) {
    let query = supabase
      .from('players')
      .select(selectClause)
      .order('id', { ascending: true });

    if (rosterSeason) {
      query = query.eq('roster_season', rosterSeason);
    }

    const { data, error } = await query.range(start, start + PAGE_SIZE - 1);

    if (rosterSeason && isMissingColumnError(error, 'roster_season')) {
      // The migration has not been applied yet. Signal the caller to retry
      // unfiltered rather than 500 the dashboard: a filter on a column that
      // does not exist is an error, not an empty result, so the zero-row
      // fail-open below would never be reached.
      return null;
    }

    const absentColumn = missingOptionalColumn(error);
    if (absentColumn) {
      // A selected column the table does not have yet. Distinct sentinel from
      // the roster_season one above, because the retry is different: drop the
      // column from the projection rather than drop the filter.
      return MISSING_OPTIONAL_COLUMN;
    }

    assertNoError(error, 'players');

    if (!data?.length) {
      return allRows;
    }

    allRows.push(...data);

    if (data.length < PAGE_SIZE) {
      return allRows;
    }
  }
}

/**
 * Columns added after the table shipped. A `select` naming a column Postgres
 * does not have is a hard 400 from PostgREST -- not a null -- so listing these
 * unconditionally would take DB mode down between deploying this code and
 * running supabase/migrations/20261124_player_measurements.sql by hand.
 *
 * Same contract the rest of this file already uses for `roster_season`: try the
 * richer read, detect the missing-column error, retry without it. Size then
 * simply goes missing from the similarity ranking, which it already tolerates.
 */
const MISSING_OPTIONAL_COLUMN = Symbol('missing-optional-column');

const OPTIONAL_PLAYER_COLUMNS = ['height_inches', 'weight_lbs', 'opponents_played'];

function withoutOptionalColumns(selectClause: string) {
  const dropped = new Set(OPTIONAL_PLAYER_COLUMNS);
  return selectClause
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part && !dropped.has(part))
    .join(', ');
}

function missingOptionalColumn(error: { message?: string } | null) {
  return OPTIONAL_PLAYER_COLUMNS.find((column) => isMissingColumnError(error, column)) ?? null;
}

async function fetchPlayers(selectClause: string, options: { currentRosterOnly?: boolean } = {}) {
  // Retirees are never deleted from `players` (archive seasons still read their
  // identity from it), so the live reads filter to players the backend has
  // stamped as being on a current NBA roster — see backend/utils/roster_sync.py.
  const rosterSeason = options.currentRosterOnly ? liveSeasonKey() : null;

  return readCached(
    buildCacheKey(['players', selectClause, rosterSeason ?? 'all']),
    PLAYERS_CACHE_MS,
    async () => {
      let rows = await fetchPlayerRows(selectClause, rosterSeason);

      if (rows === MISSING_OPTIONAL_COLUMN) {
        const leanClause = withoutOptionalColumns(selectClause);
        console.warn(
          '[api/players] player measurement columns missing; retrying without them. '
          + 'Apply supabase/migrations/20261124_player_measurements.sql to restore '
          + 'size-aware comparable players.',
        );
        rows = await fetchPlayerRows(leanClause, rosterSeason);
      }

      if (rows === MISSING_OPTIONAL_COLUMN) {
        return [];
      }

      if (rosterSeason && (rows === null || !rows.length)) {
        // Fail open. roster_season is stamped from the backend's
        // resolve_season(), which rolls over in September, while LIVE_SEASON is
        // updated by hand; a migration that has not run yet leaves the column
        // NULL for everyone. Any of those desyncs should cost a larger payload,
        // never an empty dashboard.
        console.warn(
          `[api/players] ${rows === null ? 'roster_season column missing' : `no rows for roster_season=${rosterSeason}`}; falling back to the unfiltered read`,
        );
        const unfiltered = await fetchPlayerRows(withoutOptionalColumns(selectClause), null);
        return unfiltered === MISSING_OPTIONAL_COLUMN ? [] : (unfiltered ?? []);
      }

      return rows ?? [];
    },
  );
}

async function fetchGamesForDates(dates: string[], selectClause = '*') {
  const normalizedDates = Array.from(new Set((dates ?? []).filter(Boolean))).sort();
  if (!normalizedDates.length) {
    return [];
  }

  return readCached(
    buildCacheKey(['games', selectClause, normalizedDates.join(',')]),
    GAMES_CACHE_MS,
    async () => {
      const supabase = getSupabaseAdmin();
      const { data, error } = await supabase
        .from('games')
        .select(selectClause)
        .in('game_date', normalizedDates);

      assertNoError(error, 'games');
      return data ?? [];
    },
  );
}

async function fetchGameMarketsForDates(dates: string[]) {
  const normalizedDates = Array.from(new Set((dates ?? []).filter(Boolean))).sort();
  if (!normalizedDates.length) {
    return [];
  }

  return readCached(
    buildCacheKey(['game_markets_current', GAME_MARKETS_SELECT, normalizedDates.join(',')]),
    GAMES_CACHE_MS,
    async () => {
      const supabase = getSupabaseAdmin();
      const { data, error } = await supabase
        .from('game_markets_current')
        .select(GAME_MARKETS_SELECT)
        .in('game_date', normalizedDates);

      if (error && isMissingRelationError(error, 'game_markets_current')) {
        return [];
      }

      assertNoError(error, 'game_markets_current');
      return data ?? [];
    },
  );
}

async function fetchGameInjuryReportsForDates(dates: string[]) {
  const normalizedDates = Array.from(new Set((dates ?? []).filter(Boolean))).sort();
  if (!normalizedDates.length) {
    return [];
  }

  return readCached(
    buildCacheKey(['nba_injury_reports_current', NBA_INJURY_REPORT_SELECT, normalizedDates.join(',')]),
    GAMES_CACHE_MS,
    async () => {
      const localFallbackRows = readLocalNbaInjuryReportRowsFallback(normalizedDates);

      try {
        const supabase = getSupabaseAdmin();
        const { data, error } = await supabase
          .from('nba_injury_reports_current')
          .select(NBA_INJURY_REPORT_SELECT)
          .in('game_date', normalizedDates);

        if (error && isMissingRelationError(error, 'nba_injury_reports_current')) {
          return localFallbackRows;
        }

        assertNoError(error, 'nba_injury_reports_current');

        if (data?.length) {
          return data;
        }

        return localFallbackRows;
      } catch (error) {
        if (localFallbackRows.length) {
          return localFallbackRows;
        }
        throw error;
      }
    },
  );
}

function mergeGamesWithMarkets(gamesRows: any[], marketRows: any[]) {
  if (!Array.isArray(gamesRows) || !gamesRows.length) {
    return gamesRows ?? [];
  }

  const marketsByGameId = new Map(
    (marketRows ?? [])
      .filter((row: any) => row?.game_id)
      .map((row: any) => [String(row.game_id), row]),
  );

  return gamesRows.map((game: any) => {
    const marketRow = marketsByGameId.get(String(game?.game_id ?? ''));
    if (!marketRow) {
      return game;
    }

    return {
      ...game,
      has_action_network_markets: marketRow.has_action_network_markets ?? Boolean(marketRow.markets),
      markets: marketRow.markets ?? {},
      market_source: marketRow.source ?? null,
      market_source_generated_at: marketRow.source_generated_at ?? null,
      market_source_query_date: marketRow.source_query_date ?? null,
      market_updated_at: marketRow.updated_at ?? null,
    };
  });
}

function mergeGamesWithInjuries(gamesRows: any[], injuryRows: any[]) {
  if (!Array.isArray(gamesRows) || !gamesRows.length) {
    return gamesRows ?? [];
  }

  const injuriesByGameId = new Map(
    (injuryRows ?? [])
      .filter((row: any) => row?.game_id)
      .map((row: any) => [String(row.game_id), row]),
  );

  return gamesRows.map((game: any) => {
    const injuryRow = injuriesByGameId.get(String(game?.game_id ?? ''));
    if (!injuryRow) {
      return game;
    }

    return {
      ...game,
      has_injury_report: injuryRow.has_injury_report ?? Boolean(injuryRow.teams),
      injury_teams: injuryRow.teams ?? {},
      injury_source: injuryRow.source ?? null,
      injury_source_query_date: injuryRow.source_query_date ?? null,
      injury_report_timestamp_et: injuryRow.report_timestamp_et ?? null,
      injury_source_generated_at: injuryRow.source_generated_at ?? null,
      injury_updated_at: injuryRow.updated_at ?? null,
    };
  });
}

async function fetchAllHistoricalPlayerPropsForPlayer(playerId: number) {
  return readCached(
    buildCacheKey(['historical_player_props', playerId]),
    ARCHIVE_CACHE_MS,
    async () => {
      const supabase = getSupabaseAdmin();
      const allRows: any[] = [];

      for (let start = 0; ; start += PAGE_SIZE) {
        const { data, error } = await supabase
          .from('historical_player_props')
          .select(HISTORICAL_PLAYER_PROP_SELECT)
          .eq('player_id', playerId)
          .order('game_date', { ascending: true })
          .order('stat_type', { ascending: true })
          .order('sportsbook', { ascending: true })
          .range(start, start + PAGE_SIZE - 1);

        assertNoError(error, 'historical_player_props');

        if (!data?.length) {
          return allRows;
        }

        allRows.push(...data);

        if (data.length < PAGE_SIZE) {
          return allRows;
        }
      }
    },
  );
}

async function fetchLineMovementsForDates(
  dates: string[],
  selectClause: string,
  ttlMs: number,
  context: string,
) {
  const normalizedDates = Array.from(new Set((dates ?? []).filter(Boolean))).sort();
  if (!normalizedDates.length) {
    return [];
  }

  return readCached(
    buildCacheKey(['line_movements', selectClause, normalizedDates.join(',')]),
    ttlMs,
    async () => {
      const supabase = getSupabaseAdmin();
      const { data, error } = await supabase
        .from('line_movements')
        .select(selectClause)
        .in('game_date', normalizedDates);

      assertNoError(error, context);
      return data ?? [];
    },
  );
}

export async function fetchBootstrapPayload(activeSportsbook: SportsbookId = 'dk') {
  const today = getDashboardDate();
  const futureDates = buildFutureDates(today, BOOTSTRAP_PROP_DAYS);
  const fastRefreshDates = getFastRefreshDates(null);
  const includeLineMovements = activeSportsbook !== 'pp';

  const [playersRows, allBookPropRows, lineRows, gamesRows, gameMarketsRows, gameInjuryRows] = await Promise.all([
    fetchPlayers(PLAYER_BASE_SELECT, { currentRosterOnly: true }),
    fetchAllPlayerPropsForDates(futureDates, PLAYER_PROP_SELECT),
    includeLineMovements
      ? fetchLineMovementsForDates(fastRefreshDates, INITIAL_LINE_SELECT, LINE_ROWS_CACHE_MS, 'line_movements')
      : Promise.resolve([]),
    fetchGamesForDates(futureDates, SLATE_SELECT),
    fetchGameMarketsForDates(futureDates),
    fetchGameInjuryReportsForDates(futureDates),
  ]);
  const availabilityRows = toAvailabilityRows(allBookPropRows);
  const resolvedProps = resolvePropsRowsForSportsbook(activeSportsbook, allBookPropRows);

  return {
    requestedSportsbook: activeSportsbook,
    effectiveSportsbook: resolvedProps.effectiveSportsbook,
    playersRows: (playersRows ?? []).map((row: any) => ({
      ...row,
      play_type_analysis: undefined,
    })),
    propsRows: resolvedProps.propsRows,
    availabilityRows,
    gamesRows: mergeGamesWithInjuries(
      mergeGamesWithMarkets(gamesRows ?? [], gameMarketsRows ?? []),
      gameInjuryRows ?? [],
    ),
    lineRows: lineRows ?? [],
    lineVersion: serializeLineMovementVersion(lineRows ?? []),
  };
}

export async function fetchHotPayload(
  selectedDate: string | null,
  currentLineVersion: string,
  activeSportsbook: SportsbookId = 'dk',
) {
  const activeDates = getFastRefreshDates(selectedDate);
  const includeLineMovements = activeSportsbook !== 'pp';

  const [allBookPropRows, lineMetaRows, gamesRows, gameMarketsRows, gameInjuryRows] = await Promise.all([
    fetchAllPlayerPropsForDates(activeDates, PLAYER_PROP_SELECT),
    includeLineMovements
      ? fetchLineMovementsForDates(
        activeDates,
        LINE_META_SELECT,
        LINE_META_CACHE_MS,
        'line_movement metadata',
      )
      : Promise.resolve([]),
    fetchGamesForDates(activeDates, SLATE_SELECT),
    fetchGameMarketsForDates(activeDates),
    fetchGameInjuryReportsForDates(activeDates),
  ]);
  const availabilityRows = toAvailabilityRows(allBookPropRows);
  const resolvedProps = resolvePropsRowsForSportsbook(activeSportsbook, allBookPropRows);

  const mergedGamesRows = mergeGamesWithInjuries(
    mergeGamesWithMarkets(gamesRows ?? [], gameMarketsRows ?? []),
    gameInjuryRows ?? [],
  );

  const nextVersion = serializeLineMovementVersion(lineMetaRows ?? []);

  if (!includeLineMovements) {
    return {
      requestedSportsbook: activeSportsbook,
      effectiveSportsbook: resolvedProps.effectiveSportsbook,
      propsRows: resolvedProps.propsRows,
      availabilityRows,
      gamesRows: mergedGamesRows,
      lineVersion: currentLineVersion,
    };
  }

  if (nextVersion === currentLineVersion) {
    return {
      requestedSportsbook: activeSportsbook,
      effectiveSportsbook: resolvedProps.effectiveSportsbook,
      propsRows: resolvedProps.propsRows,
      availabilityRows,
      gamesRows: mergedGamesRows,
      lineVersion: nextVersion,
    };
  }

  const lineRows = await fetchLineMovementsForDates(
    activeDates,
    INITIAL_LINE_SELECT,
    LINE_ROWS_CACHE_MS,
    'line_movements',
  );

  return {
    requestedSportsbook: activeSportsbook,
    effectiveSportsbook: resolvedProps.effectiveSportsbook,
    propsRows: resolvedProps.propsRows,
    availabilityRows,
    gamesRows: mergedGamesRows,
    lineVersion: nextVersion,
    lineRows: lineRows ?? [],
  };
}

export async function fetchGamesPayload(dates: string[]) {
  const [gamesRows, gameMarketsRows, gameInjuryRows] = await Promise.all([
    fetchGamesForDates(dates),
    fetchGameMarketsForDates(dates),
    fetchGameInjuryReportsForDates(dates),
  ]);

  return {
    games: mergeGamesWithInjuries(
      mergeGamesWithMarkets(gamesRows ?? [], gameMarketsRows ?? []),
      gameInjuryRows ?? [],
    ),
  };
}

export async function fetchPlayerPayload(playerId: number) {
  return readCached(
    buildCacheKey([
      'player_detail',
      playerId,
      HISTORICAL_ODDS_LEGACY_FALLBACK ? 'legacy-fallback' : 'normalized-only',
    ]),
    PLAYER_DETAIL_CACHE_MS,
    async () => {
      const supabase = getSupabaseAdmin();
      const detailPromise = supabase.from('players').select(PLAYER_DETAIL_SELECT).eq('id', playerId).maybeSingle();
      const normalizedHistoricalPromise = fetchAllHistoricalPlayerPropsForPlayer(playerId);
      // Bundled rather than fetched on its own: early in a season EVERY player
      // view needs this, and a second round trip would both stage the chart in
      // two paints and spend the /api/archive rate limit on ordinary browsing.
      // Fails open -- a player with no archived history just gets no overlay.
      const priorSeasonPromise = fetchPriorSeasonPayload(playerId, liveSeasonKey())
        .catch((error) => {
          console.error('[api/player] prior season unavailable:', error);
          return null;
        });
      const legacyFallbackPromise = HISTORICAL_ODDS_LEGACY_FALLBACK
        ? supabase.from('historical_odds').select(HISTORICAL_ODDS_SELECT).eq('player_id', playerId)
        : Promise.resolve({ data: [], error: null });

      const [
        { data: detail, error: detailError },
        normalizedHistoricalRows,
        { data: fallbackHistoricalOddsRows, error: fallbackHistoricalOddsError },
        priorSeason,
      ] = await Promise.all([
        detailPromise,
        normalizedHistoricalPromise,
        legacyFallbackPromise,
        priorSeasonPromise,
      ]);

      assertNoError(detailError, 'player detail');
      if (HISTORICAL_ODDS_LEGACY_FALLBACK) {
        assertNoError(fallbackHistoricalOddsError, 'historical_odds');
      }

      if (!detail) {
        throw new Error('[supabase] player detail: Player not found.');
      }

      const normalizedHistoricalOddsRows = reshapeHistoricalOddsRows(normalizedHistoricalRows ?? []);

      return {
        detail,
        priorSeason,
        historicalOddsRows: HISTORICAL_ODDS_LEGACY_FALLBACK
          ? mergeHistoricalOddsRows(
            normalizedHistoricalOddsRows,
            fallbackHistoricalOddsRows ?? [],
          )
          : normalizedHistoricalOddsRows,
      };
    },
  );
}

export async function fetchSimilarCandidatesPayload({
  activeSportsbook,
  activeTab,
  playerId,
  selectedGameDate,
  targetOpponent,
  candidateLimit,
}: {
  activeSportsbook: SportsbookId;
  activeTab: string;
  playerId: number;
  selectedGameDate?: string | null;
  targetOpponent?: string | null;
  candidateLimit?: number;
}) {
  // Mirrors the client default so a request without the parameter behaves as
  // before rather than silently ranking a different number of comps.
  const propLimit = Math.max(12, Math.min(32, candidateLimit ?? 12));
  return readCached(
    buildCacheKey([
      'similar',
      playerId,
      activeTab,
      activeSportsbook,
      selectedGameDate ?? '',
      // Part of the cache key: ranking prefers comps who have faced this
      // opponent, so two opponents are two different answers.
      targetOpponent ?? '',
      propLimit,
    ]),
    SIMILAR_CACHE_MS,
    async () => {
      const today = getDashboardDate();
      // Always fetch the broad window, and union the target's own date into it
      // rather than collapsing to it. `propDates` builds BOTH the per-player
      // price lookups below AND, through `playerHasAnyProp`, the entire
      // candidate pool every mode ranks from -- collapsing it to a single
      // date silently restricts "similar players" to "players who happen to
      // play that same night", which has nothing to do with being a good
      // comp. Measured: for Paul George (BOS, plays DET on a Saturday), this
      // left exactly 4 total candidates -- every Memphis player, because
      // Memphis also had a game that Saturday -- regardless of mode, since
      // neither mode's scoring ever got a wider pool to choose from.
      const windowDates = buildFutureDates(today, SIMILAR_PROP_DAYS);
      const propDates = selectedGameDate && !windowDates.includes(selectedGameDate)
        ? [...windowDates, selectedGameDate]
        : windowDates;

      const [playersRows, propsRows] = await Promise.all([
        fetchPlayers(PLAYER_SIMILAR_SELECT, { currentRosterOnly: true }),
        fetchAllPlayerPropsForDates(propDates, PLAYER_PROP_SELECT, activeSportsbook),
      ]);

      const players = buildSimilarityPlayers(playersRows ?? [], propsRows ?? [], selectedGameDate ?? null)
        .filter(playerHasAnyProp);
      const player = players.find((entry) => entry.id === playerId);

      if (!player) {
        throw new Error('[supabase] similar players: Player not found in active prop pool.');
      }

      return rankSimilarPlayersBothModes({
        player,
        players,
        activeTab,
        activeSportsbook,
        selectedGameDate: selectedGameDate ?? null,
        targetOpponent: targetOpponent ?? null,
        limit: propLimit,
      });
    },
  );
}

export async function fetchPlayerSportsbookPreviewPayload({
  playerId,
  statType,
  gameDate,
}: {
  playerId: number;
  statType: string;
  gameDate?: string | null;
}) {
  const normalizedDates = gameDate ? [gameDate] : getFastRefreshDates(null);

  return readCached(
    buildCacheKey(['player_props_preview', playerId, statType, normalizedDates.join(',')]),
    PROPS_CACHE_MS,
    async () => {
      const supabase = getSupabaseAdmin();
      let query = supabase
        .from('player_props')
        .select(PLAYER_PROP_SELECT)
        .eq('player_id', playerId)
        .eq('stat_type', statType)
        .in('game_date', normalizedDates)
        .order('game_date', { ascending: true })
        .order('sportsbook', { ascending: true });

      const { data, error } = await query;
      assertNoError(error, 'player_props preview');

      return {
        propsRows: data ?? [],
      };
    },
  );
}

/**
 * Calendar window for an NBA season label like '2025-26'.
 *
 * Injury rows are keyed by game_date, not by season, so an archive season has to
 * be expressed as a date range. September-to-August is deliberately wide: it
 * covers preseason through the Finals without ever overlapping the next season.
 */
function seasonDateWindow(season: string): { start: string; end: string } | null {
  const match = /^(\d{4})-(\d{2})$/.exec(String(season ?? '').trim());
  if (!match) {
    return null;
  }
  const startYear = Number(match[1]);
  if (!Number.isFinite(startYear)) {
    return null;
  }
  return { start: `${startYear}-09-01`, end: `${startYear + 1}-08-31` };
}

/**
 * The player's official injury reports for one archive season, keyed by game date.
 *
 * Keyed off TEAM_ABBREVIATION in the archive game log rather than players.team,
 * because players.team is the CURRENT roster: using it would pull the wrong
 * franchise's report for anyone who has since been traded, and silently so.
 * Reading the team per game date also keeps a mid-season trade correct on both
 * sides of the move.
 *
 * Capture only began 2026-04-03, so most of 2025-26 has no report at all. The
 * caller has to tell "no report for this game" apart from "we were not recording
 * yet", so coverage bounds come back alongside the reports and the UI can say
 * which case it is instead of rendering a bare empty panel.
 */
async function fetchArchiveInjuryReports(gameLog: any[], season: string) {
  const empty = { reportsByDate: {} as Record<string, any>, coverage: null };
  const window = seasonDateWindow(season);
  if (!window || !Array.isArray(gameLog) || !gameLog.length) {
    return empty;
  }

  const teamByDate = new Map<string, string>();
  for (const game of gameLog) {
    const gameDate = String(game?.GAME_DATE ?? '').slice(0, 10);
    const team = String(game?.TEAM_ABBREVIATION ?? '').trim().toUpperCase();
    if (gameDate && team) {
      teamByDate.set(gameDate, team);
    }
  }

  const teams = Array.from(new Set(teamByDate.values()));
  if (!teams.length) {
    return empty;
  }

  const teamList = teams.join(',');
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from('nba_injury_reports_current')
    .select(NBA_INJURY_REPORT_SELECT)
    .gte('game_date', window.start)
    .lte('game_date', window.end)
    .or(`home_team_tricode.in.(${teamList}),away_team_tricode.in.(${teamList})`)
    .order('game_date', { ascending: true });

  // A missing table is not an error here -- it just means no archive injuries.
  if (error && isMissingRelationError(error, 'nba_injury_reports_current')) {
    return empty;
  }
  assertNoError(error, 'nba_injury_reports_current (archive)');

  const reportsByDate: Record<string, any> = {};
  const dates: string[] = [];

  for (const row of data ?? []) {
    const gameDate = String((row as any)?.game_date ?? '').slice(0, 10);
    if (!gameDate) {
      continue;
    }

    // The team the player was actually on that night.
    const teamTricode = teamByDate.get(gameDate);
    if (!teamTricode) {
      continue;
    }

    dates.push(gameDate);

    const rawTeams = (row as any)?.teams;
    const teamPayload = rawTeams && typeof rawTeams === 'object'
      ? Object.values(rawTeams as Record<string, any>).find((entry: any) => (
        String(entry?.team_tricode ?? '').trim().toUpperCase() === teamTricode
      ))
      : null;

    if (!teamPayload) {
      continue;
    }

    reportsByDate[gameDate] = {
      team_tricode: teamTricode,
      team_name: (teamPayload as any)?.team_name ?? null,
      report_status: (teamPayload as any)?.report_status ?? null,
      report_timestamp_et: (row as any)?.report_timestamp_et ?? null,
      source_generated_at: (row as any)?.source_generated_at ?? null,
      updated_at: (row as any)?.updated_at ?? null,
      players: Array.isArray((teamPayload as any)?.players) ? (teamPayload as any).players : [],
    };
  }

  const sortedDates = dates.sort();
  const coverage = sortedDates.length
    ? {
      earliest: sortedDates[0],
      latest: sortedDates[sortedDates.length - 1],
      dates: sortedDates,
    }
    : null;

  return { reportsByDate, coverage };
}

/** Games the chart can draw behind the divider. One more than the widest window
 *  (29 historical bars), so there is always at least one game left over to prove
 *  the overlay reached back far enough rather than simply running dry. */
const PRIOR_SEASON_TAIL_GAMES = 30;

/** Keys that are identifiers, not measurements; averaging them is meaningless. */
const PRIOR_SEASON_NON_NUMERIC_KEYS = new Set([
  'GAME_ID',
  'PLAYER_ID',
  'SEASON_ID',
  'TEAM_ID',
]);

type PriorSeasonTotals = Record<string, { sum: number; count: number }>;

export interface PriorSeasonPayload {
  seasonKey: string;
  /** Newest-first, full row shape, so the chart and its overlays read them
   *  exactly as they read live games. */
  games: any[];
  /** Per-stat sums for every game OLDER than `games` -- the rest of that season
   *  plus any earlier season we hold.
   *
   *  The chart's +/- compares the visible window against everything older than
   *  it, and that boundary slides: with 1 live game the window reaches 28 games
   *  into last season, with 20 it reaches 9. Shipping the whole history so the
   *  client could average it would mean ~100KB per player on every click, so the
   *  far side travels as sums instead. Combined with the unused part of `games`,
   *  the client still reconstructs the exact mean for any boundary. */
  olderTotals: PriorSeasonTotals;
  /** Total games found across every season considered, for coverage checks. */
  totalGames: number;
}

function accumulateTotals(totals: PriorSeasonTotals, games: any[]) {
  for (const game of games) {
    for (const [key, raw] of Object.entries(game ?? {})) {
      if (PRIOR_SEASON_NON_NUMERIC_KEYS.has(key)) continue;
      const value = Number(raw);
      if (raw === null || raw === undefined || raw === '' || !Number.isFinite(value)) continue;
      const bucket = totals[key] ?? (totals[key] = { sum: 0, count: 0 });
      bucket.sum += value;
      bucket.count += 1;
    }
  }
}

/**
 * Whether a game log row is a regular-season game.
 *
 * Mirrors `season_type_from_game_id` in backend/scrapers/season_type.py: an
 * NBA GAME_ID is "00" + one season-type digit + a 2-digit season + a 5-digit
 * sequence, where 2 is the regular season. The id has to be zero-padded back
 * to ten characters first, because these values have been round-tripped
 * through CSV as integers and arrive both as "0022400455" and "22400001".
 *
 * An unreadable id is KEPT, matching `prior_season._regular_season_only` --
 * dropping a player's history over a missing field is worse than including a
 * game that might be postseason.
 *
 * This exists because the backend began excluding the postseason from the
 * prior-season blend and this path reads `archive_gamelogs` raw. Since the
 * tail below takes the most RECENT games, and playoff games are the most
 * recent of a season, the chart's baseline was drawn from up to 36% playoff
 * basketball while the Signal Score's prior profile for the same player on the
 * same page excluded it.
 */
function isRegularSeasonGame(game: any): boolean {
  const raw = game?.GAME_ID;
  if (raw === null || raw === undefined) return true;
  const clean = String(raw).trim();
  if (!clean || !/^\d+$/.test(clean) || clean.length > 10) return true;
  return clean.padStart(10, '0')[2] === '2';
}

/**
 * The most recent season this player actually played, for the chart's overlay.
 *
 * Mirrors backend/utils/prior_season.py: walk back at most PRIOR_SEASON_DEPTH
 * seasons and take the first with at least PRIOR_SEASON_MIN_GAMES. A player with
 * 3 games last year is better served by the year before than by anchoring a whole
 * chart on 3 games -- and the Signal Score already makes that same call, so
 * making it differently here would have the two disagree about the same player.
 */
export async function fetchPriorSeasonPayload(
  playerId: number,
  currentSeasonKey: string | null,
): Promise<PriorSeasonPayload | null> {
  const seasonKeys = priorSeasonKeys(currentSeasonKey);
  if (!seasonKeys.length) {
    return null;
  }

  return readCached(
    buildCacheKey(['prior_season', playerId, seasonKeys.join(',')]),
    ARCHIVE_CACHE_MS,
    async () => {
      const supabase = getSupabaseAdmin();
      const { data, error } = await supabase
        .from('archive_gamelogs')
        .select('season, game_log')
        .eq('player_id', playerId)
        .in('season', seasonKeys);

      assertNoError(error, 'archive_gamelogs prior season');

      const bySeason = new Map<string, any[]>();
      for (const row of (data ?? []) as Array<{ season?: string; game_log?: unknown }>) {
        if (!row?.season) continue;
        const games = Array.isArray(row.game_log) ? row.game_log as any[] : [];
        bySeason.set(row.season, games.filter(isRegularSeasonGame));
      }

      // seasonKeys is already newest-first, so the first qualifying season
      // wins. The min-games check runs on the FILTERED list, so a season a
      // player only reached the bar in by playing playoff games does not
      // become the anchor.
      const anchorKey = seasonKeys.find(
        (key) => (bySeason.get(key)?.length ?? 0) >= PRIOR_SEASON_MIN_GAMES,
      );
      if (!anchorKey) {
        return null;
      }

      const sortDesc = (games: any[]) => [...games].sort(
        (a, b) => String(b?.GAME_DATE ?? '').localeCompare(String(a?.GAME_DATE ?? '')),
      );

      const anchorGames = sortDesc(bySeason.get(anchorKey) ?? []);
      const tail = anchorGames.slice(0, PRIOR_SEASON_TAIL_GAMES);

      // Deliberately the anchor season alone, not every season on file.
      //
      // The +/- answers "against his level before this stretch", and a level is
      // only meaningful for one season at a time: folding 2024-25 in behind
      // 2025-26 moved SGA's points baseline from 31.8 to 32.2 and blended two
      // different players' worth of form into one number. Seasons older than
      // the anchor are still counted in `totalGames` for coverage, but they do
      // not move the comparison.
      const olderTotals: PriorSeasonTotals = {};
      accumulateTotals(olderTotals, anchorGames.slice(PRIOR_SEASON_TAIL_GAMES));

      let totalGames = anchorGames.length;
      for (const key of seasonKeys) {
        if (key >= anchorKey) continue;
        totalGames += (bySeason.get(key) ?? []).length;
      }

      return {
        seasonKey: anchorKey,
        games: tail,
        olderTotals,
        totalGames,
      };
    },
  );
}

export async function fetchArchivePayload(playerId: number, season: string) {
  return readCached(
    buildCacheKey(['archive', playerId, season]),
    ARCHIVE_CACHE_MS,
    async () => {
      const supabase = getSupabaseAdmin();
      const { data, error } = await supabase
        .from('archive_gamelogs')
        .select('game_log')
        .eq('player_id', playerId)
        .eq('season', season)
        .maybeSingle();

      assertNoError(error, 'archive_gamelogs');
      const archiveRow = (data ?? null) as { game_log?: unknown } | null;
      const gameLog = Array.isArray(archiveRow?.game_log) ? archiveRow!.game_log as any[] : [];

      const { reportsByDate, coverage } = await fetchArchiveInjuryReports(gameLog, season);

      return {
        gameLog,
        injuryReportsByDate: reportsByDate,
        injuryCoverage: coverage,
      };
    },
  );
}

export async function fetchEdgePayload(): Promise<EdgeScorePayload> {
  return readCached(
    buildCacheKey(['edge_scores_current', 'current']),
    EDGE_CACHE_MS,
    async () => {
      const localFallback = readLocalEdgePayloadFallback();

      try {
        const supabase = getSupabaseAdmin();
        const { data, error } = await supabase
          .from('edge_scores_current')
          .select('generated_at, refresh_label, game_dates, summary, top_recommendations, notification')
          .eq('ranking_key', 'current')
          .maybeSingle();

        if (error) {
          // Any read error, not just a missing relation. A timeout or an
          // unreachable database is exactly when a usable older payload beats a
          // 500, and the caller cannot tell the difference anyway. Only throw when
          // there is genuinely nothing to serve.
          if (localFallback) {
            return localFallback;
          }
          assertNoError(error, 'edge_scores_current');
        }

        if (!data && localFallback) {
          return localFallback;
        }

        const row = (data ?? {}) as {
          generated_at?: string | null;
          refresh_label?: string | null;
          game_dates?: unknown;
          summary?: unknown;
          top_recommendations?: unknown;
          notification?: unknown;
        };

        const remotePayload = {
          generated_at: String(row.generated_at ?? ''),
          refresh_label: String(row.refresh_label ?? 'unknown'),
          game_dates: Array.isArray(row.game_dates) ? row.game_dates : [],
          summary: row.summary && typeof row.summary === 'object' ? row.summary as Record<string, any> : {},
          recommendations: Array.isArray(row.top_recommendations) ? row.top_recommendations : [],
          notification: row.notification && typeof row.notification === 'object' ? row.notification as Record<string, any> : {},
        } satisfies EdgeScorePayload;

        if (shouldPreferLocalEdgePayload(localFallback, remotePayload)) {
          return localFallback;
        }

        return remotePayload;
      } catch (error) {
        if (localFallback) {
          return localFallback;
        }
        throw error;
      }
    },
  );
}

// ---------------------------------------------------------------------------
// Season splits: the four panels that are season aggregates rather than game logs
// ---------------------------------------------------------------------------

const PLAYER_SEASON_SPLIT_SELECT =
  'player_id, season, player_name, team, position, stats, shooting_zones, assist_zones, shot_type_points, play_type_points';
const TEAM_SEASON_DEFENSE_SELECT =
  'team, season, team_name, opp_def_zones, opp_assist_zones, shot_type_ranks, play_type_ranks';

/** Collapse a listed position to the G/F/C bucket the defensive splits are cut by. */
function simplePosition(position?: string | null) {
  const text = String(position ?? '').toUpperCase();
  if (text.includes('G')) {
    return 'G';
  }
  if (text.includes('C')) {
    return 'C';
  }
  if (text.includes('F')) {
    return 'F';
  }
  return 'G';
}

/**
 * ALL first, the player's own position as the fallback.
 *
 * This is the order utils/aggregator.py uses for the live season, and the two
 * have to agree: a panel that silently switched from league-wide to positional
 * defense when you changed the season dropdown would show a rank move that no
 * team actually made.
 */
function pickDefensiveBucket(buckets: any, position?: string | null) {
  if (!buckets || typeof buckets !== 'object') {
    return { bucket: null as any, positional: null as any };
  }

  const positional = buckets[simplePosition(position)] ?? null;
  return {
    bucket: buckets.ALL ?? positional,
    positional,
  };
}

/**
 * A season's splits for one player, joined to one opponent's defense.
 *
 * The player half is fixed for the season; the opponent half is whoever they
 * play in the game the user is looking at, which is a fixture in the CURRENT
 * season even when the splits are last season's. That asymmetry is the whole
 * point of the panel -- last season's profile against the team in front of them
 * -- so the opponent is a request parameter rather than something stored.
 */
export async function fetchSeasonSplitsPayload(
  playerId: number,
  season: string,
  opponent: string | null,
) {
  return readCached(
    buildCacheKey(['season_splits', playerId, season, opponent ?? 'no-opponent']),
    ARCHIVE_CACHE_MS,
    async () => {
      const supabase = getSupabaseAdmin();

      const playerPromise = supabase
        .from('player_season_splits')
        .select(PLAYER_SEASON_SPLIT_SELECT)
        .eq('player_id', playerId)
        .eq('season', season)
        .maybeSingle();

      const defensePromise = opponent
        ? supabase
          .from('team_season_defense')
          .select(TEAM_SEASON_DEFENSE_SELECT)
          .eq('team', opponent)
          .eq('season', season)
          .maybeSingle()
        : Promise.resolve({ data: null, error: null });

      const [
        { data: playerRow, error: playerError },
        { data: defenseRow, error: defenseError },
      ] = await Promise.all([playerPromise, defensePromise]);

      // Before the migration lands the tables are simply absent. That is a
      // deployment state, not a failure: report "no data for this season" and
      // let the live panel carry on.
      if (playerError && !isMissingRelationError(playerError, 'player_season_splits')) {
        assertNoError(playerError, 'player_season_splits');
      }
      if (defenseError && !isMissingRelationError(defenseError, 'team_season_defense')) {
        assertNoError(defenseError, 'team_season_defense');
      }

      if (!playerRow) {
        return {
          season,
          opponent,
          hasData: false,
          stats: null,
          shootingZones: null,
          assistZones: null,
          oppDefZones: null,
          oppDefZonesPositional: null,
          oppAssistZones: null,
          oppAssistZonesPositional: null,
          shotTypeAnalysis: null,
          playTypeAnalysis: null,
        };
      }

      const position = (playerRow as any).position;
      const defZones = pickDefensiveBucket((defenseRow as any)?.opp_def_zones, position);
      const assistDefZones = pickDefensiveBucket((defenseRow as any)?.opp_assist_zones, position);

      const shotTypeRanks = ((defenseRow as any)?.shot_type_ranks ?? {}) as Record<string, number>;
      const shotTypePoints = (playerRow as any).shot_type_points;
      const shotTypeAnalysis = shotTypePoints
        ? {
          player: shotTypePoints,
          opp_def: defenseRow
            ? {
              catch_and_shoot: { rank: shotTypeRanks.catchAndShoot },
              pull_up: { rank: shotTypeRanks.pullups },
              less_than_10_ft: { rank: shotTypeRanks.lessThanTenFeet },
            }
            : {},
        }
        : null;

      // The stored rows carry `key` (the synergy identifier) purely so the rank
      // can be matched here; the panel never reads it.
      const playTypeRanks = ((defenseRow as any)?.play_type_ranks ?? {}) as Record<string, number>;
      const storedPlayTypes = (playerRow as any).play_type_points;
      const playTypeAnalysis = Array.isArray(storedPlayTypes)
        ? storedPlayTypes.map((item: any) => ({
          type: item.type,
          points: item.points,
          percent: item.percent,
          rank: playTypeRanks[item.key] ?? 'N/A',
        }))
        : null;

      return {
        season,
        opponent,
        hasData: true,
        stats: (playerRow as any).stats ?? null,
        shootingZones: (playerRow as any).shooting_zones ?? null,
        assistZones: (playerRow as any).assist_zones ?? null,
        oppDefZones: defZones.bucket,
        oppDefZonesPositional: defZones.positional,
        oppAssistZones: assistDefZones.bucket,
        oppAssistZonesPositional: assistDefZones.positional,
        shotTypeAnalysis,
        playTypeAnalysis,
      };
    },
  );
}

const PICK_LEDGER_TABLE = 'pick_ledger';
const PICK_LEDGER_SELECT = [
  'game_date', 'recommendation_key', 'player_id', 'player_name', 'team', 'opponent',
  'game_id', 'stat_type', 'pick', 'sportsbook', 'line', 'odds', 'opposite_odds',
  'edge_score', 'confidence', 'model_prob_pick', 'market_prob_pick', 'origin',
  'first_logged_at', 'refresh_label', 'closing_line', 'closing_odds',
  'closing_opposite_odds', 'result_status', 'final_value', 'result_note', 'graded_at',
].join(', ');
const DEFAULT_TRACK_RECORD_CACHE_MS = 5 * 60_000;
const TRACK_RECORD_CACHE_MS = getServerNumberEnv('DASHBOARD_TRACK_RECORD_CACHE_MS', DEFAULT_TRACK_RECORD_CACHE_MS);

/**
 * Every row in `pick_ledger`, for the operator track-record panel.
 *
 * Aggregated server-side in `trackRecord.summarizeTrackRecord` -- the whole
 * point of capping the API response at ~100 raw rows is that the full table
 * never reaches the browser, so this loader is the one place allowed to hold
 * every row at once. ~2,500 rows/season (CLAUDE.md) stays well inside one
 * PAGE_SIZE page for a while, but it is still paginated like every other bulk
 * read here so it does not silently truncate once that stops being true.
 */
export async function fetchTrackRecordPayload(): Promise<PickLedgerRow[]> {
  return readCached(
    buildCacheKey(['pick_ledger', 'all']),
    TRACK_RECORD_CACHE_MS,
    async () => {
      const supabase = getSupabaseAdmin();
      const allRows: PickLedgerRow[] = [];

      for (let start = 0; ; start += PAGE_SIZE) {
        const { data, error } = await supabase
          .from(PICK_LEDGER_TABLE)
          .select(PICK_LEDGER_SELECT)
          .order('game_date', { ascending: true })
          .range(start, start + PAGE_SIZE - 1);

        if (error && isMissingRelationError(error, PICK_LEDGER_TABLE)) {
          // Deploying the route before the migration has run is safe: an
          // empty ledger reads as "nothing backfilled yet", not an error.
          return allRows;
        }

        assertNoError(error, PICK_LEDGER_TABLE);

        if (!data?.length) {
          return allRows;
        }

        allRows.push(...(data as unknown as PickLedgerRow[]));

        if (data.length < PAGE_SIZE) {
          return allRows;
        }
      }
    },
  );
}
