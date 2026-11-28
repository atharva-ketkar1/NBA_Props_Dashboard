import React, { useState, useEffect, useMemo, useRef } from 'react';
import { ChevronDown, Search, Lock, Plus, LockOpen, X, Check } from 'lucide-react';
import { Player, Game, SportsbookId } from '../types';
import { ImageWithFallback } from './ui/ImageWithFallback';
import { ASSETS_BASE } from '../utils/config';
import { getSportsbookProp, playerHasSportsbookPropForDate } from '../utils/propResolution';
import { fetchApiJson } from '../utils/network';
import { fetchDashboardGames } from '../utils/dashboardApi';
import { STAT_LABELS as STAT_MAP, TAB_ORDER } from '../utils/statLabels';
import {
    countSportsbookCoverage,
    getAvailableSportsbooksForDate,
    resolveBestSportsbook,
} from '../utils/sportsbooks';

const USE_DB = import.meta.env.VITE_USE_DB === 'true';

type PlayerAvailabilityByDate = Record<number, Record<string, Record<string, Record<string, boolean>>>>;

function playerHasAvailableSportsbookPropForDate(
    availabilityByPlayer: PlayerAvailabilityByDate,
    playerId: number,
    statType: string,
    sportsbook: SportsbookId | string,
    gameDate?: string | null,
) {
    return getAvailableSportsbooksForDate(availabilityByPlayer, playerId, statType, gameDate)
        .includes(String(sportsbook));
}

function playerHasKnownSportsbookLineForDate(
    player: Player,
    availabilityByPlayer: PlayerAvailabilityByDate,
    statType: string,
    sportsbook: SportsbookId | string,
    gameDate?: string | null,
) {
    return (
        playerHasSportsbookPropForDate(player, statType, sportsbook, gameDate)
        || playerHasAvailableSportsbookPropForDate(availabilityByPlayer, player.id, statType, sportsbook, gameDate)
    );
}

function sortGamesByTime(games: Game[] = []) {
    return [...games].sort((left, right) => {
        const leftTime = new Date(left.game_time_utc || `${left.game_date}T23:59:59Z`).getTime();
        const rightTime = new Date(right.game_time_utc || `${right.game_date}T23:59:59Z`).getTime();
        return (Number.isNaN(leftTime) ? 0 : leftTime) - (Number.isNaN(rightTime) ? 0 : rightTime);
    });
}

function hasTbdTipoff(game: Game) {
    const statusText = String(game?.game_status_text ?? '').trim().toUpperCase();
    const tipoffText = String(game?.game_time_et ?? '').trim().toUpperCase();
    return statusText === 'TBD' || tipoffText === 'TBD';
}

function formatScheduledTipoff(game: Game) {
    if (hasTbdTipoff(game)) {
        return 'TBD';
    }

    if (game.game_time_utc) {
        const parsedTime = new Date(game.game_time_utc);
        if (!Number.isNaN(parsedTime.getTime())) {
            return parsedTime.toLocaleTimeString(undefined, {
                hour: 'numeric',
                minute: '2-digit',
            });
        }
    }

    return game.game_time_et ? game.game_time_et.replace(' ET', '').replace(/^0/, '') : '';
}

