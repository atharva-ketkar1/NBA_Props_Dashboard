import React, { startTransition, useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { Layout } from './components/Layout';
import { Header } from './components/Header';
import { BarChart } from './components/BarChart';
import { DashboardSkeleton } from './components/ui/DashboardSkeleton';
import { ShootingZones } from './components/ShootingZones';
import { ShotTypeAnalysis } from './components/ShotTypeAnalysis';
import { PlayTypeAnalysis } from './components/PlayTypeAnalysis';
import { SimilarPlayers } from './components/SimilarPlayers';
import { AssistZones } from './components/AssistZones';
import { FiltersPanel } from './components/FiltersPanel';
import {
  ActiveTeammateFilter,
  EdgeScorePayload,
  EdgeScoreRecommendation,
  Game,
  Player,
  PlayerPropsByDate,
  PriorSeason,
  SimilarPlayerCandidate,
  SportsbookId,
  TeamInjuryReport,
  TeammateFilterMode,
  TeammateInjuryCard,
} from './types';
import { MobileViewSwitcher, MobileView } from './components/MobileViewSwitcher';
import { EdgeBoardPanel } from './components/EdgeBoardPanel';
import { TrackRecordPanel } from './components/TrackRecordPanel';
import {
  ALL_SEASONS_LABEL,
  ARCHIVE_SEASONS,
  LIVE_SEASON,
  SeasonLabel,
  archiveSeasonKey,
  isArchiveSeason,
  isGameDateInSeason,
  isSelectableSeason,
  seasonKeyToLabel,
  SEASON_LABEL_KEY,
} from './constants';
import { getDashboardDate } from './utils/dashboardDate';
import {
  getResolvedPlayerGameDate,
  materializePlayerForGameDate,
  playerHasAnyProp,
  playerHasSportsbookPropForDate,
} from './utils/propResolution';
import { fetchApiJson } from './utils/network';
import { rankSimilarPlayersBothModes } from './utils/similarPlayers';
import { USE_DB } from './utils/config';
import type { BaseStatMode } from './utils/filterOverlays';
import {
  ArchiveInjuryCoverage,
  fetchDashboardAccess,
  fetchDashboardArchive,
  fetchDashboardBootstrap,
  fetchDashboardBookPreview,
  fetchDashboardEdge,
  fetchDashboardHot,
  fetchDashboardPlayer,
  fetchDashboardSimilar,
} from './utils/dashboardApi';
import { STAT_LABELS, TAB_ORDER } from './utils/statLabels';
import {
  DEFAULT_SPORTSBOOK,
  SPORTSBOOK_FALLBACK_PRIORITY,
  getKnownSportsbooksForDate,
  resolveBestSportsbook,
} from './utils/sportsbooks';
import { usePanelSeasons, useSeasonSplits } from './utils/useSeasonSplits';


const EDGE_STAT_TO_TAB: Record<string, string> = {
  PTS: 'Points',
  AST: 'Assists',
  REB: 'Rebounds',
  FG3M: 'Threes',
  'PTS+AST': 'Pts+Ast',
  'PTS+REB': 'Pts+Reb',
  'REB+AST': 'Reb+Ast',
  'PTS+REB+AST': 'Pts+Reb+Ast',
  BLK: 'Blocks',
  STL: 'Steals',
  'STL+BLK': 'Stl+Blk',
  TOV: 'Turnovers',
  PF: 'Fouls',
  FTA: 'FT Attempted',
};

function parsePollMs(rawValue: string | undefined, fallbackMs: number) {
  const parsed = Number(rawValue);
  return Number.isFinite(parsed) && parsed >= 60_000 ? parsed : fallbackMs;
}

function parsePositiveInt(rawValue: string | undefined, fallbackValue: number) {
  const parsed = Number(rawValue);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallbackValue;
}

function isDocumentVisible() {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

function formatEdgeSummaryTime(value?: string | null) {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;

  return parsed.toISOString();
}

function getLatestIsoTimestamp(values: Array<string | null | undefined>) {
  let latestMs = Number.NEGATIVE_INFINITY;
  let latestValue: string | null = null;

  values.forEach((value) => {
    if (!value) return;
    const parsed = new Date(value);
    const ms = parsed.getTime();
    if (Number.isNaN(ms)) return;
    if (ms > latestMs) {
      latestMs = ms;
      latestValue = parsed.toISOString();
    }
  });

  return latestValue;
}

function getLatestUpdatedAtFromRows(rows: any[]) {
  return getLatestIsoTimestamp((rows ?? []).map((row: any) => row?.updated_at ?? null));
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

type PlayerPropAvailabilityByDate = Record<number, Record<string, Record<string, Record<string, boolean>>>>;
type SlateOpponentByTeamDate = Record<string, string>;
type TeamInjuryReportByTeamDate = Record<string, TeamInjuryReport>;

function buildAvailabilityByDateMap(rows: any[]): PlayerPropAvailabilityByDate {
  const availabilityMap: PlayerPropAvailabilityByDate = {};

  for (const row of rows ?? []) {
    const gameDateKey = row.game_date || '__undated__';
    availabilityMap[row.player_id] ??= {};
    availabilityMap[row.player_id][row.stat_type] ??= {};
    availabilityMap[row.player_id][row.stat_type][row.sportsbook] ??= {};
    availabilityMap[row.player_id][row.stat_type][row.sportsbook][gameDateKey] = true;
  }

  return availabilityMap;
}

function mergeAvailabilityMaps(
  existing: PlayerPropAvailabilityByDate = {},
  incoming: PlayerPropAvailabilityByDate = {},
): PlayerPropAvailabilityByDate {
  const merged: PlayerPropAvailabilityByDate = { ...existing };

  Object.entries(incoming).forEach(([playerId, statMap]) => {
    merged[playerId as unknown as number] ??= {};
    Object.entries(statMap ?? {}).forEach(([statType, sportsbookMap]) => {
      merged[playerId as unknown as number][statType] ??= {};
      Object.entries(sportsbookMap ?? {}).forEach(([sportsbook, dateMap]) => {
        merged[playerId as unknown as number][statType][sportsbook] = {
          ...(merged[playerId as unknown as number][statType][sportsbook] ?? {}),
          ...(dateMap ?? {}),
        };
      });
    });
  });

  return merged;
}

function playerHasKnownAvailableProp(
  player: Player,
  availabilityByPlayer: PlayerPropAvailabilityByDate,
) {
  const availability = availabilityByPlayer[player.id] ?? {};
  return Object.values(availability).some((sportsbookMap) => (
    Object.values(sportsbookMap ?? {}).some((dateMap) => Object.keys(dateMap ?? {}).length > 0)
  ));
}

function playerHasAnyKnownLine(
  player: Player,
  availabilityByPlayer: PlayerPropAvailabilityByDate,
) {
  return playerHasAnyProp(player) || playerHasKnownAvailableProp(player, availabilityByPlayer);
}

function mergePropsByDateMaps(existing: PlayerPropsByDate = {}, incoming: PlayerPropsByDate = {}): PlayerPropsByDate {
  const merged: PlayerPropsByDate = { ...existing };

  Object.entries(incoming).forEach(([statType, sportsbookMap]) => {
    merged[statType] ??= {};
    Object.entries(sportsbookMap ?? {}).forEach(([sportsbook, datedProps]) => {
      merged[statType][sportsbook] = {
        ...(merged[statType][sportsbook] ?? {}),
        ...(datedProps ?? {}),
      };
    });
  });

  return merged;
}

function flattenIntradayMovements(rows: any[]) {
  return (rows ?? [])
    .flatMap((row: any) => Array.isArray(row?.snapshots) ? row.snapshots : [])
    .sort((a: any, b: any) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
}

function buildGameStatusById(games: any[]) {
  return Object.fromEntries(
    (games ?? [])
      .filter((game: any) => game?.game_id)
      .map((game: any) => [
        String(game.game_id),
        {
          is_live: Boolean(game.is_live),
          is_final: Boolean(game.is_final),
        },
      ]),
  ) as Record<string, { is_live: boolean; is_final: boolean }>;
}

function sortGamesByTime(games: Game[] = []) {
  return [...games].sort((left: Game, right: Game) => {
    const leftTime = new Date(left.game_time_utc || `${left.game_date}T23:59:59Z`).getTime();
    const rightTime = new Date(right.game_time_utc || `${right.game_date}T23:59:59Z`).getTime();
    return (Number.isNaN(leftTime) ? 0 : leftTime) - (Number.isNaN(rightTime) ? 0 : rightTime);
  });
}

// Picks the teams for "today's slate", falling back to the nearest upcoming
// date that has games when nothing is scheduled today (e.g. an all-star break).
function computeFeaturedSlateTeams(games: any[] = [], today: string): string[] {
  const datesWithGames = Array.from(new Set(
    games
      .map((g: any) => g?.game_date)
      .filter((d: any): d is string => typeof d === 'string' && d >= today),
  )).sort();

  const targetDate = datesWithGames.length > 0 ? datesWithGames[0] : null;
  if (!targetDate) return [];

  return Array.from(new Set(
    games
      .filter((g: any) => g?.game_date === targetDate)
      .flatMap((g: any) => [g.home_team_tricode, g.away_team_tricode])
      .filter(Boolean),
  ));
}

function mergeGamesById(existingGames: Game[] = [], incomingGames: Game[] = []) {
  const byGameId = new Map<string, Game>();

  existingGames.forEach((game) => {
    if (game?.game_id) {
      byGameId.set(String(game.game_id), game);
    }
  });

  incomingGames.forEach((game) => {
    if (!game?.game_id) {
      return;
    }

    byGameId.set(String(game.game_id), {
      ...(byGameId.get(String(game.game_id)) ?? {}),
      ...game,
    });
  });

  return sortGamesByTime(Array.from(byGameId.values()));
}

function buildSlateOpponentByTeamDate(games: any[]) {
  const opponentMap: SlateOpponentByTeamDate = {};

  for (const game of games ?? []) {
    const gameDate = String(game?.game_date ?? '').trim();
    const homeTeam = String(game?.home_team_tricode ?? '').trim();
    const awayTeam = String(game?.away_team_tricode ?? '').trim();

    if (!gameDate || !homeTeam || !awayTeam) {
      continue;
    }

    opponentMap[`${gameDate}:${homeTeam}`] = awayTeam;
    opponentMap[`${gameDate}:${awayTeam}`] = homeTeam;
  }

  return opponentMap;
}

function normalizePersonName(value?: string | null) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function formatCompactPlayerName(value?: string | null) {
  const name = String(value ?? '').trim();
  if (!name) {
    return 'N/A';
  }

  const parts = name.split(/\s+/).filter(Boolean);
  if (parts.length < 2) {
    return parts[0] ?? name;
  }

  return `${parts[0][0]}. ${parts.slice(1).join(' ')}`;
}

function getStatValueFromGameLog(game: Record<string, any>, statKey: string) {
  const directValue = game?.[statKey];
  if (directValue !== undefined && directValue !== null && directValue !== '') {
    const parsedDirectValue = Number(directValue);
    return Number.isFinite(parsedDirectValue) ? parsedDirectValue : null;
  }

  if (statKey === 'PTS+REB+AST') {
    return Number(game?.PTS || 0) + Number(game?.REB || 0) + Number(game?.AST || 0);
  }
  if (statKey === 'PTS+REB') {
    return Number(game?.PTS || 0) + Number(game?.REB || 0);
  }
  if (statKey === 'PTS+AST') {
    return Number(game?.PTS || 0) + Number(game?.AST || 0);
  }
  if (statKey === 'REB+AST') {
    return Number(game?.REB || 0) + Number(game?.AST || 0);
  }
  if (statKey === 'STL+BLK') {
    return Number(game?.STL || 0) + Number(game?.BLK || 0);
  }

  return null;
}

function getStatValueFromSeasonStats(stats: Record<string, any>, statKey: string) {
  const directValue = stats?.[statKey];
  if (directValue !== undefined && directValue !== null && directValue !== '') {
    const parsedDirectValue = Number(directValue);
    return Number.isFinite(parsedDirectValue) ? parsedDirectValue : null;
  }

  if (statKey === 'FAN') {
    const fantasyValue = Number(stats?.FANTASY_PTS);
    return Number.isFinite(fantasyValue) ? fantasyValue : null;
  }

  if (statKey === 'PTS+REB+AST') {
    return Number(stats?.PTS || 0) + Number(stats?.REB || 0) + Number(stats?.AST || 0);
  }
  if (statKey === 'PTS+REB') {
    return Number(stats?.PTS || 0) + Number(stats?.REB || 0);
  }
  if (statKey === 'PTS+AST') {
    return Number(stats?.PTS || 0) + Number(stats?.AST || 0);
  }
  if (statKey === 'REB+AST') {
    return Number(stats?.REB || 0) + Number(stats?.AST || 0);
  }
  if (statKey === 'STL+BLK') {
    return Number(stats?.STL || 0) + Number(stats?.BLK || 0);
  }

  return null;
}

function getDefaultTeammateFilterMode(currentStatus?: string | null): TeammateFilterMode {
  const cleanStatus = String(currentStatus ?? '').trim();
  if (cleanStatus === 'Out' || cleanStatus === 'Doubtful' || cleanStatus === 'Questionable') {
    return 'without';
  }

  return 'with';
}

function calculateTeammateStatImpact(
  selectedPlayer: Player,
  teammatePlayer: Player | null,
  statKey: string,
  gameCount: number,
) {
  if (!teammatePlayer?.game_log?.length || !selectedPlayer?.game_log?.length) {
    return {
      statImpact: null,
      impactSampleLabel: null,
      activeGameIds: [],
    };
  }

  const selectedTeam = String(selectedPlayer.team ?? '').trim();
  const selectedLogs = selectedPlayer.game_log
    .slice(0, Math.max(1, gameCount))
    .filter((game) => {
      const teamAbbreviation = String(game?.TEAM_ABBREVIATION ?? selectedTeam).trim();
      return !selectedTeam || teamAbbreviation === selectedTeam;
    });
  const teammateActiveGameIds = teammatePlayer.game_log
      .filter((game) => {
        const teammateTeam = String(game?.TEAM_ABBREVIATION ?? teammatePlayer.team ?? '').trim();
        const gameId = String(game?.GAME_ID ?? '').trim();
        return (
          gameId
          && Number(game?.MIN ?? 0) > 0
          && (!selectedTeam || teammateTeam === selectedTeam)
        );
      })
      .map((game) => String(game.GAME_ID).trim());
  const teammateActiveGameIdSet = new Set(teammateActiveGameIds);

  let teammateOnSum = 0;
  let teammateOnCount = 0;
  let teammateOffSum = 0;
  let teammateOffCount = 0;

  selectedLogs.forEach((game) => {
    const gameId = String(game?.GAME_ID ?? '').trim();
    const statValue = getStatValueFromGameLog(game, statKey);
    if (!gameId || statValue === null) {
      return;
    }

    if (teammateActiveGameIdSet.has(gameId)) {
      teammateOnSum += statValue;
      teammateOnCount += 1;
    } else {
      teammateOffSum += statValue;
      teammateOffCount += 1;
    }
  });

  if (!teammateOnCount || !teammateOffCount) {
    return {
      statImpact: null,
      impactSampleLabel: `On ${teammateOnCount} / Off ${teammateOffCount}`,
      activeGameIds: teammateActiveGameIds,
    };
  }

  const teammateOnAvg = teammateOnSum / teammateOnCount;
  const teammateOffAvg = teammateOffSum / teammateOffCount;

  return {
    statImpact: teammateOffAvg - teammateOnAvg,
    impactSampleLabel: `On ${teammateOnCount} / Off ${teammateOffCount}`,
    activeGameIds: teammateActiveGameIds,
  };
}

function buildTeamInjuryByTeamDate(games: any[]) {
  const injuryMap: TeamInjuryReportByTeamDate = {};

  for (const game of games ?? []) {
    const gameDate = String(game?.game_date ?? '').trim();
    const teams = (
      game?.injury_teams && typeof game.injury_teams === 'object'
        ? game.injury_teams
        : game?.teams && typeof game.teams === 'object'
          ? game.teams
          : {}
    ) as Record<string, any>;

    if (!gameDate) {
      continue;
    }

    Object.values(teams).forEach((teamPayload: any) => {
      const teamTricode = String(teamPayload?.team_tricode ?? '').trim();
      if (!teamTricode) {
        return;
      }

      injuryMap[`${gameDate}:${teamTricode}`] = {
        team_tricode: teamTricode,
        team_name: teamPayload?.team_name ?? null,
        report_status: teamPayload?.report_status ?? null,
        report_timestamp_et: game?.injury_report_timestamp_et ?? null,
        source_generated_at: game?.injury_source_generated_at ?? null,
        updated_at: game?.injury_updated_at ?? null,
        players: Array.isArray(teamPayload?.players) ? teamPayload.players : [],
      };
    });
  }

  return injuryMap;
}

function mergeTeamInjuryByTeamDate(
  existing: TeamInjuryReportByTeamDate = {},
  incoming: TeamInjuryReportByTeamDate = {},
) {
  return {
    ...existing,
    ...incoming,
  };
}

function buildTeammateInjuryCards(
  selectedPlayer: Player | null,
  teamPlayers: Player[],
  teamInjuryReport: TeamInjuryReport | null,
  statKey: string,
  gameCount: number,
  activeSeason: string,
) {
  if (!selectedPlayer?.team) {
    return [];
  }

  const reportPlayersByName = new Map(
    (teamInjuryReport?.players ?? [])
      .map((reportPlayer) => {
        const key = normalizePersonName(reportPlayer.player_name ?? reportPlayer.report_player_name);
        return key ? [key, reportPlayer] as const : null;
      })
      .filter((entry): entry is readonly [string, any] => Boolean(entry)),
  );
  const selectedNameKey = normalizePersonName(selectedPlayer.name);
  const seenNameKeys = new Set<string>();
  const cards: TeammateInjuryCard[] = [];
  const submittedReport = teamInjuryReport?.report_status === 'submitted';

  teamPlayers
    .filter((player) => player.team === selectedPlayer.team && player.id !== selectedPlayer.id)
    .forEach((teamPlayer) => {
      const nameKey = normalizePersonName(teamPlayer.name);
      if (!nameKey || seenNameKeys.has(nameKey)) {
        return;
      }

      const reportPlayer = reportPlayersByName.get(nameKey) ?? null;
      const teammateImpact = calculateTeammateStatImpact(
        selectedPlayer,
        teamPlayer,
        statKey,
        gameCount,
      );
      const minutesPerGame = Number(teamPlayer?.stats?.MIN);
      const statPerGame = getStatValueFromSeasonStats(teamPlayer?.stats ?? {}, statKey);
      const safeMinutesPerGame = Number.isFinite(minutesPerGame) ? minutesPerGame : null;
      const safeStatPerGame = statPerGame !== null && Number.isFinite(statPerGame) ? statPerGame : null;
      const currentStatus = reportPlayer?.current_status ?? (submittedReport ? 'Available' : null);
      const isImpactLoading = activeSeason === LIVE_SEASON && teamPlayer.detail_loaded === false;

      seenNameKeys.add(nameKey);
      cards.push({
        playerId: teamPlayer.id ?? null,
        playerName: teamPlayer.name,
        displayName: formatCompactPlayerName(teamPlayer.name),
        position: teamPlayer.position ?? teamPlayer?.stats?.POSITION ?? null,
        currentStatus,
        reportStatus: teamInjuryReport?.report_status ?? null,
        reason: reportPlayer?.reason ?? null,
        minutesPerGame: safeMinutesPerGame,
        statPerGame: safeStatPerGame,
        statImpact: teammateImpact.statImpact,
        impactSampleLabel: teammateImpact.impactSampleLabel,
        isImpactLoading,
        activeGameIds: teammateImpact.activeGameIds,
        defaultFilterMode: getDefaultTeammateFilterMode(currentStatus),
        prominenceScore: (
          Number(safeMinutesPerGame ?? 0) * 1.5
          + Number(safeStatPerGame ?? 0)
          + Math.abs(Number(teammateImpact.statImpact ?? 0)) * 0.2
        ),
      });
    });

  (teamInjuryReport?.players ?? []).forEach((reportPlayer) => {
    const playerName = String(reportPlayer?.player_name ?? reportPlayer?.report_player_name ?? '').trim();
    const nameKey = normalizePersonName(playerName);
    if (!playerName || !nameKey || nameKey === selectedNameKey || seenNameKeys.has(nameKey)) {
      return;
    }

    seenNameKeys.add(nameKey);
    const currentStatus = reportPlayer?.current_status ?? (submittedReport ? 'Available' : null);
    cards.push({
      playerId: null,
      playerName,
      displayName: formatCompactPlayerName(playerName),
      position: null,
      currentStatus,
      reportStatus: teamInjuryReport?.report_status ?? null,
      reason: reportPlayer?.reason ?? null,
      minutesPerGame: null,
      statPerGame: null,
      statImpact: null,
      impactSampleLabel: null,
      isImpactLoading: false,
      activeGameIds: [],
      defaultFilterMode: getDefaultTeammateFilterMode(currentStatus),
      prominenceScore: 0,
    });
  });

  return cards.sort((left, right) => {
    if (right.prominenceScore !== left.prominenceScore) {
      return right.prominenceScore - left.prominenceScore;
    }
    return left.playerName.localeCompare(right.playerName);
  });
}

function teammateSelectionMatches(
  selection: { playerId: number | null; playerName: string } | null,
  card: TeammateInjuryCard,
) {
  if (!selection) {
    return false;
  }

  if (selection.playerId !== null && card.playerId !== null) {
    return selection.playerId === card.playerId;
  }

  return normalizePersonName(selection.playerName) === normalizePersonName(card.playerName);
}

/** The panels that carry their own season dropdown, in render order. */
const PANEL_IDS = ['shooting', 'assists', 'shotType', 'playType', 'similar'] as const;

function resolveSlateOpponent(
  player: Player | null | undefined,
  selectedGameDate: string | null,
  opponentByTeamDate: SlateOpponentByTeamDate,
) {
  if (!player?.team) {
    return null;
  }

  const gameDate = selectedGameDate ?? player.active_game_date ?? getDashboardDate();
  return opponentByTeamDate[`${gameDate}:${player.team}`] ?? null;
}

function mergePropsIntoPlayers(players: Player[], propsRows: any[]) {
  if (!players.length || !(propsRows ?? []).length) {
    return players;
  }

  const incomingPropsByPlayer = buildPropsByDateMap(propsRows);

  return players.map((player) => {
    const incoming = incomingPropsByPlayer[player.id];
    if (!incoming) {
      return player;
    }

    return {
      ...player,
      props_by_date: mergePropsByDateMaps(player.props_by_date, incoming),
    };
  });
}

/**
 * Rate stats cannot be averaged per game -- they are totals-over-totals. Averaging
 * 0/1 and 5/10 as percentages gives 25%, not the real 45%.
 */
const RATE_STAT_COMPONENTS: Record<string, [string, string]> = {
  FG_PCT: ['FGM', 'FGA'],
  FG3_PCT: ['FG3M', 'FG3A'],
  FT_PCT: ['FTM', 'FTA'],
};

const NON_AVERAGED_STAT_KEYS = new Set(['GP', 'PLAYER_ID', 'TEAM_ABBREVIATION']);

/**
 * Season averages for an archive season, derived from that season's game log.
 *
 * Without this, selecting a past season swapped the game log but left `stats`
 * pointing at the LIVE row -- so "SEASON AVG" in the header, the chart's
 * comparison line and every numeric overlay compared last season's games against
 * this season's averages. It reads as plausible, which is what makes it bad.
 *
 * Only keys already on the live stats object are overwritten, so the shape is
 * unchanged and filter availability (which tests for key presence) still behaves.
 */
function buildArchiveSeasonStats(liveStats: Record<string, any> | undefined, gameLog: any[]) {
  if (!Array.isArray(gameLog) || !gameLog.length) {
    return liveStats ?? {};
  }

  const sums: Record<string, number> = {};
  const counts: Record<string, number> = {};

  for (const game of gameLog) {
    for (const [key, raw] of Object.entries(game ?? {})) {
      if (raw === null || raw === undefined || raw === '') {
        continue;
      }
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        continue;
      }
      sums[key] = (sums[key] ?? 0) + value;
      counts[key] = (counts[key] ?? 0) + 1;
    }
  }

  const next: Record<string, any> = { ...(liveStats ?? {}) };

  for (const key of Object.keys(next)) {
    if (NON_AVERAGED_STAT_KEYS.has(key)) {
      continue;
    }

    const rateComponents = RATE_STAT_COMPONENTS[key];
    if (rateComponents) {
      const [madeKey, attemptKey] = rateComponents;
      const attempts = sums[attemptKey];
      if (attempts) {
        next[key] = sums[madeKey] / attempts;
        continue;
      }
    }

    if (counts[key]) {
      next[key] = sums[key] / counts[key];
    }
  }

  next.GP = gameLog.length;
  return next;
}

/**
 * Widest historical sample the chart draws: 29 bars plus the upcoming-game slot
 * makes the 30 columns the layout is built around.
 */
const CHART_WINDOW_GAMES = 29;

/** Games behind the visible window, carried for the +/- baseline only. */
const LIVE_BLEND_POOL_KEY = '__blendPool';

/** The backfilled season's label ('25/26'), or null when nothing was blended. */
const LIVE_BLEND_LABEL_KEY = '__blendPriorLabel';

function tagGamesWithSeason(games: any[], label: string | null) {
  if (!label) return games;
  return games.map((game) => ({ ...game, [SEASON_LABEL_KEY]: label }));
}

/**
 * The live season's game log, backfilled from last season while it is short.
 *
 * A season that is two nights old has nothing to chart, and the dashboard read
 * as broken rather than as empty -- the only way to see any history was to find
 * the filter button. So the window is topped up with the most recent season the
 * player actually played, drawn behind a divider. The backfill shrinks on its
 * own as real games arrive and stops once the live season can fill the window,
 * which needs no cutoff date and no switch to flip next October.
 *
 * `pool` is deliberately longer than `log`: the +/- baseline averages the games
 * OLDER than the visible window, so it needs the part of last season that the
 * chart does not draw.
 */
function buildLiveSeasonLog(liveLog: any[], priorSeason?: PriorSeason | null) {
  const liveTagged = tagGamesWithSeason(liveLog, LIVE_SEASON);

  // A full live season needs no help, and must not be truncated to the window:
  // the filter panel offers every game the player has.
  if (!priorSeason || liveTagged.length >= CHART_WINDOW_GAMES) {
    return { log: liveTagged, pool: liveTagged, priorSeasonLabel: null as string | null };
  }

  const priorSeasonLabel = seasonKeyToLabel(priorSeason.seasonKey);
  const priorTagged = tagGamesWithSeason(priorSeason.games ?? [], priorSeasonLabel);
  const pool = [...liveTagged, ...priorTagged];

  return {
    log: pool.slice(0, CHART_WINDOW_GAMES),
    pool,
    priorSeasonLabel,
  };
}

/**
 * Per-game averages over everything OLDER than the visible window.
 *
 * This is what the header's +/- compares the window against. While the chart is
 * blended, comparing against the live season's own average would mean measuring
 * 29 games against a one-game sample; comparing against the games that came
 * before the window instead answers the question a reader is actually asking --
 * is he above or below his established level.
 *
 * Returns null when there is nothing older to compare against, so the header can
 * print a dash rather than a difference from zero.
 */
function buildPreWindowAverages(
  pool: any[],
  windowSize: number,
  olderTotals?: Record<string, { sum: number; count: number }> | null,
): Record<string, number> | null {
  const totals: Record<string, { sum: number; count: number }> = {};

  for (const [key, bucket] of Object.entries(olderTotals ?? {})) {
    if (bucket && Number.isFinite(bucket.sum) && bucket.count > 0) {
      totals[key] = { sum: bucket.sum, count: bucket.count };
    }
  }

  for (const game of pool.slice(Math.max(0, windowSize))) {
    for (const [key, raw] of Object.entries(game ?? {})) {
      if (key === SEASON_LABEL_KEY) continue;
      const value = Number(raw);
      if (raw === null || raw === undefined || raw === '' || !Number.isFinite(value)) continue;
      const bucket = totals[key] ?? (totals[key] = { sum: 0, count: 0 });
      bucket.sum += value;
      bucket.count += 1;
    }
  }

  const averages: Record<string, number> = {};
  let measured = 0;
  for (const [key, bucket] of Object.entries(totals)) {
    if (!bucket.count) continue;
    averages[key] = bucket.sum / bucket.count;
    measured += 1;
  }

  return measured > 0 ? averages : null;
}

function buildHistoricalOddsMap(playerId: number, historicalOddsRows: any[]) {
  return Object.fromEntries((historicalOddsRows ?? []).map((row: any) => [
    row.game_date,
    {
      [String(playerId)]: {
        props: row.props,
        source: row.source,
      }
    }
  ]));
}

function hasLoadedPlayerDetail(player?: Player | null) {
  return Boolean(player?.detail_loaded);
}

function App() {
  const [rawData, setRawData] = useState<Player[]>([]);
  const [loading, setLoading] = useState(true);
  // Distinct from "loading": the initial fetch itself failed (network/5xx/timeout),
  // as opposed to succeeding with zero props. Without this, a failed fetch fell
  // through to the same "No props are available yet" copy as a legitimate off-night,
  // so a broken fetch and a quiet slate were indistinguishable to the user.
  const [loadError, setLoadError] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const retryInitialLoad = React.useCallback(() => {
    setLoadError(false);
    setLoading(true);
    setRetryTick((tick) => tick + 1);
  }, []);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [selectedPlayerId, setSelectedPlayerId] = useState<number | null>(null);
  const [selectedGameDate, setSelectedGameDate] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState('Points');
  const [activeSportsbook, setActiveSportsbook] = useState<SportsbookId>(DEFAULT_SPORTSBOOK);
  const [customLineValue, setCustomLineValue] = useState<number | null>(null);
  const [isFiltersOpen, setIsFiltersOpen] = useState(false);
  // How many comparable-player rows currently fit that panel. Reported up from
  // SimilarPlayers, which is the only place that can measure its own box, and
  // used here to size the two things the panel cannot do for itself: how many
  // candidates to rank, and how many of their histories to fetch. A hardcoded
  // 12/14 left a tall panel visibly short -- measured, prop mode filled 11 of
  // 16 rows.
  const [similarRowCapacity, setSimilarRowCapacity] = useState(8);
  const handleSimilarRowCapacity = React.useCallback((rows: number) => {
    setSimilarRowCapacity((previous) => (previous === rows ? previous : rows));
  }, []);

  const [activeFilter, setActiveFilter] = useState<string | null>(null);
  // Whether an overlay's comparison line reads as the season mean or the median
  // of the games shown. Prop distributions are skewed and bounded at zero, so
  // one big night can pull the mean above the number a player typically hits.
  const [baseStat, setBaseStat] = useState<BaseStatMode>('average');
  const [filterGameCount, setFilterGameCount] = useState<number>(19);
  const hasManualFilterGameCountRef = useRef(false);
  const [activeSeason, setActiveSeason] = useState<SeasonLabel>(LIVE_SEASON);
  const [archiveGameLogs, setArchiveGameLogs] = useState<Record<string, any[]>>({});
  // Archive injury reports arrive with the archive game log, keyed the same
  // `playerId:season` way. Coverage is kept separately so the panel can say
  // "not tracked yet" rather than just showing an empty list.
  const [archiveInjuryReports, setArchiveInjuryReports] = useState<Record<string, Record<string, any>>>({});
  const [archiveInjuryCoverage, setArchiveInjuryCoverage] = useState<Record<string, ArchiveInjuryCoverage | null>>({});
  const [propsAvailabilityByDate, setPropsAvailabilityByDate] = useState<PlayerPropAvailabilityByDate>({});
  const [isLoadingArchive, setIsLoadingArchive] = useState(false);
  const [mobileView, setMobileView] = useState<MobileView>('graph');
  const [currentSlateTeams, setCurrentSlateTeams] = useState<string[]>([]);
  const [currentSlateGames, setCurrentSlateGames] = useState<Game[]>([]);
  const [slateOpponentByTeamDate, setSlateOpponentByTeamDate] = useState<SlateOpponentByTeamDate>({});
  const [teamInjuryByTeamDate, setTeamInjuryByTeamDate] = useState<TeamInjuryReportByTeamDate>({});
  const [selectedTeammateFilter, setSelectedTeammateFilter] = useState<{
    playerId: number | null;
    playerName: string;
    mode: TeammateFilterMode;
  } | null>(null);
  const [gameStatusById, setGameStatusById] = useState<Record<string, { is_live: boolean; is_final: boolean }>>({});
  const [similarCandidatesByProp, setSimilarCandidatesByProp] = useState<SimilarPlayerCandidate[]>([]);
  const [similarCandidatesByPosition, setSimilarCandidatesByPosition] = useState<SimilarPlayerCandidate[]>([]);
  const [isSimilarCandidatesLoading, setIsSimilarCandidatesLoading] = useState(false);
  const [similarCandidatesKey, setSimilarCandidatesKey] = useState('');
  const [edgePayload, setEdgePayload] = useState<EdgeScorePayload | null>(null);
  const [isEdgeLoading, setIsEdgeLoading] = useState(true);
  const [isEdgeBoardOpen, setIsEdgeBoardOpen] = useState(false);
  const [isTrackRecordOpen, setIsTrackRecordOpen] = useState(false);

  // No visible trigger for this one -- a button in the nav read as "a random
  // lock icon" to anyone who isn't the operator. VITE_SHOW_TRACK_RECORD still
  // gates whether the shortcut does anything at all; the operator token
  // (minted inside TrackRecordPanel) gates whether the data behind it loads.
  useEffect(() => {
    if (import.meta.env.VITE_SHOW_TRACK_RECORD !== 'true') {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isTypingTarget = target && (
        target.tagName === 'INPUT'
        || target.tagName === 'TEXTAREA'
        || target.isContentEditable
      );
      if (isTypingTarget) {
        return;
      }

      // `event.code` (physical key position), not `event.key` (the character
      // produced): on a Mac, Option remaps the character itself -- Option+
      // Shift+O reports event.key as "Ø", not "o" -- so checking `key` here
      // silently never matched on Mac keyboards.
      if (event.altKey && event.shiftKey && event.code === 'KeyO') {
        event.preventDefault();
        setIsTrackRecordOpen((prev) => !prev);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);
  const [dashboardUpdatedAt, setDashboardUpdatedAt] = useState<string | null>(null);
  const [pendingSelection, setPendingSelection] = useState<{
    id: number;
    gameDate: string | null;
    name: string;
    requestId: number;
  } | null>(null);

  const playersWithProps = useMemo(() => {
    if (!rawData) return [];
    const feed = Array.isArray(rawData) ? rawData : [];
    return feed.filter((player) => playerHasAnyKnownLine(
      player,
      propsAvailabilityByDate,
    ));
  }, [propsAvailabilityByDate, rawData]);

  const currentPlayer = useMemo(() => {
    if (!playersWithProps.length) {
      return undefined;
    }

    if (selectedPlayerId != null) {
      return playersWithProps.find((player) => player.id === selectedPlayerId)
        ?? playersWithProps[selectedIndex]
        ?? playersWithProps[0];
    }

    return playersWithProps[selectedIndex] ?? playersWithProps[0];
  }, [playersWithProps, selectedIndex, selectedPlayerId]);
  const activeStatKey = useMemo(() => STAT_LABELS[activeTab] || 'PTS', [activeTab]);
  const resolvedSelectedGameDate = useMemo(() => {
    if (!currentPlayer) return null;
    return getResolvedPlayerGameDate(currentPlayer, selectedGameDate);
  }, [currentPlayer, selectedGameDate]);

  useEffect(() => {
    if (!playersWithProps.length) {
      if (selectedPlayerId !== null) {
        setSelectedPlayerId(null);
      }
      return;
    }

    if (selectedPlayerId != null && playersWithProps.some((player) => player.id === selectedPlayerId)) {
      return;
    }

    const fallbackPlayer = playersWithProps[selectedIndex] ?? playersWithProps[0];
    if (fallbackPlayer && fallbackPlayer.id !== selectedPlayerId) {
      setSelectedPlayerId(fallbackPlayer.id);
    }
  }, [playersWithProps, selectedIndex, selectedPlayerId]);

  const handleTabChange = (newTab: string) => {
    setActiveTab(newTab);
    setCustomLineValue(null);
    if (!currentPlayer || !currentPlayer.props) return;

    const statKey = STAT_LABELS[newTab] || 'PTS';
    const hasProp = playerHasSportsbookPropForDate(
      currentPlayer,
      statKey,
      activeSportsbook,
      resolvedSelectedGameDate,
    );

    if (!hasProp) {
      // Find all players on the SAME TEAM as currentPlayer who HAVE the selected prop
      const teamPlayers = playersWithProps.filter(p => p.team === currentPlayer.team);
      const eligiblePlayers = teamPlayers.filter((p) => playerHasSportsbookPropForDate(
        p,
        statKey,
        activeSportsbook,
        resolvedSelectedGameDate,
      ));

      if (eligiblePlayers.length > 0) {
        // Sort eligible players by their season average for the requested stat, descending
        eligiblePlayers.sort((a, b) => {
          const statA = (a.stats && a.stats[statKey]) ? Number(a.stats[statKey]) : 0;
          const statB = (b.stats && b.stats[statKey]) ? Number(b.stats[statKey]) : 0;
          return statB - statA;
        });

        const bestPlayer = eligiblePlayers[0];
        selectPlayerForView(bestPlayer.id, resolvedSelectedGameDate);
      } else {
        // If NO ONE on the team has the prop, fall back to the old logic of finding a valid tab for the current player
        const firstValidTab = TAB_ORDER.find(tab => {
          const k = STAT_LABELS[tab];
          return playerHasSportsbookPropForDate(
            currentPlayer,
            k,
            activeSportsbook,
            resolvedSelectedGameDate,
          );
        });
        if (firstValidTab) {
          setActiveTab(firstValidTab);
        }
      }
    }
  };

  // ──────────────────────────────────────────────────────────────
  // Data fetching
  // USE_DB: true fetches from the server-side Vercel API, false (or unset)
  // falls back to master_feed.json. See utils/config.ts.
  // ──────────────────────────────────────────────────────────────
  const FULL_DB_POLL_MS = parsePollMs(import.meta.env.VITE_FULL_DB_POLL_MS, 60 * 60 * 1000);
  const HOT_DATA_POLL_MS = parsePollMs(import.meta.env.VITE_HOT_DATA_POLL_MS, 2 * 60 * 1000);
  // Prefetch is the expensive half: each one is a sequential, signed,
  // rate-limited player-detail request, and in DB mode a comp with no loaded
  // game log contributes no rows at all -- which is why the table could only
  // ever show 2-3 players' games however many candidates were ranked.
  //
  // So these scale with the panel, but are capped: filling a 16-row box exactly
  // would mean 16 round trips before the table is complete. The cap trades a
  // partially-filled table on a very tall screen for a page that loads.
  const SIMILAR_PREFETCH_CEILING = parsePositiveInt(import.meta.env.VITE_SIMILAR_PREFETCH_CEILING, 8);
  const SIMILAR_PREFETCH_PROP_LIMIT = parsePositiveInt(
    import.meta.env.VITE_SIMILAR_PREFETCH_PROP_LIMIT,
    Math.min(SIMILAR_PREFETCH_CEILING, Math.max(2, similarRowCapacity)),
  );
  const SIMILAR_PREFETCH_POSITION_LIMIT = parsePositiveInt(
    import.meta.env.VITE_SIMILAR_PREFETCH_POSITION_LIMIT,
    Math.min(SIMILAR_PREFETCH_CEILING, Math.max(3, similarRowCapacity)),
  );
  const [isPageVisible, setIsPageVisible] = useState<boolean>(() => isDocumentVisible());
  const lineMovementVersionRef = useRef('');
  const rawDataRef = useRef<Player[]>([]);
  const selectionAnchorRef = useRef<{ playerId: number | null; gameDate: string | null }>({
    playerId: null,
    gameDate: null,
  });
  const playerDetailRequestsRef = useRef(new Map<number, Promise<void>>());
  const archiveRequestsRef = useRef(new Map<string, Promise<void>>());
  const selectionRequestRef = useRef(0);
  const accessCacheRef = useRef(new Map<string, {
    archiveToken: string | null;
    expiresAt: number;
    playerToken: string;
  }>());

  useEffect(() => {
    rawDataRef.current = rawData;
  }, [rawData]);

  useEffect(() => {
    const counts: Partial<Record<SportsbookId, number>> = {};
    const addCount = (sportsbook: string, increment = 1) => {
      if (!SPORTSBOOK_FALLBACK_PRIORITY.includes(sportsbook as SportsbookId)) {
        return;
      }
      const key = sportsbook as SportsbookId;
      counts[key] = (counts[key] ?? 0) + increment;
    };

    for (const player of rawData ?? []) {
      Object.values(player.props_by_date ?? {}).forEach((sportsbookMap) => {
        Object.entries(sportsbookMap ?? {}).forEach(([sportsbook, dateMap]) => {
          addCount(sportsbook, Math.max(1, Object.keys(dateMap ?? {}).length));
        });
      });
    }

    Object.values(propsAvailabilityByDate ?? {}).forEach((statMap) => {
      Object.values(statMap ?? {}).forEach((sportsbookMap) => {
        Object.entries(sportsbookMap ?? {}).forEach(([sportsbook, dateMap]) => {
          addCount(sportsbook, Math.max(1, Object.keys(dateMap ?? {}).length));
        });
      });
    });

    const fallbackSportsbook = resolveBestSportsbook(counts, activeSportsbook);

    if (fallbackSportsbook && fallbackSportsbook !== activeSportsbook) {
      setActiveSportsbook(fallbackSportsbook);
    }
  }, [activeSportsbook, propsAvailabilityByDate, rawData]);

  useEffect(() => {
    selectionAnchorRef.current = {
      playerId: currentPlayer?.id ?? null,
      gameDate: resolvedSelectedGameDate ?? selectedGameDate ?? null,
    };
  }, [currentPlayer?.id, resolvedSelectedGameDate, selectedGameDate]);

  /** Reconstruct the Player[] shape from API rows. */
  function mergeFeedFromDB(
    players: any[],
    props: any[],
    nextGameStatusById: Record<string, { is_live: boolean; is_final: boolean }> = {},
  ): Player[] {
    const propsByDateMap = buildPropsByDateMap(props ?? []);

    return (players ?? []).map((p: any) => materializePlayerForGameDate({
      id: p.id,
      name: p.name,
      team: p.team,
      position: p.position,
      stats: p.stats ?? {},
      game_log: p.game_log ?? [],   // null until lazy-loaded
      props: {},
      props_by_date: propsByDateMap[p.id] ?? {},
      game_status_by_id: nextGameStatusById,
      historical_odds: {},                       // null until lazy-loaded on player select
      intraday_movements: [],
      detail_loaded: false,
      // Zone fields — null until lazy-loaded
      shooting_zones: null,
      assist_zones: null,
      opp_def_zones: null,
      opp_def_zones_positional: null,
      opp_assist_zones: null,
      opp_assist_zones_positional: null,
      shot_type_analysis: null,
      play_type_analysis: p.play_type_analysis ?? [],
    }, getDashboardDate()));
  }

  useEffect(() => {
    if (!USE_DB) return undefined;

    const handleVisibilityChange = () => {
      setIsPageVisible(isDocumentVisible());
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleVisibilityChange);
    };
  }, [USE_DB]);

  // 1. Base feed fetch
  useEffect(() => {
    if (USE_DB) {
      let cancelled = false;

      const fetchDbSnapshot = async (isInitial = false) => {
        try {
          if (!isInitial && !isDocumentVisible()) {
            return;
          }

          const [snapshot, edgeSnapshot] = await Promise.all([
            fetchDashboardBootstrap(activeSportsbook),
            fetchDashboardEdge().catch((error) => {
              console.error('[api] edge bootstrap error:', error);
              return null;
            }),
          ]);

          if (cancelled) return;

          const nextGameStatusById = buildGameStatusById(snapshot.gamesRows ?? []);
          const nextOpponentByTeamDate = buildSlateOpponentByTeamDate(snapshot.gamesRows ?? []);
          const nextTeamInjuryByTeamDate = buildTeamInjuryByTeamDate(snapshot.gamesRows ?? []);
          if (
            snapshot.effectiveSportsbook
            && snapshot.effectiveSportsbook !== activeSportsbook
          ) {
            setActiveSportsbook(snapshot.effectiveSportsbook);
          }
          const mergedFeed = mergeFeedFromDB(
            snapshot.playersRows ?? [],
            snapshot.propsRows ?? [],
            nextGameStatusById,
          );
          const availabilityMap = buildAvailabilityByDateMap(snapshot.availabilityRows ?? []);
          const nextSlateGames = sortGamesByTime(snapshot.gamesRows ?? []);
          const slateTeams = computeFeaturedSlateTeams(nextSlateGames, getDashboardDate());
          setCurrentSlateGames(nextSlateGames);
          setCurrentSlateTeams(slateTeams);
          setSlateOpponentByTeamDate((prev) => ({ ...prev, ...nextOpponentByTeamDate }));
          setTeamInjuryByTeamDate((prev) => mergeTeamInjuryByTeamDate(prev, nextTeamInjuryByTeamDate));
          setGameStatusById((prev) => ({ ...prev, ...nextGameStatusById }));
          setPropsAvailabilityByDate(prev => mergeAvailabilityMaps(prev, availabilityMap));

          const intradayMovements = isInitial ? flattenIntradayMovements(snapshot.lineRows ?? []) : null;
          if (isInitial) {
            lineMovementVersionRef.current = snapshot.lineVersion ?? '';
          }
          if (edgeSnapshot) {
            setEdgePayload(edgeSnapshot);
          } else if (isInitial) {
            setEdgePayload(null);
          }
          setDashboardUpdatedAt((current) => getLatestIsoTimestamp([
            current,
            getLatestUpdatedAtFromRows(snapshot.propsRows ?? []),
            edgeSnapshot?.generated_at ?? null,
          ]));
          if (isInitial) {
            setIsEdgeLoading(false);
          }

          const selectionAnchor = selectionAnchorRef.current;

          setRawData(prev => {
            const prevMap = new Map((prev ?? []).map(p => [String(p.id), p]));
            const nextRawData = mergedFeed.map(p => {
              const existing = prevMap.get(String(p.id));
              return {
                ...p,
                ...existing,
                id: p.id,
                name: p.name,
                team: p.team,
                position: p.position,
                stats: p.stats,
                props: p.props,
                props_by_date: mergePropsByDateMaps(existing?.props_by_date, p.props_by_date),
                game_status_by_id: {
                  ...(existing?.game_status_by_id ?? {}),
                  ...nextGameStatusById,
                },
                play_type_analysis: existing?.play_type_analysis ?? p.play_type_analysis ?? [],
                intraday_movements: intradayMovements ?? existing?.intraday_movements ?? [],
                detail_loaded: existing?.detail_loaded ?? p.detail_loaded ?? false,
              };
            });

            const nextPlayersWithProps = nextRawData.filter(playerHasAnyProp);
            if (!nextPlayersWithProps.length) {
              setSelectedIndex(0);
              setSelectedPlayerId(null);
              return nextRawData;
            }

            const anchoredIndex = selectionAnchor.playerId != null
              ? nextPlayersWithProps.findIndex((player) => player.id === selectionAnchor.playerId)
              : -1;

            if (anchoredIndex >= 0) {
              setSelectedIndex(anchoredIndex);
              setSelectedPlayerId(nextPlayersWithProps[anchoredIndex].id);
            } else {
              if (selectionAnchor.gameDate) {
                setSelectedGameDate(null);
              }
              const nextIndex = selectedPlayerId != null
                ? nextPlayersWithProps.findIndex((player) => player.id === selectedPlayerId)
                : -1;
              const resolvedIndex = nextIndex >= 0
                ? nextIndex
                : (selectedIndex < nextPlayersWithProps.length ? selectedIndex : 0);
              setSelectedIndex(resolvedIndex);
              setSelectedPlayerId(nextPlayersWithProps[resolvedIndex].id);
            }

            return nextRawData;
          });

          if (isInitial) {
            setLoading(false);
            setLoadError(false);
          }
        } catch (err) {
          if (cancelled) return;
          console.error('Supabase fetch failed:', err);
          if (isInitial) {
            setLoading(false);
            setIsEdgeLoading(false);
            setLoadError(true);
          }
        }
      };

      void fetchDbSnapshot(true);
      const intervalId = window.setInterval(() => fetchDbSnapshot(false), FULL_DB_POLL_MS);
      return () => {
        cancelled = true;
        window.clearInterval(intervalId);
      };
    } else {
      // ── JSON fallback (original behavior, unchanged) ──
      Promise.all([
        fetchApiJson<Player[]>('/data/current/master_feed.json'),
        fetchApiJson<Record<string, any>>('/data/archive/historical_odds.json').catch(() => ({})),
        fetchApiJson<{ snapshots?: any[] }>('/data/current/line_movements_today.json').catch(() => ({ snapshots: [] })),
        fetchApiJson<any[]>('/data/current/nba_dashboard_games.json').catch(() => ([])),
        fetchApiJson<{ games?: any[] }>('/data/current/nba_injury_report.json').catch(() => ({ games: [] })),
        fetchApiJson<EdgeScorePayload>('/data/current/edge_scores_top15.json').catch(() => null),
      ])
        .then(([masterFeed, historicalOdds, lineMovements, games, injuryReport, edgeSnapshot]) => {
          const today = getDashboardDate();
          const nextGames = Array.isArray(games) ? games : [];
          const nextGameStatusById = buildGameStatusById(Array.isArray(games) ? games : []);
          const slateTeams = computeFeaturedSlateTeams(nextGames, today);
          setCurrentSlateGames(sortGamesByTime(nextGames));
          setCurrentSlateTeams(slateTeams);
          setSlateOpponentByTeamDate(buildSlateOpponentByTeamDate(nextGames));
          setTeamInjuryByTeamDate(buildTeamInjuryByTeamDate(injuryReport?.games ?? []));
          setGameStatusById(nextGameStatusById);
          const enhancedFeed = (Array.isArray(masterFeed) ? masterFeed : []).map((player: Player) => ({
            ...materializePlayerForGameDate({
              ...player,
              game_status_by_id: nextGameStatusById,
            }, getDashboardDate()),
            game_status_by_id: nextGameStatusById,
            historical_odds: historicalOdds,
            intraday_movements: lineMovements?.snapshots || [],
            detail_loaded: true,
          }));
          setRawData(enhancedFeed);
          setEdgePayload(edgeSnapshot);
          setDashboardUpdatedAt(getLatestIsoTimestamp([
            edgeSnapshot?.generated_at ?? null,
          ]));
          setIsEdgeLoading(false);
          setLoading(false);
          setLoadError(false);
        })
        .catch(err => {
          console.error('Failed to load data:', err);
          setIsEdgeLoading(false);
          setLoading(false);
          setLoadError(true);
        });
    }
  }, [USE_DB, FULL_DB_POLL_MS, activeSportsbook, retryTick]);

  // 1b. Hot refresh for live lines + history metadata
  useEffect(() => {
    if (!USE_DB || !isPageVisible || loading) return undefined;

    let cancelled = false;

    const fetchHotSnapshot = async () => {
      try {
        if (!isPageVisible) {
          return;
        }

        const [hotSnapshot, edgeSnapshot] = await Promise.all([
          fetchDashboardHot(
            resolvedSelectedGameDate ?? selectedGameDate,
            lineMovementVersionRef.current,
            activeSportsbook,
          ),
          fetchDashboardEdge().catch((error) => {
            console.error('[api] edge hot refresh error:', error);
            return null;
          }),
        ]);

        if (cancelled) return;

        if ((hotSnapshot.propsRows ?? []).length > 0) {
          setRawData(prev => mergePropsIntoPlayers(prev, hotSnapshot.propsRows ?? []));
        }

        if (
          hotSnapshot.effectiveSportsbook
          && hotSnapshot.effectiveSportsbook !== activeSportsbook
        ) {
          setActiveSportsbook(hotSnapshot.effectiveSportsbook);
        }

        if ((hotSnapshot.availabilityRows ?? []).length > 0) {
          const availabilityMap = buildAvailabilityByDateMap(hotSnapshot.availabilityRows ?? []);
          setPropsAvailabilityByDate(prev => mergeAvailabilityMaps(prev, availabilityMap));
        }

        if ((hotSnapshot.gamesRows ?? []).length > 0) {
          setCurrentSlateGames((prev) => mergeGamesById(prev, hotSnapshot.gamesRows ?? []));
          const nextGameStatusById = buildGameStatusById(hotSnapshot.gamesRows ?? []);
          const nextOpponentByTeamDate = buildSlateOpponentByTeamDate(hotSnapshot.gamesRows ?? []);
          const nextTeamInjuryByTeamDate = buildTeamInjuryByTeamDate(hotSnapshot.gamesRows ?? []);
          setGameStatusById((prev) => ({ ...prev, ...nextGameStatusById }));
          setSlateOpponentByTeamDate((prev) => ({ ...prev, ...nextOpponentByTeamDate }));
          setTeamInjuryByTeamDate((prev) => mergeTeamInjuryByTeamDate(prev, nextTeamInjuryByTeamDate));
          setRawData(prev => prev.map((player) => ({
            ...player,
            game_status_by_id: {
              ...(player.game_status_by_id ?? {}),
              ...nextGameStatusById,
            },
          })));
        }

        if (!Object.prototype.hasOwnProperty.call(hotSnapshot, 'lineRows')) {
          return;
        }

        lineMovementVersionRef.current = hotSnapshot.lineVersion ?? '';
        const intradayMovements = flattenIntradayMovements(hotSnapshot.lineRows ?? []);
        setRawData(prev => prev.map((player) => ({
          ...player,
          intraday_movements: intradayMovements,
        })));
        if (edgeSnapshot) {
          setEdgePayload(edgeSnapshot);
        }
        setDashboardUpdatedAt((current) => getLatestIsoTimestamp([
          current,
          getLatestUpdatedAtFromRows(hotSnapshot.propsRows ?? []),
          edgeSnapshot?.generated_at ?? null,
        ]));
      } catch (err) {
        if (!cancelled) {
          console.error('Supabase hot refresh failed:', err);
        }
      }
    };

    void fetchHotSnapshot();
    const intervalId = window.setInterval(() => fetchHotSnapshot(), HOT_DATA_POLL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [USE_DB, HOT_DATA_POLL_MS, isPageVisible, loading, resolvedSelectedGameDate, selectedGameDate, activeSportsbook]);


  const [isInitialized, setIsInitialized] = useState(false);

  const ensurePlayerAccess = async (playerId: number, archiveSeason?: string | null) => {
    const cacheKey = `${playerId}:${archiveSeason ?? ''}`;
    const cached = accessCacheRef.current.get(cacheKey);

    if (cached && cached.expiresAt > Date.now() + 15_000) {
      return cached;
    }

    const access = await fetchDashboardAccess(playerId, archiveSeason);
    accessCacheRef.current.set(cacheKey, access);
    return access;
  };

  // A token can be rejected while still looking valid by the clock: this cache keys on
  // player and season, not on the signing secret, so rotating API_SIGNING_SECRET
  // invalidates every outstanding token server-side while the cache keeps serving them.
  // Without a retry the detail panel opens empty -- the rejection is only console.error'd
  // -- and stays that way until the entry expires, up to the 10-minute TTL. Drop the
  // entry and mint once more. Scoped to 403 so a real outage is not retried into a
  // double load.
  const withPlayerAccess = async <T,>(
    playerId: number,
    archiveSeason: string | null,
    run: (access: { archiveToken: string | null; expiresAt: number; playerToken: string }) => Promise<T>,
  ): Promise<T> => {
    try {
      return await run(await ensurePlayerAccess(playerId, archiveSeason));
    } catch (error) {
      const isForbidden = error instanceof Error && error.message.includes('[network] 403');
      if (!isForbidden) {
        throw error;
      }

      accessCacheRef.current.delete(`${playerId}:${archiveSeason ?? ''}`);
      return run(await ensurePlayerAccess(playerId, archiveSeason));
    }
  };

  const ensurePlayerDetailLoaded = async (playerId: number) => {
    const cachedPlayer = rawDataRef.current.find((player) => player.id === playerId);
    if (hasLoadedPlayerDetail(cachedPlayer)) {
      return;
    }

    const existingRequest = playerDetailRequestsRef.current.get(playerId);
    if (existingRequest) {
      return existingRequest;
    }

    const request = withPlayerAccess(playerId, null, (access) => fetchDashboardPlayer(access.playerToken))
      .then(({ detail, historicalOddsRows, priorSeason }) => {
        const historicalOddsMap = buildHistoricalOddsMap(playerId, historicalOddsRows);

        setRawData(prev => prev.map((player) => (
          player.id === playerId
            ? {
              ...player,
              ...detail,
              historical_odds: historicalOddsMap,
              prior_season: priorSeason ?? null,
              detail_loaded: true,
            }
            : player
        )));
      })
      .finally(() => {
        playerDetailRequestsRef.current.delete(playerId);
      });

    playerDetailRequestsRef.current.set(playerId, request);
    return request;
  };

  const ensureArchiveLoaded = async (playerId: number, season: string) => {
    // Keyed by player AND season: with more than one archive season available,
    // caching on player alone would serve 24/25 logs after switching to 25/26.
    const cacheKey = `${playerId}:${season}`;
    if (archiveGameLogs[cacheKey]) {
      return;
    }

    const existingRequest = archiveRequestsRef.current.get(cacheKey);
    if (existingRequest) {
      return existingRequest;
    }

    const request = withPlayerAccess(playerId, season, (access) => {
      if (!access.archiveToken) {
        throw new Error('Missing archive access token.');
      }

      return fetchDashboardArchive(access.archiveToken);
    })
      .then(({ gameLog, injuryReportsByDate, injuryCoverage }) => {
        setArchiveGameLogs(prev => ({
          ...prev,
          [cacheKey]: gameLog || []
        }));
        setArchiveInjuryReports(prev => ({
          ...prev,
          [cacheKey]: injuryReportsByDate || {}
        }));
        setArchiveInjuryCoverage(prev => ({
          ...prev,
          [cacheKey]: injuryCoverage ?? null
        }));
      })
      .finally(() => {
        archiveRequestsRef.current.delete(cacheKey);
      });

    archiveRequestsRef.current.set(cacheKey, request);
    return request;
  };

  const preparePlayerForSelection = async (playerId: number, season?: string | null) => {
    await ensurePlayerDetailLoaded(playerId);
    if (season) {
      await ensureArchiveLoaded(playerId, season);
    }
  };

  const selectPlayerForView = (id: number, gameDate?: string | null) => {
    const index = playersWithProps.findIndex((player) => player.id === id);
    if (index === -1) {
      return;
    }

    const nextGameDate = gameDate ?? null;
    if (currentPlayer?.id === id && resolvedSelectedGameDate === nextGameDate) {
      selectionRequestRef.current += 1;
      setPendingSelection(null);
      setCustomLineValue(null);
      return;
    }

    const nextPlayer = playersWithProps[index];

    // The sidebar lists a game on whichever book posted its lines, which may not be
    // the active one. Follow that book on selection so the toggle keeps matching the
    // numbers on screen rather than reading DK while the panel prices off FanDuel.
    const selectionSportsbooks = getKnownSportsbooksForDate(
      nextPlayer,
      propsAvailabilityByDate,
      activeStatKey,
      nextGameDate,
    );
    if (selectionSportsbooks.length && !selectionSportsbooks.includes(activeSportsbook)) {
      const nextSportsbook = resolveBestSportsbook(
        Object.fromEntries(selectionSportsbooks.map((sportsbook) => [sportsbook, 1])),
        activeSportsbook,
      );
      if (nextSportsbook && nextSportsbook !== activeSportsbook) {
        setActiveSportsbook(nextSportsbook);
      }
    }

    const shouldPreloadArchive = USE_DB && isArchiveSeason(activeSeason);
    const needsDetailLoad = USE_DB && !hasLoadedPlayerDetail(nextPlayer);
    const needsArchiveLoad = shouldPreloadArchive
      && !archiveGameLogs[`${id}:${archiveSeasonKey(activeSeason)}`];
    const requestId = selectionRequestRef.current + 1;
    selectionRequestRef.current = requestId;

    setSelectedIndex(index);
    setSelectedPlayerId(id);
    setSelectedGameDate(nextGameDate);
    setCustomLineValue(null);
    setSelectedTeammateFilter(null);

    if (!needsDetailLoad && !needsArchiveLoad) {
      setPendingSelection(null);
      return;
    }

    setPendingSelection({
      id,
      gameDate: nextGameDate,
      name: nextPlayer.name,
      requestId,
    });

    void preparePlayerForSelection(id, shouldPreloadArchive ? archiveSeasonKey(activeSeason) : null)
      .then(() => {
        if (selectionRequestRef.current === requestId) {
          setPendingSelection((current) => (
            current?.requestId === requestId ? null : current
          ));
        }
      })
      .catch((error) => {
        console.error('[api] preselect player load error:', error);
        if (selectionRequestRef.current === requestId) {
          setPendingSelection((current) => (
            current?.requestId === requestId ? null : current
          ));
        }
      });
  };

  const handleSelectEdgeRecommendation = (recommendation: EdgeScoreRecommendation) => {
    const nextTab = EDGE_STAT_TO_TAB[recommendation.stat_type];

    if (nextTab) {
      setActiveTab(nextTab);
    }

    if (
      recommendation.sportsbook === 'dk'
      || recommendation.sportsbook === 'fd'
      || recommendation.sportsbook === 'pp'
    ) {
      setActiveSportsbook(recommendation.sportsbook);
    }

    setCustomLineValue(null);
    setIsEdgeBoardOpen(false);
    selectPlayerForView(recommendation.player_id, recommendation.game_date ?? null);
  };

  // 2. Archive fetching when season filter changes
  useEffect(() => {
    if (!currentPlayer) return;
    const playerId = currentPlayer.id;

    // 'All' needs every archive season loaded, not just the one activeSeason
    // would otherwise resolve to -- archiveSeasonKey('All') is null.
    if (activeSeason === ALL_SEASONS_LABEL) {
      const missingKeys = Object.values(ARCHIVE_SEASONS).filter(
        (key) => !archiveGameLogs[`${playerId}:${key}`],
      );
      if (!missingKeys.length) return;

      setIsLoadingArchive(true);
      if (USE_DB) {
        Promise.all(missingKeys.map((key) => ensureArchiveLoaded(playerId, key)))
          .catch((error) => {
            console.error('[api] archive error:', error);
          })
          .finally(() => {
            setIsLoadingArchive(false);
          });
      } else {
        setIsLoadingArchive(false);
      }
      return;
    }

    // Any archive season (not just 24/25) whose logs we have not fetched yet.
    const seasonKey = archiveSeasonKey(activeSeason);
    if (seasonKey && !archiveGameLogs[`${playerId}:${seasonKey}`]) {
      setIsLoadingArchive(true);

      if (USE_DB) {
        ensureArchiveLoaded(playerId, seasonKey)
          .catch((error) => {
            console.error('[api] archive error:', error);
          })
          .finally(() => {
            setIsLoadingArchive(false);
          });
      } else {
        // Fallback logic could go here if `USE_DB` goes false,
        // but since we are exclusively doing DB limits, we'll keep it empty.
        setIsLoadingArchive(false);
      }
    }
  }, [activeSeason, currentPlayer, archiveGameLogs, USE_DB]);

  const displayPlayer = useMemo(() => {
    if (!currentPlayer) return null;
    const materializedPlayer = materializePlayerForGameDate(currentPlayer, resolvedSelectedGameDate);

    if (activeSeason === ALL_SEASONS_LABEL) {
      // Same shape as the single-archive-season branch below, just concatenated
      // across every season: live first (newest), then each archive season in
      // SEASON_FILTER_OPTIONS order -- each log is already newest-first on its
      // own, same assumption buildLiveSeasonLog's live+prior concat relies on.
      const liveTagged = tagGamesWithSeason(
        (materializedPlayer.game_log ?? []).filter((game: any) => (
          isGameDateInSeason(game?.GAME_DATE, LIVE_SEASON)
        )),
        LIVE_SEASON,
      );
      const archiveTagged = Object.entries(ARCHIVE_SEASONS).map(([label, key]) => (
        tagGamesWithSeason(archiveGameLogs[`${currentPlayer.id}:${key}`] || [], label)
      ));
      const mergedLog = [liveTagged, ...archiveTagged].flat();

      return {
        ...materializedPlayer,
        game_log: mergedLog,
        // Averages must come from the games on screen, not the live row alone.
        stats: buildArchiveSeasonStats(materializedPlayer.stats, mergedLog),
      } as Player;
    }

    const seasonKey = archiveSeasonKey(activeSeason);
    if (seasonKey) {
      const archiveLog = archiveGameLogs[`${currentPlayer.id}:${seasonKey}`] || [];
      return {
        ...materializedPlayer,
        game_log: archiveLog,
        // Averages must come from the season on screen, not the live row.
        stats: buildArchiveSeasonStats(materializedPlayer.stats, archiveLog),
      } as Player;
    }

    // Live season: drop last season's residue.
    //
    // players.stats and players.game_log are upserted from the current season's
    // stats CSV and never deleted, so a player who has not appeared in a scrape
    // for the new season keeps last season's row verbatim. That is how a 26/27
    // view came to show games played in April and a season average with no games
    // behind it. Games outside the live season are filtered out, and once nothing
    // is left the averages go with them -- an empty stats object makes the header
    // render a dash instead of a number that has nothing supporting it.
    const liveLog = (materializedPlayer.game_log ?? []).filter((game: any) => (
      isGameDateInSeason(game?.GAME_DATE, LIVE_SEASON)
    ));

    // Top the window up from last season while this one is too short to fill it.
    const { log, pool, priorSeasonLabel } = buildLiveSeasonLog(
      liveLog,
      materializedPlayer.prior_season,
    );

    return {
      ...materializedPlayer,
      game_log: log,
      // The window's own averages still come from the live row when there are
      // live games behind them; an empty stats object makes the header print a
      // dash rather than a number nothing supports.
      stats: liveLog.length ? materializedPlayer.stats : {},
      [LIVE_BLEND_POOL_KEY]: pool,
      [LIVE_BLEND_LABEL_KEY]: priorSeasonLabel,
    } as Player;
  }, [currentPlayer, resolvedSelectedGameDate, activeSeason, archiveGameLogs]);
  const displayPlayerOpponent = useMemo(() => (
    resolveSlateOpponent(displayPlayer, resolvedSelectedGameDate, slateOpponentByTeamDate)
  ), [displayPlayer, resolvedSelectedGameDate, slateOpponentByTeamDate]);
  // The four season-aggregate panels each carry their own season, plus Similar
  // Players, which has the control but not yet the data behind it.
  const { panelSeasons, setPanelSeason } = usePanelSeasons(PANEL_IDS, displayPlayer?.id ?? null);
  const { getSplits } = useSeasonSplits(
    displayPlayer?.id ?? null,
    displayPlayerOpponent,
    Object.values(panelSeasons),
  );
  const shootingPanel = getSplits(panelSeasons.shooting);
  const assistPanel = getSplits(panelSeasons.assists);
  const shotTypePanel = getSplits(panelSeasons.shotType);
  const playTypePanel = getSplits(panelSeasons.playType);

  const displayPlayerAvailability = useMemo(() => {
    if (!displayPlayer) {
      return {};
    }

    return propsAvailabilityByDate[displayPlayer.id] ?? {};
  }, [displayPlayer, propsAvailabilityByDate]);
  const maxAvailableHistoricalGames = displayPlayer?.game_log?.length ?? 0;
  const defaultFilterGameCount = maxAvailableHistoricalGames > 0
    ? Math.min(19, maxAvailableHistoricalGames)
    : 19;
  const defaultHistoricalGameCount = maxAvailableHistoricalGames > 0
    ? Math.min(29, maxAvailableHistoricalGames)
    : 29;
  const effectiveFilterGameCount = maxAvailableHistoricalGames > 0
    ? Math.min(filterGameCount, maxAvailableHistoricalGames)
    : filterGameCount;
  const appliedHistoricalGameCount = isFiltersOpen
    ? effectiveFilterGameCount
    : defaultHistoricalGameCount;

  /**
   * Baseline for the header's +/-, used only while the chart is blended.
   *
   * Null in every other case, which leaves the existing comparison against the
   * live season average exactly as it was: once the live season can fill the
   * window on its own, "vs season average" is both available and the right
   * question again.
   */
  const preWindowAverages = useMemo(() => {
    if (!displayPlayer || !displayPlayer[LIVE_BLEND_LABEL_KEY]) {
      return null;
    }
    return buildPreWindowAverages(
      displayPlayer[LIVE_BLEND_POOL_KEY] ?? [],
      appliedHistoricalGameCount,
      displayPlayer.prior_season?.olderTotals,
    );
  }, [displayPlayer, appliedHistoricalGameCount]);
  // The game an archive season's injury panel is "about": the player's most
  // recent appearance that season. The archive log is stored newest-first, so
  // that is simply the head. It is surfaced in the UI rather than used silently,
  // because resolvedSelectedGameDate cannot serve this role -- it is derived
  // from LIVE props dates, so for a past season it pointed at today, which is
  // how this panel used to show tonight's report next to last season's games.
  const archiveContextGameDate = useMemo(() => {
    const seasonKey = archiveSeasonKey(activeSeason);
    if (!seasonKey || !displayPlayer?.id) {
      return null;
    }

    const log = archiveGameLogs[`${displayPlayer.id}:${seasonKey}`];
    if (!Array.isArray(log) || !log.length) {
      return null;
    }

    const dates = log
      .map((game: any) => String(game?.GAME_DATE ?? '').slice(0, 10))
      .filter(Boolean)
      .sort();

    return dates.length ? dates[dates.length - 1] : null;
  }, [activeSeason, displayPlayer?.id, archiveGameLogs]);

  const archiveInjuryContext = useMemo(() => {
    const seasonKey = archiveSeasonKey(activeSeason);
    if (!seasonKey || !displayPlayer?.id) {
      return null;
    }

    const cacheKey = `${displayPlayer.id}:${seasonKey}`;
    return {
      gameDate: archiveContextGameDate,
      coverage: archiveInjuryCoverage[cacheKey] ?? null,
      loaded: Object.prototype.hasOwnProperty.call(archiveInjuryReports, cacheKey),
    };
  }, [
    activeSeason,
    displayPlayer?.id,
    archiveContextGameDate,
    archiveInjuryCoverage,
    archiveInjuryReports,
  ]);

  const displayTeamInjuryReport = useMemo(() => {
    if (!displayPlayer?.team) {
      return null;
    }

    // Archive seasons read the real report that was captured for that game date.
    // Never fall through to the live-slate lookup below: that is what used to
    // serve tonight's injuries for a game played last season.
    const seasonKey = archiveSeasonKey(activeSeason);
    if (seasonKey) {
      if (!archiveContextGameDate) {
        return null;
      }
      const reports = archiveInjuryReports[`${displayPlayer.id}:${seasonKey}`] ?? {};
      return reports[archiveContextGameDate] ?? null;
    }

    const gameDate = resolvedSelectedGameDate ?? displayPlayer.active_game_date ?? getDashboardDate();
    return teamInjuryByTeamDate[`${gameDate}:${displayPlayer.team}`] ?? null;
  }, [
    displayPlayer,
    resolvedSelectedGameDate,
    teamInjuryByTeamDate,
    activeSeason,
    archiveContextGameDate,
    archiveInjuryReports,
  ]);
  const displayTeammateInjuryCards = useMemo(() => (
    buildTeammateInjuryCards(
      displayPlayer,
      // For an archive season the live roster is the wrong set of names -- those
      // are this season's teammates. Passing none leaves only the players the
      // official report actually listed that night, which is the real roster
      // context for that game. Deriving full historical rosters would need the
      // batch archive fetch path that SimilarPlayers is also waiting on.
      isArchiveSeason(activeSeason) ? [] : rawData,
      displayTeamInjuryReport,
      activeStatKey,
      effectiveFilterGameCount,
      activeSeason,
    )
  ), [
    displayPlayer,
    rawData,
    displayTeamInjuryReport,
    activeStatKey,
    effectiveFilterGameCount,
    activeSeason,
  ]);

  const displayActiveTeammateFilter = useMemo<ActiveTeammateFilter | null>(() => {
    if (!selectedTeammateFilter) {
      return null;
    }

    const card = displayTeammateInjuryCards.find((teammate) => (
      teammateSelectionMatches(selectedTeammateFilter, teammate)
    ));

    if (!card) {
      return null;
    }

    return {
      playerId: card.playerId,
      playerName: card.playerName,
      displayName: card.displayName,
      currentStatus: card.currentStatus,
      mode: selectedTeammateFilter.mode,
      activeGameIds: card.activeGameIds,
      isImpactLoading: card.isImpactLoading,
    };
  }, [displayTeammateInjuryCards, selectedTeammateFilter]);

  const handlePreviewTeammateToggle = useCallback((teammate: TeammateInjuryCard) => {
    setSelectedTeammateFilter((current) => {
      if (!teammateSelectionMatches(current, teammate)) {
        return {
          playerId: teammate.playerId,
          playerName: teammate.playerName,
          mode: teammate.defaultFilterMode,
        };
      }

      if (current?.mode !== teammate.defaultFilterMode) {
        return null;
      }

      return {
        playerId: teammate.playerId,
        playerName: teammate.playerName,
        mode: current?.mode === 'with' ? 'without' : 'with',
      };
    });
  }, []);

  const handleTeammateModeSelect = useCallback((
    teammate: TeammateInjuryCard,
    mode: TeammateFilterMode,
  ) => {
    setSelectedTeammateFilter((current) => {
      if (teammateSelectionMatches(current, teammate) && current?.mode === mode) {
        return null;
      }

      return {
        playerId: teammate.playerId,
        playerName: teammate.playerName,
        mode,
      };
    });
  }, []);

  useEffect(() => {
    setSelectedTeammateFilter(null);
  }, [displayPlayer?.id, displayPlayer?.team, resolvedSelectedGameDate, activeSeason]);

  const activeEdgeRecommendationKey = useMemo(() => {
    if (!displayPlayer || !edgePayload?.recommendations?.length) {
      return null;
    }

    const currentGameDate = resolvedSelectedGameDate ?? null;

    return edgePayload.recommendations.find((recommendation) => (
      recommendation.player_id === displayPlayer.id
      && recommendation.stat_type === activeStatKey
      && recommendation.sportsbook === activeSportsbook
      && (recommendation.game_date ?? null) === currentGameDate
    ))?.recommendation_key ?? null;
  }, [
    displayPlayer,
    edgePayload,
    resolvedSelectedGameDate,
    activeStatKey,
    activeSportsbook,
  ]);
  const edgeBoardSummary = useMemo(() => {
    const leader = edgePayload?.recommendations?.[0] ?? null;

    return {
      recommendationCount: edgePayload?.recommendations?.length ?? 0,
      changeCount: Number(edgePayload?.notification?.change_count ?? 0),
      leaderLabel: leader ? `${leader.player_name} ${leader.pick_label} ${leader.line.toFixed(1)}` : null,
      updatedAt: formatEdgeSummaryTime(edgePayload?.generated_at),
    };
  }, [edgePayload]);

  useEffect(() => {
    if (!USE_DB || !displayPlayer || !activeStatKey) {
      return undefined;
    }

    let cancelled = false;

    const loadBookPreview = async () => {
      try {
        const preview = await fetchDashboardBookPreview(
          displayPlayer.id,
          activeStatKey,
          resolvedSelectedGameDate,
        );

        if (cancelled || !(preview.propsRows ?? []).length) {
          return;
        }

        setRawData((prev) => mergePropsIntoPlayers(prev, preview.propsRows ?? []));
        const availabilityMap = buildAvailabilityByDateMap(preview.propsRows ?? []);
        setPropsAvailabilityByDate((prev) => mergeAvailabilityMaps(prev, availabilityMap));
      } catch (error) {
        if (!cancelled) {
          console.error('[api] sportsbook preview error:', error);
        }
      }
    };

    void loadBookPreview();

    return () => {
      cancelled = true;
    };
  }, [USE_DB, displayPlayer?.id, activeStatKey, resolvedSelectedGameDate]);
  const isSelectionPending = Boolean(pendingSelection);
  // The opponent is part of the key because comp RANKING now depends on it:
  // comps who have already faced tonight's opponent are ranked first, so a
  // change of opponent invalidates the candidate list, not just the rows.
  /**
   * How many comps to rank. Ranking is cheap -- ~7ms for the whole league --
   * so this runs a little past what the panel can show: under the opponent
   * filter a comp contributes roughly one row, and some contribute none, so a
   * surplus is what actually fills the table. buildSimilarPlayersDataset trims
   * to the rows that fit regardless.
   */
  const similarCandidateLimit = Math.max(12, Math.min(32, similarRowCapacity + 6));

  // Capacity is in the key because the candidate list depends on it now.
  const similarRankingKey = `${displayPlayer?.id ?? 'none'}:${activeSeason}:${activeTab}:${activeSportsbook}:${resolvedSelectedGameDate ?? ''}:${displayPlayerOpponent ?? ''}:${similarCandidateLimit}`;
  const areSimilarCandidatesCurrent = similarCandidatesKey === similarRankingKey;
  const readySimilarCandidatesByProp = areSimilarCandidatesCurrent ? similarCandidatesByProp : [];
  const readySimilarCandidatesByPosition = areSimilarCandidatesCurrent ? similarCandidatesByPosition : [];
  const shouldShowSimilarLoading = activeSeason === LIVE_SEASON
    && Boolean(displayPlayer)
    && (!areSimilarCandidatesCurrent || isSimilarCandidatesLoading);

  // The user hasn't picked a custom game count yet for this player/season, so
  // keep tracking the default as the archive game log finishes loading (it
  // can briefly report a partial length, e.g. 1, before the full log lands).
  useEffect(() => {
    hasManualFilterGameCountRef.current = false;
  }, [activeSeason, displayPlayer?.id]);

  useEffect(() => {
    if (!isFiltersOpen) {
      setFilterGameCount(defaultFilterGameCount);
      return;
    }

    if (!hasManualFilterGameCountRef.current) {
      if (filterGameCount !== defaultFilterGameCount) {
        setFilterGameCount(defaultFilterGameCount);
      }
      return;
    }

    if (maxAvailableHistoricalGames > 0 && filterGameCount > maxAvailableHistoricalGames) {
      setFilterGameCount(maxAvailableHistoricalGames);
    }
  }, [isFiltersOpen, defaultFilterGameCount, filterGameCount, maxAvailableHistoricalGames]);

  // 3. Smart Default Selection (Run once on data load)
  useEffect(() => {
    if (playersWithProps.length > 0 && !isInitialized) {
      const eligiblePlayers = currentSlateTeams.length > 0
        ? playersWithProps.filter(p => currentSlateTeams.includes(p.team))
        : playersWithProps;

      const pool = eligiblePlayers.length > 0 ? eligiblePlayers : playersWithProps;
      let bestIndex = 0;
      let maxPts = -1;

      pool.forEach((p) => {
        const pts = (p.stats && p.stats.PTS) ? Number(p.stats.PTS) : 0;
        if (pts > maxPts) {
          maxPts = pts;
          bestIndex = playersWithProps.findIndex(candidate => candidate.id === p.id);
        }
      });

      setSelectedIndex(bestIndex);
      setSelectedPlayerId(playersWithProps[bestIndex]?.id ?? null);
      setIsInitialized(true);
    }
  }, [playersWithProps, currentSlateTeams, isInitialized]);

  // 4. Lazy-load heavy JSONB + historical odds when player changes (DB mode only)
  useEffect(() => {
    if (!USE_DB || !currentPlayer) return;
    const playerId = currentPlayer.id;
    if (hasLoadedPlayerDetail(currentPlayer)) {
      return;
    }

    ensurePlayerDetailLoaded(playerId)
      .catch((error) => {
        console.error('[api] player detail error:', error);
      });
  }, [selectedPlayerId, USE_DB, currentPlayer]);

  useEffect(() => {
    if (
      !USE_DB
      || !isFiltersOpen
      || activeSeason !== LIVE_SEASON
      || !displayPlayer?.team
      || !rawDataRef.current.length
    ) {
      return undefined;
    }

    const teammateIds = rawDataRef.current
      .filter((player) => (
        player.team === displayPlayer.team
        && player.id !== displayPlayer.id
        && !hasLoadedPlayerDetail(player)
      ))
      .map((player) => player.id);

    if (!teammateIds.length) {
      return undefined;
    }

    let cancelled = false;

    const loadTeammateDetails = async () => {
      for (const teammateId of teammateIds) {
        if (cancelled) {
          return;
        }

        try {
          await ensurePlayerDetailLoaded(teammateId);
        } catch (error) {
          if (!cancelled) {
            console.error('[api] teammate detail error:', error);
          }
        }
      }
    };

    const timeoutId = window.setTimeout(() => {
      void loadTeammateDetails();
    }, 120);

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [USE_DB, isFiltersOpen, activeSeason, displayPlayer?.id, displayPlayer?.team]);

  useEffect(() => {
    let cancelled = false;

    if (activeSeason !== LIVE_SEASON || !displayPlayer) {
      setSimilarCandidatesByProp([]);
      setSimilarCandidatesByPosition([]);
      setSimilarCandidatesKey('');
      setIsSimilarCandidatesLoading(false);
      return undefined;
    }

    setIsSimilarCandidatesLoading(true);
    setSimilarCandidatesByProp([]);
    setSimilarCandidatesByPosition([]);

    let timeoutId = 0;
    const frameId = window.requestAnimationFrame(() => {
      timeoutId = window.setTimeout(() => {
        const loadSimilarCandidates = async () => {
          try {
            const payload = USE_DB
              ? await fetchDashboardSimilar(
                displayPlayer.id,
                activeTab,
                activeSportsbook,
                resolvedSelectedGameDate,
                displayPlayerOpponent,
                similarCandidateLimit,
              )
              : rankSimilarPlayersBothModes({
                player: displayPlayer,
                players: playersWithProps,
                activeTab,
                activeSportsbook,
                selectedGameDate: resolvedSelectedGameDate,
                targetOpponent: displayPlayerOpponent,
                limit: similarCandidateLimit,
              });

            if (cancelled) {
              return;
            }

            startTransition(() => {
              setSimilarCandidatesByProp(payload.similarCandidatesByProp);
              setSimilarCandidatesByPosition(payload.similarCandidatesByPosition);
              setSimilarCandidatesKey(similarRankingKey);
              setIsSimilarCandidatesLoading(false);
            });
          } catch (error) {
            if (!cancelled) {
              console.error('[api] similar players error:', error);
              startTransition(() => {
                setSimilarCandidatesByProp([]);
                setSimilarCandidatesByPosition([]);
                setSimilarCandidatesKey(similarRankingKey);
                setIsSimilarCandidatesLoading(false);
              });
            }
          }
        };

        void loadSimilarCandidates();
      }, 0);
    });

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(frameId);
      window.clearTimeout(timeoutId);
    };
  }, [similarRankingKey]);

  useEffect(() => {
    const similarPrefetchIds = Array.from(new Set(
      [
        ...readySimilarCandidatesByProp.slice(0, SIMILAR_PREFETCH_PROP_LIMIT),
        ...readySimilarCandidatesByPosition.slice(0, SIMILAR_PREFETCH_POSITION_LIMIT),
      ]
        .map((candidate) => candidate.id),
    )).filter((id) => id !== displayPlayer?.id);

    if (
      !USE_DB
      || !isPageVisible
      || activeSeason !== LIVE_SEASON
      || !displayPlayer
      || similarPrefetchIds.length === 0
    ) {
      return;
    }

    let cancelled = false;

    // Fetch these sequentially so the signed session cookie is established before
    // we ask for more player-scoped tokens.
    const prefetchSimilarDetails = async () => {
      try {
        await ensurePlayerDetailLoaded(displayPlayer.id);
      } catch (error) {
        console.error('[api] selected player detail error:', error);
      }

      for (const playerId of similarPrefetchIds) {
        if (cancelled) {
          return;
        }

        try {
          await ensurePlayerDetailLoaded(playerId);
        } catch (error) {
          if (!cancelled) {
            console.error('[api] similar player detail error:', error);
          }
        }
      }
    };

    const timeoutId = window.setTimeout(() => {
      void prefetchSimilarDetails();
    }, 120);

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [
    USE_DB,
    isPageVisible,
    activeSeason,
    displayPlayer?.id,
    readySimilarCandidatesByProp,
    readySimilarCandidatesByPosition,
    SIMILAR_PREFETCH_PROP_LIMIT,
    SIMILAR_PREFETCH_POSITION_LIMIT,
  ]);

  const topNavProps = {
    dashboardUpdatedAt,
    edgeSummary: edgeBoardSummary,
    isEdgeBoardOpen,
    onOpenEdgeBoard: () => setIsEdgeBoardOpen(true),
  };


  if (loading) {
    return (
      <Layout isLoading sidebarProps={{
        isLoading: true,
        players: [],
        games: currentSlateGames,
        activePlayerId: null,
        activeGameDate: null,
        activeSportsbook,
        propsAvailabilityByDate,
        onSelectPlayer: () => { },
        activeTab,
        onTabChange: handleTabChange,
      }} topNavProps={topNavProps}>
        <DashboardSkeleton />
      </Layout>
    );
  }

  if (loadError && playersWithProps.length === 0) {
    return (
      <Layout sidebarProps={{
        players: [],
        games: currentSlateGames,
        activePlayerId: null,
        activeGameDate: null,
        activeSportsbook,
        propsAvailabilityByDate,
        onSelectPlayer: () => { },
        activeTab,
        onTabChange: handleTabChange,
      }} topNavProps={topNavProps}>
        <div className="flex min-h-[360px] items-center justify-center text-white">
          <div className="max-w-md text-center">
            <p className="text-lg font-semibold">Couldn't load data.</p>
            <p className="mt-2 text-sm text-fgSubtle">
              The initial fetch failed, likely a network issue. Check your connection and retry.
            </p>
            <button
              type="button"
              onClick={retryInitialLoad}
              className="mt-4 rounded-card border border-borderMedium bg-bgElevation1 px-4 py-2 text-sm font-medium text-white hover:bg-bgElevation2"
            >
              Retry
            </button>
          </div>
        </div>
      </Layout>
    );
  }

  if (playersWithProps.length === 0) {
    return (
      <Layout sidebarProps={{
        players: [],
        games: currentSlateGames,
        activePlayerId: null,
        activeGameDate: null,
        activeSportsbook,
        propsAvailabilityByDate,
        onSelectPlayer: () => { },
        activeTab,
        onTabChange: handleTabChange,
      }} topNavProps={topNavProps}>
        <div className="flex min-h-[360px] items-center justify-center text-white">
          <div className="max-w-md text-center">
            <p className="text-lg font-semibold">No props are available yet.</p>
            <p className="mt-2 text-sm text-fgSubtle">
              Upcoming games are still listed in the sidebar and will fill in as props post.
            </p>
          </div>
        </div>
      </Layout>
    );
  }

  return (
    <Layout topNavProps={topNavProps} sidebarProps={{
      players: playersWithProps,
      activePlayerId: displayPlayer?.id,
      activeGameDate: resolvedSelectedGameDate,
      pendingPlayerId: pendingSelection?.id,
      pendingGameDate: pendingSelection?.gameDate,
      activeSportsbook: activeSportsbook,
      propsAvailabilityByDate: propsAvailabilityByDate,
      onSelectPlayer: selectPlayerForView,
      onPrefetchPlayer: (id: number) => {
        if (!USE_DB) {
          return;
        }

        void ensurePlayerDetailLoaded(id).catch(() => {});
      },
      activeTab: activeTab,
      onTabChange: handleTabChange
    }}>
      <div className="flex flex-col h-full w-full gap-4 relative pb-6">

        {/* Top Row: Merged Top Section + Filters Panel side-by-side */}
        <div className="flex w-full relative z-20">

          {/* Merged Top Section (Header + Chart) */}
          <div className={`flex-1 bg-bgElevation0 rounded-xl shadow-lg animate-in fade-in duration-500 min-w-0 flex flex-col relative z-20 transition-opacity duration-200 ${isSelectionPending ? 'opacity-90' : 'opacity-100'}`}>
            {isSelectionPending && pendingSelection && (
              <div className="absolute top-4 right-4 z-30 flex items-center gap-2 rounded-full border border-borderMedium bg-bgElevation1/95 px-3 py-1.5 shadow-lg pointer-events-none">
                <div className="w-3.5 h-3.5 rounded-full border-2 border-borderMedium border-t-white animate-spin" aria-hidden="true" />
                <span className="text-xs font-medium text-white whitespace-nowrap">
                  Loading {pendingSelection.name}...
                </span>
              </div>
            )}
            <Header
              player={displayPlayer}
              playerAvailabilityByDate={displayPlayerAvailability}
              activeTab={activeTab}
              onTabChange={handleTabChange}
              activeSportsbook={activeSportsbook}
              onSportsbookChange={(sb) => {
                setActiveSportsbook(sb);
                setCustomLineValue(null);
              }}
              activeGameDate={resolvedSelectedGameDate}
              customLine={customLineValue}
              onToggleFilters={() => setIsFiltersOpen(!isFiltersOpen)}
              isFiltersOpen={isFiltersOpen}
              historicalGameCount={appliedHistoricalGameCount}
              baselineAverages={preWindowAverages}
              baselineSeasonLabel={displayPlayer?.[LIVE_BLEND_LABEL_KEY] ?? null}
              mobileView={mobileView}
              onMobileViewChange={setMobileView}
            />

            {/* Subtle separator removed */}
            <div className={`p-0 ${mobileView !== 'graph' ? 'hidden md:block' : ''}`}>
              <BarChart
                player={displayPlayer}
                activeTab={activeTab}
                activeSportsbook={activeSportsbook}
                customLine={customLineValue}
                onCustomLineChange={setCustomLineValue}
                activeFilterOverlay={activeFilter}
                baseStat={baseStat}
                activeTeammateFilter={displayActiveTeammateFilter}
                isFiltersOpen={isFiltersOpen}
                historicalGameCount={appliedHistoricalGameCount}
                activeSeason={activeSeason}
              />
            </div>
          </div>

          {/* The Split Screen Filter Panel (Responsive logic applied) */}
          <div className={`transition-all duration-300 ease-in-out shrink-0 absolute lg:relative right-0 top-0 bottom-0 z-50 lg:z-auto ${isFiltersOpen ? 'w-[320px] ml-4 opacity-100 pointer-events-auto' : 'w-0 ml-0 opacity-0 pointer-events-none'}`}>
            <div className={`absolute inset-0 bg-bgElevation0 rounded-xl shadow-2xl lg:shadow-lg border border-borderMedium/40 overflow-hidden transition-opacity duration-300 ${isFiltersOpen ? 'opacity-100' : 'opacity-0 border-none'}`}>
              <FiltersPanel
                isOpen={isFiltersOpen}
                onClose={() => setIsFiltersOpen(false)}
                activeFilter={activeFilter}
                onFilterChange={setActiveFilter}
                baseStat={baseStat}
                onBaseStatChange={setBaseStat}
                player={displayPlayer}
                teammateInjuryCards={displayTeammateInjuryCards}
                teamInjuryReport={displayTeamInjuryReport}
                archiveInjuryContext={archiveInjuryContext}
                selectedTeammateFilter={displayActiveTeammateFilter}
                teammateStatLabel={activeStatKey}
                onPreviewTeammateToggle={handlePreviewTeammateToggle}
                onTeammateModeSelect={handleTeammateModeSelect}
                gameCount={effectiveFilterGameCount}
                onGameCountChange={(count) => {
                  hasManualFilterGameCountRef.current = true;
                  const maxGameCount = maxAvailableHistoricalGames || count;
                  setFilterGameCount(Math.max(1, Math.min(maxGameCount, count)));
                }}
                activeSeason={activeSeason}
                onSeasonChange={(s) => {
                  if (isSelectableSeason(s)) {
                    setActiveSeason(s);
                  }
                }}
              />
            </div>
          </div>
        </div>

        {/* Backdrop for mobile filters */}
        {isFiltersOpen && (
          <div
            className="fixed inset-0 bg-black/50 backdrop-blur-sm z-[45] lg:hidden"
            onClick={() => setIsFiltersOpen(false)}
          />
        )}

        {/* Bottom Grid Section */}
        <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-10 gap-4">

          {['Rebounds', '1Q Rebounds', 'Double Double', 'Triple Double', 'Blocks', 'Steals', 'Turnovers', 'Fantasy'].includes(activeTab) ? (
            <div className={`xl:col-span-6 flex flex-col gap-4 h-full ${mobileView !== 'similar' ? 'hidden md:flex' : ''}`}>
              <SimilarPlayers
                player={displayPlayer}
                players={playersWithProps}
                activeTab={activeTab}
                activeSportsbook={activeSportsbook}
                activeSeason={activeSeason}
                targetOpponent={displayPlayerOpponent}
                onRowCapacityChange={handleSimilarRowCapacity}
                isLoadingCandidates={shouldShowSimilarLoading}
                similarCandidatesByProp={readySimilarCandidatesByProp}
                similarCandidatesByPosition={readySimilarCandidatesByPosition}
                panelSeason={panelSeasons.similar}
                onPanelSeasonChange={(next) => setPanelSeason('similar', next)}
              />
            </div>
          ) : (
            <>
              {/* Left Column: Shooting/Assist Zones + Play Types */}
              <div className={`xl:col-span-4 flex flex-col gap-4 h-full ${['Assists', '1Q Assists', 'Reb+Ast'].includes(activeTab)
                  ? mobileView !== 'assists' ? 'hidden md:flex' : ''
                  : mobileView !== 'shooting' ? 'hidden md:flex' : ''
                }`}>
                {['Assists', '1Q Assists', 'Reb+Ast'].includes(activeTab) ? (
                  <AssistZones
                    player={displayPlayer}
                    season={panelSeasons.assists}
                    onSeasonChange={(next) => setPanelSeason('assists', next)}
                    splits={assistPanel.splits}
                    isLoadingSplits={assistPanel.isLoading}
                    hasSplitsError={assistPanel.hasError}
                  />
                ) : (
                  <ShootingZones
                    player={displayPlayer}
                    season={panelSeasons.shooting}
                    onSeasonChange={(next) => setPanelSeason('shooting', next)}
                    splits={shootingPanel.splits}
                    isLoadingSplits={shootingPanel.isLoading}
                    hasSplitsError={shootingPanel.hasError}
                  />
                )}
                {!['Assists', '1Q Assists', 'Reb+Ast'].includes(activeTab) && (
                  <div className="flex-1 min-h-0 hidden md:block">
                    <PlayTypeAnalysis
                      playTypes={displayPlayer?.play_type_analysis ?? []}
                      gamesPlayed={displayPlayer?.stats?.GP}
                      season={panelSeasons.playType}
                      onSeasonChange={(next) => setPanelSeason('playType', next)}
                      splits={playTypePanel.splits}
                      isLoadingSplits={playTypePanel.isLoading}
                    hasSplitsError={playTypePanel.hasError}
                    />
                  </div>
                )}
              </div>

              {/* Right Column: Shot Types + Play Types (types tab) + Similar */}
              <div className="xl:col-span-6 flex flex-col gap-4 h-full">
                {!['Assists', '1Q Assists', 'Reb+Ast'].includes(activeTab) && (
                  <div className={`${mobileView !== 'shooting' ? 'hidden md:block' : ''}`}>
                    <ShotTypeAnalysis
                      shotTypeAnalysis={displayPlayer?.shot_type_analysis}
                      gamesPlayed={displayPlayer?.stats?.GP}
                      season={panelSeasons.shotType}
                      onSeasonChange={(next) => setPanelSeason('shotType', next)}
                      splits={shotTypePanel.splits}
                      isLoadingSplits={shotTypePanel.isLoading}
                    hasSplitsError={shotTypePanel.hasError}
                    />
                  </div>
                )}
                {!['Assists', '1Q Assists', 'Reb+Ast'].includes(activeTab) && (
                  <div className={`md:hidden ${mobileView !== 'types' ? 'hidden' : ''}`}>
                    <PlayTypeAnalysis
                      playTypes={displayPlayer?.play_type_analysis ?? []}
                      gamesPlayed={displayPlayer?.stats?.GP}
                      season={panelSeasons.playType}
                      onSeasonChange={(next) => setPanelSeason('playType', next)}
                      splits={playTypePanel.splits}
                      isLoadingSplits={playTypePanel.isLoading}
                    hasSplitsError={playTypePanel.hasError}
                    />
                  </div>
                )}
                <div className={`flex-1 min-h-0 xl:col-span-12 w-full h-full ${mobileView !== 'similar' ? 'hidden md:flex' : ''}`}>
                  <SimilarPlayers
                    player={displayPlayer}
                    players={playersWithProps}
                    activeTab={activeTab}
                    activeSportsbook={activeSportsbook}
                    activeSeason={activeSeason}
                    targetOpponent={displayPlayerOpponent}
                    onRowCapacityChange={handleSimilarRowCapacity}
                    isLoadingCandidates={shouldShowSimilarLoading}
                    similarCandidatesByProp={readySimilarCandidatesByProp}
                    similarCandidatesByPosition={readySimilarCandidatesByPosition}
                    panelSeason={panelSeasons.similar}
                    onPanelSeasonChange={(next) => setPanelSeason('similar', next)}
                  />
                </div>
              </div>
            </>
          )}

        </div>

        <EdgeBoardPanel
          isOpen={isEdgeBoardOpen}
          payload={edgePayload}
          isLoading={isEdgeLoading}
          activeRecommendationKey={activeEdgeRecommendationKey}
          onClose={() => setIsEdgeBoardOpen(false)}
          onSelectRecommendation={handleSelectEdgeRecommendation}
        />

        <TrackRecordPanel
          isOpen={isTrackRecordOpen}
          onClose={() => setIsTrackRecordOpen(false)}
        />

      </div>
    </Layout>
  );
}

export default App;
