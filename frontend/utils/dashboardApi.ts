import { buildAppUrl, fetchAppJson, fetchJson } from './network';
import { EdgeScorePayload, SimilarPlayerCandidate, SportsbookId, TrackRecordSummary } from '../types';

type BootstrapResponse = {
  effectiveSportsbook?: SportsbookId;
  playersRows: any[];
  propsRows: any[];
  requestedSportsbook?: SportsbookId;
  availabilityRows: any[];
  gamesRows: any[];
  lineRows: any[];
  lineVersion: string;
};

type HotResponse = {
  effectiveSportsbook?: SportsbookId;
  propsRows: any[];
  requestedSportsbook?: SportsbookId;
  availabilityRows: any[];
  lineVersion: string;
  lineRows?: any[];
  gamesRows?: any[];
};

type GamesResponse = {
  games: any[];
};

/** The most recent season a player actually played, bundled with the live row so
 *  the chart can backfill a short season without a second request. */
export type PriorSeasonBundle = {
  seasonKey: string;
  games: any[];
  olderTotals: Record<string, { sum: number; count: number }>;
  totalGames: number;
};

type PlayerResponse = {
  detail: Record<string, any>;
  historicalOddsRows: any[];
  priorSeason?: PriorSeasonBundle | null;
};

export type ArchiveInjuryCoverage = {
  earliest: string;
  latest: string;
  dates: string[];
};

type ArchiveResponse = {
  gameLog: any[];
  /** That team's official injury report for the season, keyed by game date. */
  injuryReportsByDate?: Record<string, any>;
  /** Bounds of what was actually captured, so absence can be explained. */
  injuryCoverage?: ArchiveInjuryCoverage | null;
};

type AccessResponse = {
  archiveToken: string | null;
  expiresAt: number;
  playerToken: string;
};

type SimilarResponse = {
  similarCandidatesByProp: SimilarPlayerCandidate[];
  similarCandidatesByPosition: SimilarPlayerCandidate[];
};

/** One season's worth of the four aggregate panels, joined to one opponent. */
export type SeasonSplitsResponse = {
  season: string;
  opponent: string | null;
  hasData: boolean;
  stats: Record<string, number> | null;
  shootingZones: any;
  assistZones: any;
  oppDefZones: any;
  oppDefZonesPositional: any;
  oppAssistZones: any;
  oppAssistZonesPositional: any;
  shotTypeAnalysis: { player: any; opp_def: any } | null;
  playTypeAnalysis: any[] | null;
};

type BookPreviewResponse = {
  propsRows: any[];
};

type EdgeResponse = EdgeScorePayload;

export function fetchDashboardBootstrap(sportsbook: SportsbookId) {
  return fetchAppJson<BootstrapResponse>('/api/bootstrap', {
    sportsbook,
  });
}

export function fetchDashboardHot(selectedDate: string | null, lineVersion: string, sportsbook: SportsbookId) {
  return fetchAppJson<HotResponse>('/api/hot', {
    lineVersion,
    selectedDate,
    sportsbook,
  });
}

export function fetchDashboardGames(dates: string[]) {
  return fetchAppJson<GamesResponse>('/api/games', {
    dates: dates.join(','),
  });
}

export function fetchDashboardAccess(playerId: number, archiveSeason?: string | null) {
  return fetchAppJson<AccessResponse>('/api/access', {
    archiveSeason,
    playerId,
  });
}

export function fetchDashboardPlayer(token: string) {
  return fetchAppJson<PlayerResponse>('/api/player', {
    token,
  });
}

export function fetchDashboardArchive(token: string) {
  return fetchAppJson<ArchiveResponse>('/api/archive', {
    token,
  });
}

export function fetchDashboardSimilar(
  playerId: number,
  activeTab: string,
  activeSportsbook: SportsbookId,
  selectedGameDate?: string | null,
  targetOpponent?: string | null,
  candidateLimit?: number,
) {
  return fetchAppJson<SimilarResponse>('/api/similar', {
    activeSportsbook,
    activeTab,
    playerId,
    selectedGameDate,
    // Ranking is opponent-aware, so this is part of the request rather than a
    // client-side post-filter.
    targetOpponent,
    // Sized to the panel, so DB mode is not capped below what it can display.
    candidateLimit,
  });
}

export function fetchDashboardBookPreview(
  playerId: number,
  statType: string,
  gameDate?: string | null,
) {
  return fetchAppJson<BookPreviewResponse>('/api/book-preview', {
    gameDate,
    playerId,
    statType,
  });
}

export function fetchDashboardEdge() {
  return fetchAppJson<EdgeResponse>('/api/edge');
}

export function fetchDashboardSeasonSplits(
  playerId: number,
  season: string,
  opponent?: string | null,
) {
  return fetchAppJson<SeasonSplitsResponse>('/api/season-splits', {
    opponent,
    playerId,
    season,
  });
}

type OperatorAccessResponse = {
  operatorToken: string;
  expiresAt: number;
};

const OPERATOR_TOKEN_HEADER = 'x-propx-operator';

/** Exchanges a passphrase for a short-TTL operator token. The token is kept
 *  in memory by the caller only -- never written to localStorage/sessionStorage,
 *  since a copied-out token should expire in minutes, not persist. */
export function requestOperatorAccess(passphrase: string) {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  headers.set('x-propx-client', 'web');

  return fetchJson<OperatorAccessResponse>(buildAppUrl('/api/operator-access'), {
    method: 'POST',
    headers,
    body: JSON.stringify({ passphrase }),
    credentials: 'same-origin',
  });
}

export function fetchTrackRecord(
  operatorToken: string,
  filters: { origin?: string | null; sportsbook?: string | null; statType?: string | null } = {},
) {
  const headers = new Headers();
  headers.set(OPERATOR_TOKEN_HEADER, operatorToken);
  headers.set('x-propx-client', 'web');

  return fetchJson<TrackRecordSummary>(
    buildAppUrl('/api/track-record', {
      origin: filters.origin,
      sportsbook: filters.sportsbook,
      statType: filters.statType,
    }),
    { headers, credentials: 'same-origin' },
  );
}