const CustomDropdown = ({ value, options, onChange, placeholder }: { value: string, options: { label: string, value: string, disabled?: boolean }[], onChange: (val: string) => void, placeholder?: string }) => {
    const [isOpen, setIsOpen] = useState(false);
    const dropdownRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
                setIsOpen(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, []);

    const selectedLabel = options.find(o => o.value === value)?.label || placeholder || value;

    return (
        <div className="relative w-full" ref={dropdownRef}>
            <div
                className="w-full bg-bgElevation1 hover:bg-bgElevation2 text-white text-xs font-bold py-2 px-3 rounded-lg border border-transparent cursor-pointer flex justify-between items-center transition-colors"
                onClick={() => setIsOpen(!isOpen)}
            >
                <span className="truncate">{selectedLabel}</span>
                <ChevronDown className={`w-3.5 h-3.5 text-gray-500 transition-transform ${isOpen ? 'rotate-180' : ''}`} />
            </div>
            {isOpen && (
                <div className="absolute top-full left-0 right-0 mt-1 bg-bgElevation1 border border-borderMedium rounded-lg shadow-xl z-50 py-1">
                    {options.map((option) => (
                        <div
                            key={option.value}
                            className={`px-3 py-2 text-xs font-bold flex items-center justify-between ${option.disabled ? 'text-gray-600 cursor-not-allowed opacity-50' : 'cursor-pointer hover:bg-bgElevation2 ' + (value === option.value ? 'text-white' : 'text-gray-400')}`}
                            onClick={(e) => {
                                e.stopPropagation();
                                if (!option.disabled) {
                                    onChange(option.value);
                                    setIsOpen(false);
                                }
                            }}
                        >
                            <span>{option.label}</span>
                            {value === option.value && <Check className="w-3.5 h-3.5 text-gray-500" />}
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
};

interface SidebarProps {
    isOpen?: boolean;
    onClose?: () => void;
    isLoading?: boolean;
    players: Player[];
    games?: Game[];
    activePlayerId?: number;
    activeGameDate?: string | null;
    pendingPlayerId?: number;
    pendingGameDate?: string | null;
    activeSportsbook?: SportsbookId;
    propsAvailabilityByDate?: PlayerAvailabilityByDate;
    onSelectPlayer: (id: number, gameDate?: string | null) => void;
    onPrefetchPlayer?: (id: number, gameDate?: string | null) => void;
    activeTab?: string;
    onTabChange?: (tab: string) => void;
}

const RealTeamLogo = ({ teamId, tricode, sizeClass = "w-7 h-7" }: { teamId: number, tricode: string, sizeClass?: string }) => {
    return (
        <div className="flex flex-col items-center justify-center gap-1">
            <div className={`${sizeClass} flex items-center justify-center font-bold text-white overflow-hidden`}>
                <ImageWithFallback
                    src={`${ASSETS_BASE}/assets/team_logos/${teamId}.svg`}
                    fallbackComponent={<span className="text-[8px]">{tricode}</span>}
                    alt={tricode}
                    className="w-full h-full object-contain"
                />
            </div>
        </div>
    );
};

const PlayerRow = ({
    player,
    statFilter,
    gameDate,
    activeSportsbook = 'dk',
    isAvailable = false,
    isActive,
    isPending,
    onClick,
    onPrefetch,
}: {
    player: Player,
    statFilter: string,
    gameDate?: string | null,
    activeSportsbook?: SportsbookId,
    isAvailable?: boolean,
    isActive: boolean,
    isPending: boolean,
    onClick: () => void,
    onPrefetch?: () => void
}) => {
    const prefetchTimeoutRef = useRef<number | null>(null);
    const selectedProp = getSportsbookProp(player, statFilter, activeSportsbook, gameDate);
    const book = selectedProp?.book ?? null;
    const prop = selectedProp?.prop ?? null;
    const hasProp = !!prop;
    const isHydratingProp = isAvailable && !hasProp;
    const line = prop?.line;
    const displayBook = book ?? activeSportsbook;

    const logoFile =
        displayBook === "dk"
            ? "draftkings.webp"
            : displayBook === "fd"
                ? "fanduel.webp"
                : displayBook === "pp"
                    ? "prizepicks.webp"
                : null;

    const logoSrc = logoFile
        ? `${ASSETS_BASE}/assets/sportsbook_logos/${logoFile}`
        : null;
    // Basic placeholder logic for color, can be enhanced later
    const isPlusYellow = true;

    const formatOdds = (val: number | string | undefined) => {
        if (val === undefined || val === null) return '-';
        const num = Number(val);
        if (isNaN(num)) return String(val);
        return num > 0 ? `+${num}` : String(num);
    };
    const showPricedOdds = book !== 'pp' && prop?.over !== null && prop?.over !== undefined && prop?.under !== null && prop?.under !== undefined;

    useEffect(() => {
        return () => {
            if (prefetchTimeoutRef.current !== null) {
                window.clearTimeout(prefetchTimeoutRef.current);
            }
        };
    }, []);

    const cancelPrefetch = () => {
        if (prefetchTimeoutRef.current !== null) {
            window.clearTimeout(prefetchTimeoutRef.current);
            prefetchTimeoutRef.current = null;
        }
    };

    const schedulePrefetch = () => {
        if (!onPrefetch) {
            return;
        }

        cancelPrefetch();
        prefetchTimeoutRef.current = window.setTimeout(() => {
            prefetchTimeoutRef.current = null;
            onPrefetch();
        }, 140);
    };

    return (
        <div
            onClick={onClick}
            onMouseEnter={schedulePrefetch}
            onMouseLeave={cancelPrefetch}
            onFocus={schedulePrefetch}
            onBlur={cancelPrefetch}
            aria-busy={isPending}
            className={`flex items-center justify-between p-3 border-b border-borderMedium bg-bgElevation0 transition-colors group cursor-pointer first:rounded-t-none last:rounded-b-sm ${isPending ? 'bg-bgElevation2/80' : isActive ? 'bg-bgElevation1' : 'hover:bg-bgElevation1'}`}
        >
            <div className="flex items-center gap-3">
                <div className="relative w-10 h-10 rounded-full border border-borderMedium overflow-hidden bg-bgElevation1 flex items-center justify-center">
                    <ImageWithFallback
                        src={`https://cdn.nba.com/headshots/nba/latest/260x190/${player.id}.png`}
                        fallbackSrc={`${ASSETS_BASE}/assets/player_headshots/${player.id}.png`}
                        alt={player.name}
                        className="w-full h-full object-cover transform scale-125 pt-1"
                    />
                </div>
                <div className="flex flex-col gap-1">
                    <span className={`text-[13px] font-bold leading-none ${isPending || isActive ? 'text-white' : 'text-gray-300 group-hover:text-white'}`}>{player.name}</span>

                    {hasProp ? (
                        <div className="flex items-center gap-2 mt-0.5">
                            <div className="w-3.5 h-3.5 rounded-[3px] overflow-hidden bg-white flex items-center justify-center">
                                {logoSrc && (
                                    <img
                                        src={logoSrc}
                                        alt={book}
                                        className="w-full h-full object-contain"
                                    />
                                )}
                            </div>
                            <span className="text-white font-semibold font-chakra text-xs">{line}</span>
                            {showPricedOdds ? (
                                <div className="flex items-center gap-1">
                                    <div className="bg-bgElevation1 px-1.5 py-0.5 rounded text-[10px] font-bold border border-borderMedium">
                                        <span className="text-fgSubtle">O</span> <span className="text-green500 font-chakra">{formatOdds(prop?.over)}</span>
                                    </div>
                                    <div className="bg-bgElevation1 px-1.5 py-0.5 rounded text-[10px] font-bold border border-borderMedium">
                                        <span className="text-fgSubtle">U</span> <span className="text-red500 font-chakra">{formatOdds(prop?.under)}</span>
                                    </div>
                                </div>
                            ) : (
                                <></>
                            )}
                        </div>
                    ) : isHydratingProp ? (
                        <div className="flex items-center gap-2 mt-0.5">
                            <div className="w-3.5 h-3.5 rounded-[3px] overflow-hidden bg-white flex items-center justify-center">
                                {logoSrc && (
                                    <img
                                        src={logoSrc}
                                        alt={displayBook}
                                        className="w-full h-full object-contain"
                                    />
                                )}
                            </div>
                            <span className="text-white font-semibold font-chakra text-xs">...</span>
                            <div className="bg-bgElevation1 px-1.5 py-0.5 rounded text-[10px] font-bold border border-borderMedium text-fgSubtle uppercase tracking-[0.12em]">
                                Updating
                            </div>
                        </div>
                    ) : (
                        <div className="flex items-center gap-1.5 bg-borderMedium px-2 py-1 rounded-xs text-[10px] font-bold text-neutral400 border border-transparent w-fit mt-0.5">
                            <Lock className="w-2.5 h-2.5" />
                            UNAVAILABLE
                        </div>
                    )}
                </div>
            </div>

            {/*
              Status indicator, not a control. It never had an onClick: the whole
              row is the button (see `onClick` on the wrapper above), and this
              only ever worked by click bubbling. A <button> here is a nested
              interactive element -- it takes its own tab stop and announces
              itself as a second action to a screen reader, for an affordance
              that does not exist. Rendered as a span so it is decorative in
              markup as well as in fact.
            */}
            <span
                aria-hidden="true"
                className={`w-4 h-4 rounded-xxs flex items-center justify-center ${isPending || isActive ? 'bg-blue500 text-white' : (isPlusYellow ? 'bg-yellow400 text-black' : 'bg-red500 text-white')} self-start mt-0.5`}
            >
                {isPending ? (
                    <div className="w-2.5 h-2.5 rounded-full border-2 border-white/40 border-t-white animate-spin" />
                ) : isActive ? (
                    <LockOpen className="w-3 h-3" />
                ) : (
                    <Plus className="w-3 h-3 font-bold" strokeWidth={4} />
                )}
            </span>
        </div>
    )
}

interface ProcessedGame extends Game {
    players: Player[];
    // Book the card's rows are priced from; falls back off the active book when
    // that book has no lines for this game yet.
    sportsbook?: SportsbookId;
}

// Mirrors GameCard's collapsed shape (two team-logo columns + a center time/score
// block) so the sidebar reads as "games are about to appear here" rather than a
// vague "Loading games..." string with nothing to anchor it to.
const GameCardSkeleton: React.FC = () => (
    <div className="border rounded-xl bg-bgElevation0 border-borderMedium mb-2 py-3 px-4 flex items-center justify-between">
        <div className="flex flex-col items-center gap-1.5 w-[70px]">
            <div className="skeleton-shimmer w-7 h-7 rounded-full" />
            <div className="skeleton-shimmer w-10 h-2.5 rounded-md" />
        </div>
        <div className="flex flex-col items-center min-w-[70px] gap-1.5">
            <div className="skeleton-shimmer w-8 h-2.5 rounded-md" />
            <div className="skeleton-shimmer w-12 h-3 rounded-md" />
        </div>
        <div className="flex flex-col items-center gap-1.5 w-[70px]">
            <div className="skeleton-shimmer w-7 h-7 rounded-full" />
            <div className="skeleton-shimmer w-10 h-2.5 rounded-md" />
        </div>
    </div>
);

const GameCard: React.FC<{ game: ProcessedGame, isExpanded: boolean, onToggle: () => void, activePlayerId?: number, activeGameDate?: string | null, pendingPlayerId?: number, pendingGameDate?: string | null, activeSportsbook?: SportsbookId, propsAvailabilityByDate?: PlayerAvailabilityByDate, onSelectPlayer: (id: number, gameDate?: string | null) => void, onPrefetchPlayer?: (id: number, gameDate?: string | null) => void, statFilter: string, emptyPlayersLabel?: string }> = ({
    game, isExpanded, onToggle, activePlayerId, activeGameDate, pendingPlayerId, pendingGameDate, activeSportsbook, propsAvailabilityByDate = {}, onSelectPlayer, onPrefetchPlayer, statFilter, emptyPlayersLabel = 'No props posted for this game yet.'
}) => {
    const getNickname = (name: string) => name ? name.split(' ').pop() : '';

    // Rows are priced from the book that actually posted this game's lines, which
    // is the active book unless it has nothing up for this game yet.
    const gameSportsbook = game.sportsbook ?? activeSportsbook ?? 'dk';

    const isTipoffTbd = hasTbdTipoff(game);
    const gameTimeObj = game.game_time_utc ? new Date(game.game_time_utc) : new Date(game.game_date + 'T23:59:59Z');
    const hasValidGameTime = !Number.isNaN(gameTimeObj.getTime());
    const gameDay = hasValidGameTime
        ? gameTimeObj.toLocaleDateString(undefined, { weekday: 'short' })
        : '';
    const formattedTime = formatScheduledTipoff(game);

    return (
        <div className={`transition duration-200 border rounded-xl overflow-hidden relative mb-2 ${isExpanded ? 'bg-bgElevation0 border-borderMedium' : 'bg-bgElevation0 hover:bg-bgElevation1 border-borderMedium'}`}>

            {/* Active Game Indicator Line */}
            {isExpanded && <div className="absolute left-0 top-0 bottom-0 w-[3px] bg-blue500 z-10"></div>}

            {/* Game Header */}
            <div
                className={`py-3 px-4 flex items-center justify-between cursor-pointer ${isExpanded ? 'bg-neutral950 border-b border-borderMedium' : ''}`}
                onClick={onToggle}
            >
                <div className="flex items-center gap-2 w-full justify-between">
                    <div className="flex flex-col items-center gap-1.5 w-[70px]">
                        <RealTeamLogo teamId={game.away_team_id} tricode={game.away_team_tricode} sizeClass="w-7 h-7" />
                        <span className="text-xs text-white font-medium">{getNickname(game.away_team_name)}</span>
                    </div>

                    <div className="flex flex-col items-center min-w-[70px] gap-0.5">
                        {game.is_live ? (
                            <span className="flex items-center gap-1 text-green-500 text-xs font-bold">
                                <span className="w-1.5 h-1.5 rounded-full bg-green-500 animate-pulse" />
                                LIVE
                            </span>
                        ) : game.is_final ? (
                            <span className="text-xs text-gray-500 font-medium">FINAL</span>
                        ) : (
                            <span className="text-xs text-gray-400 font-medium">{isTipoffTbd ? game.game_weekday?.slice(0, 3) : gameDay}</span>
                        )}

                        <span className={`${isExpanded ? 'text-[13px] text-white' : 'text-[13px] text-gray-300'} font-medium whitespace-nowrap`}>
                            {game.is_live || game.is_final
                                ? `${game.away_score} - ${game.home_score}`
                                : formattedTime
                            }
                        </span>
                    </div>

                    <div className="flex flex-col items-center gap-1.5 w-[70px]">
                        <RealTeamLogo teamId={game.home_team_id} tricode={game.home_team_tricode} sizeClass="w-7 h-7" />
                        <span className="text-xs text-white font-medium">{getNickname(game.home_team_name)}</span>
                    </div>
                </div>
            </div>

            {/* Expanded Player List */}
            {isExpanded && (
                <div className="flex flex-col pl-[3px]">
                    {game.players.length > 0 ? (
                        game.players.map(player => (
                            <div key={player.id} className="relative">
                                {/* Selected Player Blue Line */}
                                {player.id === activePlayerId && game.game_date === activeGameDate && <div className="absolute left-0 top-0 bottom-0 w-[3px] bg-blue500 z-20"></div>}
                                {player.id === pendingPlayerId && game.game_date === pendingGameDate && player.id !== activePlayerId && <div className="absolute left-0 top-0 bottom-0 w-[3px] bg-blue500/70 z-20 animate-pulse"></div>}
                                <PlayerRow
                                    player={player}
                                    statFilter={statFilter}
                                    gameDate={game.game_date}
                                    activeSportsbook={gameSportsbook}
                                    isAvailable={playerHasAvailableSportsbookPropForDate(
                                        propsAvailabilityByDate,
                                        player.id,
                                        statFilter,
                                        gameSportsbook,
                                        game.game_date,
                                    )}
                                    isActive={player.id === activePlayerId && game.game_date === activeGameDate}
                                    isPending={player.id === pendingPlayerId && game.game_date === pendingGameDate && !(player.id === activePlayerId && game.game_date === activeGameDate)}
                                    onClick={() => onSelectPlayer(player.id, game.game_date)}
                                    onPrefetch={() => onPrefetchPlayer?.(player.id, game.game_date)}
                                />
                            </div>
                        ))
                    ) : (
                        <div className="p-4 text-center text-xs text-gray-500">
                            {emptyPlayersLabel}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};

export const Sidebar: React.FC<SidebarProps> = ({
    isOpen = false, onClose, isLoading = false, players, games = [], activePlayerId, onSelectPlayer,
    activeGameDate, pendingPlayerId, pendingGameDate, activeSportsbook = 'dk', propsAvailabilityByDate = {}, activeTab = 'Points', onTabChange = () => { }, onPrefetchPlayer
}) => {
    const statFilter = STAT_MAP[activeTab] || 'PTS';
    const [gameFilter, setGameFilter] = useState('All Games');
    const [scheduleData, setScheduleData] = useState<Game[]>([]);
    const [expandedGames, setExpandedGames] = useState<Record<string, boolean>>({});
    const [searchTerm, setSearchTerm] = useState('');
    const scheduleCacheRef = useRef(new Map<string, Game[]>());
    const scheduleKeyRef = useRef('');
    const scheduleMountedRef = useRef(true);

    useEffect(() => {
        scheduleMountedRef.current = true;
        return () => {
            scheduleMountedRef.current = false;
        };
    }, []);

    // Fetch live game data. When no players have props yet, fall back to the
    // game dates supplied by App, but still fetch full schedule rows for logos/time.
    useEffect(() => {
        const playerPropDates = Array.from(new Set(
            players.flatMap(p =>
                Object.values(p.props_by_date ?? {}).flatMap(statEntry =>
                    Object.values(statEntry as Record<string, Record<string, any>>).flatMap(bookEntry =>
                        Object.keys(bookEntry).filter(k => k !== '__undated__')
                    )
                )
            )
        )).sort();
        const fallbackGameDates = Array.from(new Set(
            games.map(game => game.game_date).filter(Boolean)
        )).sort();
        const propDates = playerPropDates.length > 0 ? playerPropDates : fallbackGameDates;
        const scheduleKey = propDates.join('|');

        if (scheduleKeyRef.current === scheduleKey) {
            return;
        }

        if (!propDates.length) {
            scheduleKeyRef.current = '';
            setScheduleData([]);
            return;
        }

        const cachedSchedule = scheduleCacheRef.current.get(scheduleKey);
        if (cachedSchedule) {
            scheduleKeyRef.current = scheduleKey;
            setScheduleData(cachedSchedule);
            return;
        }

        // Players/games arrays are refreshed often; guard by the derived date
        // key so schedule hydration does not spam /api/games for the same slate.
        scheduleKeyRef.current = scheduleKey;

        if (USE_DB) {
            fetchDashboardGames(propDates)
                .then(({ games }) => {
                    if (!scheduleMountedRef.current || scheduleKeyRef.current !== scheduleKey) return;
                    const nextGames = sortGamesByTime(games ?? []);
                    scheduleCacheRef.current.set(scheduleKey, nextGames);
                    setScheduleData(nextGames);
                })
                .catch((error) => {
                    if (scheduleKeyRef.current === scheduleKey) {
                        scheduleKeyRef.current = '';
                    }
                    console.error('[api] games error:', error);
                });
        } else {
            fetchApiJson<Game[]>('/data/current/nba_dashboard_games.json')
                .then(data => {
                    if (!scheduleMountedRef.current || scheduleKeyRef.current !== scheduleKey) return;
                    const sortedGames = sortGamesByTime((data as Game[])
                        .filter(g => propDates.includes(g.game_date))
                    );
                    scheduleCacheRef.current.set(scheduleKey, sortedGames);
                    setScheduleData(sortedGames);
                })
                .catch(err => {
                    if (scheduleKeyRef.current === scheduleKey) {
                        scheduleKeyRef.current = '';
                    }
                    console.error("Error loading schedule:", err);
                });
        }

        return undefined;
    }, [games, players]);

    // Dynamically generate prop options and game options
    const propOptions = useMemo(() => {
        const propSet = new Set<string>();
        players.forEach(p => {
            Object.keys(p.props ?? {}).forEach(key => propSet.add(key));
            Object.keys(p.props_by_date ?? {}).forEach(key => propSet.add(key));
        });
        Object.values(propsAvailabilityByDate ?? {}).forEach(statMap => {
            Object.keys(statMap ?? {}).forEach(key => propSet.add(key));
        });

        return TAB_ORDER.map(label => {
            const key = STAT_MAP[label] || label;
            return {
                label,
                value: label,
                disabled: !propSet.has(key) // Greyed out if no players have the line
            };
        });
    }, [players, propsAvailabilityByDate]);

    // The book each game is shown with: the active book when it has posted any
    // line for this game, otherwise whichever book has. A game is listed as long
    // as *some* book covers it, so a game that only has FanDuel lines still shows
    // up while DraftKings is selected (with FanDuel rows behind its dropdown).
    // Games no book covers stay hidden, since there's nothing to show.
    const gameSportsbookById = useMemo(() => {
        const resolved = new Map<string, SportsbookId>();
        scheduleData.forEach(game => {
            const gameRoster = players.filter(p => (
                p.team === game.home_team_tricode || p.team === game.away_team_tricode
            ));
            const coverage = countSportsbookCoverage(
                gameRoster,
                propsAvailabilityByDate,
                statFilter,
                game.game_date,
            );
            const sportsbook = resolveBestSportsbook(coverage, activeSportsbook);
            if (sportsbook) resolved.set(game.game_id, sportsbook);
        });
        return resolved;
    }, [scheduleData, players, statFilter, activeSportsbook, propsAvailabilityByDate]);

    const gameOptions = useMemo(() => {
        const options = [{ label: 'All Games', value: 'All Games' }];
        scheduleData.forEach(game => {
            if (!gameSportsbookById.has(game.game_id)) return;
            options.push({
                label: `${game.away_team_tricode}-${game.home_team_tricode}`,
                value: game.game_id
            });
        });
        return options;
    }, [scheduleData, gameSportsbookById]);

    // Group active players into the schedule with Filters
    const processedGames = useMemo(() => {
        if (!scheduleData.length) return [];

        // 1. Game Filter
        let filteredSchedule = scheduleData.filter(g => gameSportsbookById.has(g.game_id));
        if (gameFilter !== 'All Games') {
            filteredSchedule = filteredSchedule.filter(g => g.game_id === gameFilter);
        }

        // 2. Process Games & Players
        const result: ProcessedGame[] = [];

        filteredSchedule.forEach(game => {
            const gameSportsbook = gameSportsbookById.get(game.game_id) ?? activeSportsbook;

            // Check if Game matches Search (Team Name)
            const gameMatchesSearch = !searchTerm ||
                game.home_team_name.toLowerCase().includes(searchTerm.toLowerCase()) ||
                game.away_team_name.toLowerCase().includes(searchTerm.toLowerCase()) ||
                game.home_team_tricode.toLowerCase().includes(searchTerm.toLowerCase()) ||
                game.away_team_tricode.toLowerCase().includes(searchTerm.toLowerCase());

            const gamePlayers = players.filter(p => {
                // Team Match
                const isInGame = p.team === game.home_team_tricode || p.team === game.away_team_tricode;
                if (!isInGame) return false;

                if (!playerHasKnownSportsbookLineForDate(p, propsAvailabilityByDate, statFilter, gameSportsbook, game.game_date)) {
                    return false;
                }

                // Search Match (Player Name)
                if (searchTerm && !gameMatchesSearch) {
                    // If game didn't match, Player MUST match
                    return p.name.toLowerCase().includes(searchTerm.toLowerCase());
                }

                return true;
            });

            if (gamePlayers.length > 0 || gameMatchesSearch) {
                result.push({ ...game, players: gamePlayers, sportsbook: gameSportsbook });
            }
        });

        // Auto-expand games if searching
        if (searchTerm) {
            const newExpanded: Record<string, boolean> = {};
            result.forEach(g => newExpanded[g.game_id] = true);
            // Side-effect in render is strict mode safe? Better to do in effect, but this logic is derived.
            // We'll rely on user interaction or initial state mostly.
        }

        return result;
    }, [scheduleData, players, statFilter, gameFilter, searchTerm, activeSportsbook, gameSportsbookById, propsAvailabilityByDate]);

    const toggleGame = (gameId: string) => {
        setExpandedGames(prev => ({
            ...prev,
            [gameId]: !prev[gameId]
        }));
    };

    return (
        <>
            {/* Sidebar Container 
                - Mobile: Fixed z-index for slide-over
                - Desktop: Static flex column
                - Visuals: Dark background, border right
            */}
            <div className={`
                fixed inset-y-0 left-0 z-[60] w-[300px] bg-bgElevation0 overflow-hidden
                transform transition-transform duration-300 ease-in-out
                ${isOpen ? 'translate-x-0' : '-translate-x-full'}

                lg:static lg:inset-auto lg:translate-x-0 
                lg:flex lg:flex-col lg:z-0
                lg:sticky lg:top-4 lg:h-[calc(100vh-5rem)] lg:self-start lg:shrink-0 lg:min-w-[300px] lg:basis-[300px]

                flex flex-col gap-3 p-4
            `}>

                {/* Mobile Close Button */}
                <button
                    onClick={onClose}
                    className="lg:hidden absolute top-4 right-4 p-1 text-gray-400 hover:text-white"
                >
                    <X className="w-5 h-5" />
                </button>

                {/* Filters Row */}
                <div className="flex gap-2 mb-1 lg:mt-0 mt-8 shrink-0">
                    <div className="flex-1 w-1/2">
                        <CustomDropdown value={activeTab} options={propOptions} onChange={onTabChange} placeholder="Select Prop" />
                    </div>
                    <div className="flex-1 w-1/2">
                        <CustomDropdown value={gameFilter} options={gameOptions} onChange={setGameFilter} placeholder="All Games" />
                    </div>
                </div>

                {/* Search */}
                <div className="relative shrink-0">
                    <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-gray-500" />
                    <input
                        type="text"
                        value={searchTerm}
                        onChange={(e) => setSearchTerm(e.target.value)}
                        placeholder="Search players or teams..."
                        className="w-full bg-bgElevation1 text-xs font-medium text-white placeholder-gray-500 py-2 pl-9 pr-4 rounded-lg border-transparent focus:outline-none focus:border-gray-600 transition-colors"
                    />
                </div>

                {/* Game List */}
                <div className="min-h-0 flex-1 overflow-y-auto space-y-2 pr-1 custom-scrollbar -mr-2">
                    {processedGames.length === 0 && isLoading && !searchTerm && (
                        <>
                            {Array.from({ length: 4 }).map((_, i) => (
                                <GameCardSkeleton key={i} />
                            ))}
                        </>
                    )}

                    {processedGames.length === 0 && (!isLoading || searchTerm) && (
                        <div className="text-center py-8 text-gray-600 text-xs">
                            {searchTerm ? 'No matches found.' : 'No games today.'}
                        </div>
                    )}

                    {processedGames.map((game) => {
                        const isExpanded = expandedGames[game.game_id] || (searchTerm.length > 0);

                        return (
                            <GameCard
                                key={game.game_id}
                                game={game}
                                isExpanded={!!isExpanded}
                                onToggle={() => toggleGame(game.game_id)}
                                activePlayerId={activePlayerId}
                                activeGameDate={activeGameDate}
                                pendingPlayerId={pendingPlayerId}
                                pendingGameDate={pendingGameDate}
                                activeSportsbook={activeSportsbook}
                                propsAvailabilityByDate={propsAvailabilityByDate}
                                onSelectPlayer={onSelectPlayer}
                                onPrefetchPlayer={onPrefetchPlayer}
                                statFilter={statFilter}
                                emptyPlayersLabel={searchTerm ? 'No players found matching filter.' : 'No props posted for this game yet.'}
                            />
                        );
                    })}
                </div>
            </div>
        </>
    );
};
