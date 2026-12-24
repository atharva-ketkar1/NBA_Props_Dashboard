import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Lock, X } from 'lucide-react';
import { CalibrationBin, PickLedgerRow, QuantileBucket, SampleReadiness, TrackRecordSummary } from '../types';
import { fetchTrackRecord, requestOperatorAccess } from '../utils/dashboardApi';

interface TrackRecordPanelProps {
  isOpen: boolean;
  onClose: () => void;
}

type Filters = {
  origin: string | null;
  sportsbook: string | null;
  statType: string | null;
};

const EMPTY_FILTERS: Filters = { origin: null, sportsbook: null, statType: null };

function formatPercent(value: number | null, digits = 1) {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(digits)}%`;
}

function formatSignedPoints(value: number | null, digits = 2) {
  if (value === null || !Number.isFinite(value)) return '—';
  const points = value * 100;
  const formatted = points.toFixed(digits);
  return points > 0 ? `+${formatted}pp` : `${formatted}pp`;
}

function toneForSign(value: number | null) {
  if (value === null || !Number.isFinite(value) || value === 0) {
    return 'border-borderMedium bg-bgCanvas text-fgSubtle';
  }
  return value > 0
    ? 'border-green600/30 bg-green600/10 text-green500'
    : 'border-graphBarUnder/30 bg-graphBarUnder/10 text-graphBarUnder';
}

/** A small stat tile matching EdgeBoardPanel's score-chip language, so this
 *  panel reads as a sibling of the rest of the app rather than a bolted-on
 *  debug page. */
function StatTile({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className={`flex flex-1 flex-col gap-1 rounded-lg border px-3 py-2.5 ${tone ?? 'border-borderMedium bg-bgCanvas'}`}>
      <div className="font-chakra text-xl font-semibold tabular-nums text-white">{value}</div>
      <div className="text-[10px] font-bold uppercase tracking-[0.1em] text-fgSubtle">{label}</div>
      {sub && <div className="text-[11px] text-fgSubtle">{sub}</div>}
    </div>
  );
}

function SectionCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border border-borderMedium bg-bgElevation1 p-4">
      <div className="mb-3 text-[10px] font-bold uppercase tracking-[0.18em] text-fgSubtle">
        {title}
      </div>
      {children}
    </section>
  );
}

function EmptyNote({ children }: { children: React.ReactNode }) {
  return <div className="text-[13px] leading-5 text-fgSubtle">{children}</div>;
}

/** A hit-rate bar with a Wilson-interval whisker, hand-drawn SVG -- this repo
 *  has no chart library (see BarChart.tsx). */
function WilsonBar({
  label,
  rate,
  low,
  high,
  sampleSize,
  barColor,
}: {
  label: string;
  rate: number | null;
  low: number | null;
  high: number | null;
  sampleSize: number;
  barColor: string;
}) {
  const width = 100;
  const height = 10;
  const scaleX = (value: number) => Math.max(0, Math.min(width, value * width));

  return (
    <div className="flex items-center gap-3">
      <div className="w-24 shrink-0 truncate text-[11px] text-fgSubtle" title={label}>{label}</div>
      <svg viewBox={`0 0 ${width} ${height}`} className="h-2.5 flex-1 min-w-0" preserveAspectRatio="none">
        <rect x={0} y={0} width={width} height={height} rx={5} className="fill-bgElevation2" />
        {rate !== null && (
          <rect x={0} y={0} width={scaleX(rate)} height={height} rx={5} fill={barColor} />
        )}
        {low !== null && high !== null && (
          <g stroke="white" strokeWidth={1} opacity={0.85}>
            <line x1={scaleX(low)} x2={scaleX(high)} y1={height / 2} y2={height / 2} />
            <line x1={scaleX(low)} x2={scaleX(low)} y1={1} y2={height - 1} />
            <line x1={scaleX(high)} x2={scaleX(high)} y1={1} y2={height - 1} />
          </g>
        )}
      </svg>
      <div className="w-14 shrink-0 text-right font-chakra text-[13px] font-semibold tabular-nums text-white">
        {formatPercent(rate)}
      </div>
      <div className="w-14 shrink-0 text-right text-[10px] tabular-nums text-fgSubtle">n={sampleSize}</div>
    </div>
  );
}

function QuantileSection({ buckets, readiness }: { buckets: QuantileBucket[]; readiness: SampleReadiness }) {
  if (!buckets.length) {
    return (
      <EmptyNote>
        {readiness.sampleSize} scored pick{readiness.sampleSize === 1 ? '' : 's'} so far -- need at least{' '}
        {readiness.minimumSampleSize} to split into quantiles without most buckets sitting on 0-1 picks.
      </EmptyNote>
    );
  }

  return (
    <div className="flex flex-col gap-2.5">
      {buckets.map((bucket) => (
        <div key={bucket.label}>
          <WilsonBar
            label={`${bucket.label} (${bucket.rangeLow.toFixed(0)}-${bucket.rangeHigh.toFixed(0)})`}
            rate={bucket.record.hitRate}
            low={bucket.record.wilson?.low ?? null}
            high={bucket.record.wilson?.high ?? null}
            sampleSize={bucket.record.decided}
            barColor="#16a34a"
          />
          <div className="ml-[172px] text-[11px] text-fgSubtle">
            price CLV {formatSignedPoints(bucket.priceClv.averagePriceClv)} &middot; measured {bucket.priceClv.measured}
          </div>
        </div>
      ))}
    </div>
  );
}

function CalibrationSection({ bins, readiness }: { bins: CalibrationBin[]; readiness: SampleReadiness }) {
  if (!bins.length) {
    return readiness.sampleSize === 0 ? (
      <EmptyNote>No decided picks carry a model probability yet.</EmptyNote>
    ) : (
      <EmptyNote>
        {readiness.sampleSize} decided pick{readiness.sampleSize === 1 ? '' : 's'} with model_prob_pick so far --
        need at least {readiness.minimumSampleSize} to split into deciles without most bins sitting on 0-1 picks.
      </EmptyNote>
    );
  }

  const totalSample = bins.reduce((sum, bin) => sum + bin.sampleSize, 0);

  return (
    <div className="flex flex-col gap-2">
      {bins.map((bin) => (
        <WilsonBar
          key={bin.label}
          label={`${(bin.predictedLow * 100).toFixed(0)}-${(bin.predictedHigh * 100).toFixed(0)}%`}
          rate={bin.realizedRate}
          low={null}
          high={null}
          sampleSize={bin.sampleSize}
          barColor="#3B82F6"
        />
      ))}
      <div className="mt-1 text-[11px] text-fgSubtle">
        n = {totalSample.toLocaleString()} decided picks carrying model_prob_pick
      </div>
    </div>
  );
}

function resultTone(status?: string | null) {
  if (status === 'cashed') return 'text-green500';
  if (status === 'lost') return 'text-graphBarUnder';
  return 'text-fgSubtle';
}

function RecentPicksTable({ rows }: { rows: PickLedgerRow[] }) {
  if (!rows.length) {
    return <EmptyNote>No graded picks match these filters.</EmptyNote>;
  }

  return (
    <div className="-mx-4 overflow-x-auto">
      <table className="w-full min-w-[560px] border-collapse text-[11px]">
        <thead>
          <tr className="text-left text-fgSubtle">
            <th className="px-4 py-1.5 font-semibold">Date</th>
            <th className="px-2 py-1.5 font-semibold">Player</th>
            <th className="px-2 py-1.5 font-semibold">Pick</th>
            <th className="px-2 py-1.5 font-semibold">Book</th>
            <th className="px-2 py-1.5 font-semibold">Origin</th>
            <th className="px-2 py-1.5 font-semibold">Result</th>
            <th className="px-4 py-1.5 text-right font-semibold">Edge</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.recommendation_key} className="border-t border-borderMedium/60 text-white">
              <td className="px-4 py-1.5 text-fgSubtle">{row.game_date}</td>
              <td className="px-2 py-1.5">{row.player_name ?? '—'}</td>
              <td className="px-2 py-1.5 text-fgSubtle">
                {row.stat_type} {row.pick} {row.line ?? ''}
              </td>
              <td className="px-2 py-1.5 uppercase text-fgSubtle">{row.sportsbook ?? '—'}</td>
              <td className="px-2 py-1.5 text-fgSubtle">{row.origin ?? '—'}</td>
              <td className={`px-2 py-1.5 font-semibold capitalize ${resultTone(row.result_status)}`}>
                {row.result_status ?? '—'}
              </td>
              <td className="px-4 py-1.5 text-right font-chakra tabular-nums">{row.edge_score?.toFixed(1) ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FilterSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string | null;
  options: string[];
  onChange: (value: string | null) => void;
}) {
  return (
    <div className="relative min-w-[110px] flex-1">
      <label className="sr-only">{label}</label>
      <select
        value={value ?? ''}
        onChange={(event) => onChange(event.target.value || null)}
        className="h-8 w-full appearance-none rounded-md border border-borderMedium bg-bgCanvas pl-2.5 pr-7 text-[11px] font-semibold text-white outline-none transition-colors focus:border-blue500"
      >
        <option value="">{label}: All</option>
        {options.map((option) => (
          <option key={option} value={option}>{option}</option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute right-2 top-1/2 h-3 w-3 -translate-y-1/2 text-fgSubtle" />
    </div>
  );
}

function PassphraseGate({ onSubmit, error, isSubmitting }: {
  onSubmit: (passphrase: string) => void;
  error: string | null;
  isSubmitting: boolean;
}) {
  const [passphrase, setPassphrase] = useState('');

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (passphrase) onSubmit(passphrase);
      }}
      className="flex flex-col items-center gap-4 px-6 py-16 text-center"
    >
      <div className="flex h-11 w-11 items-center justify-center rounded-full border border-borderMedium bg-bgElevation1">
        <Lock className="h-4 w-4 text-fgSubtle" />
      </div>
      <div className="text-sm text-fgSubtle">Operator access required.</div>
      <input
        type="password"
        autoFocus
        value={passphrase}
        onChange={(event) => setPassphrase(event.target.value)}
        placeholder="Passphrase"
        className="w-full max-w-[280px] rounded-lg border border-borderMedium bg-bgCanvas px-3 py-2 text-center text-sm text-white outline-none transition-colors focus:border-blue500"
      />
      {error && <div className="text-xs text-graphBarUnder">{error}</div>}
      <button
        type="submit"
        disabled={isSubmitting || !passphrase}
        className="w-full max-w-[280px] rounded-lg bg-blue500 px-3 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue600 disabled:cursor-default disabled:opacity-60"
      >
        {isSubmitting ? 'Checking…' : 'Unlock'}
      </button>
    </form>
  );
}

/**
 * Operator-only panel: "is the Signal Score ordering anything?" There is no
 * visible entry point for this -- it opens on a hidden keyboard shortcut
 * behind VITE_SHOW_TRACK_RECORD -- and a short-TTL signed token (minted via a
 * passphrase, never inlined or persisted) gates the data itself. A 61.7% hit
 * rate with no CLV evidence behind it is not a publishable claim; this
 * panel's job is to be trustworthy, not flattering.
 */
export const TrackRecordPanel: React.FC<TrackRecordPanelProps> = ({ isOpen, onClose }) => {
  const [operatorToken, setOperatorToken] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [isAuthenticating, setIsAuthenticating] = useState(false);
  const [summary, setSummary] = useState<TrackRecordSummary | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);

  const handleUnlock = useCallback(async (passphrase: string) => {
    setIsAuthenticating(true);
    setAuthError(null);
    try {
      const { operatorToken: token } = await requestOperatorAccess(passphrase);
      setOperatorToken(token);
    } catch {
      setAuthError('Could not unlock. Check the passphrase and try again.');
    } finally {
      setIsAuthenticating(false);
    }
  }, []);

  const loadSummary = useCallback(async (token: string, activeFilters: Filters) => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const data = await fetchTrackRecord(token, activeFilters);
      setSummary(data);
    } catch (error) {
      // Clear the token on a rejected one, or the panel is stuck until a page reload:
      // the effect re-fires with the same dead token and the unlock form never returns,
      // because it is gated on operatorToken being null. This fires on every natural
      // 10-minute expiry, not only when API_SIGNING_SECRET is rotated.
      //
      // 404, not 403: /api/track-record answers every failure with notFound()
      // (track-record.ts:23) so an outsider cannot tell the panel exists. That makes a
      // rejected token indistinguishable from a rate limit here, so a throttled request
      // also drops back to the unlock form -- the alternative is being stuck forever,
      // and the route is deliberately built not to tell us which it was.
      if (error instanceof Error && error.message.includes('[network] 404')) {
        setOperatorToken(null);
        setLoadError('Session expired. Unlock again to continue.');
      } else {
        setLoadError('Could not load the track record.');
      }
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen && operatorToken) {
      loadSummary(operatorToken, filters);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, operatorToken, filters.origin, filters.sportsbook, filters.statType]);

  useEffect(() => {
    if (!isOpen) {
      setAuthError(null);
      setLoadError(null);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      return undefined;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  const filterOptions = useMemo(
    () => summary?.filterOptions ?? { origins: [], sportsbooks: [], statTypes: [] },
    [summary],
  );
  const hasAnyData = Boolean(summary && (summary.priceClv.measured > 0 || summary.record.decided > 0));

  if (!isOpen) {
    return null;
  }

  return createPortal(
    <>
      <button
        type="button"
        aria-label="Close track record"
        className="fixed inset-0 z-[65] bg-black/50 backdrop-blur-sm"
        onClick={onClose}
      />
      <div className="fixed inset-y-0 right-0 z-[70] flex w-full max-w-[560px] p-2 sm:p-4">
        <section className="flex w-full flex-col overflow-hidden rounded-card border border-borderMedium bg-bgElevation0 shadow-2xl">
          <div className="flex items-start justify-between gap-4 border-b border-borderMedium px-4 py-4 sm:px-5">
            <div className="min-w-0">
              <div className="text-[10px] font-bold uppercase tracking-[0.18em] text-fgSubtle">
                Operator
              </div>
              <h2 className="mt-1 text-lg font-bold text-white sm:text-xl">Track Record</h2>
              {operatorToken && (
                <p className="mt-1 max-w-sm text-[12px] leading-5 text-fgSubtle">
                  Price CLV, win rate and calibration over every published pick.
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-borderMedium bg-bgCanvas text-gray-400 transition-colors hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto custom-scrollbar">
            {!operatorToken ? (
              <PassphraseGate onSubmit={handleUnlock} error={authError} isSubmitting={isAuthenticating} />
            ) : (
              <div className="flex flex-col gap-3 p-4 sm:p-5">
                {loadError && (
                  <div className="rounded-lg border border-graphBarUnder/30 bg-graphBarUnder/10 px-3 py-2 text-[12px] text-graphBarUnder">
                    {loadError}
                  </div>
                )}
                {isLoading && !summary && (
                  <div className="py-10 text-center text-[13px] text-fgSubtle">Loading…</div>
                )}

                {summary && !hasAnyData && (
                  <SectionCard title="No data yet">
                    <EmptyNote>
                      The pick ledger has no priced or graded rows yet. Either the
                      Supabase migration hasn&apos;t been applied, nothing has been
                      backfilled, or no refresh has published a pick since this
                      shipped. Run <code className="text-white">backend/scripts/backfill_pick_ledger.py</code> or
                      wait for the next live refresh.
                    </EmptyNote>
                  </SectionCard>
                )}

                {summary && hasAnyData && (
                  <>
                    <SectionCard title="Price CLV">
                      <div className="flex gap-2">
                        <StatTile
                          label="Avg price CLV"
                          value={formatSignedPoints(summary.priceClv.averagePriceClv)}
                          sub={`${summary.priceClv.measured} measured`}
                          tone={toneForSign(summary.priceClv.averagePriceClv)}
                        />
                        <StatTile
                          label="Beat the close"
                          value={formatPercent(summary.priceClv.beatCloseRate)}
                        />
                        <StatTile
                          label="De-vigged"
                          value={String(summary.priceClv.deviggedCount)}
                          sub="two-sided"
                        />
                      </div>
                    </SectionCard>

                    <SectionCard title="Record">
                      <WilsonBar
                        label="Hit rate"
                        rate={summary.record.hitRate}
                        low={summary.record.wilson?.low ?? null}
                        high={summary.record.wilson?.high ?? null}
                        sampleSize={summary.record.decided}
                        barColor="#16a34a"
                      />
                      <div className="ml-[172px] mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-fgSubtle">
                        <span className="font-chakra tabular-nums text-white">{summary.record.cashed}-{summary.record.lost}</span>
                        {summary.record.push > 0 && <span>{summary.record.push} push</span>}
                        {summary.record.void > 0 && <span>{summary.record.void} void</span>}
                        <span>ROI {summary.record.roi !== null ? formatPercent(summary.record.roi) : '—'}</span>
                        {summary.record.pending > 0 && <span>{summary.record.pending} pending</span>}
                      </div>
                    </SectionCard>

                    <SectionCard title="Ordering check — by edge_score quantile">
                      <QuantileSection buckets={summary.quantileBuckets} readiness={summary.quantileReadiness} />
                    </SectionCard>

                    <SectionCard title="Calibration — model_prob_pick decile vs. realized">
                      <CalibrationSection bins={summary.calibration} readiness={summary.calibrationReadiness} />
                    </SectionCard>

                    <SectionCard title="Recent graded picks">
                      <div className="mb-3 flex gap-2">
                        <FilterSelect label="Origin" value={filters.origin} options={filterOptions.origins} onChange={(value) => setFilters((prev) => ({ ...prev, origin: value }))} />
                        <FilterSelect label="Book" value={filters.sportsbook} options={filterOptions.sportsbooks} onChange={(value) => setFilters((prev) => ({ ...prev, sportsbook: value }))} />
                        <FilterSelect label="Stat" value={filters.statType} options={filterOptions.statTypes} onChange={(value) => setFilters((prev) => ({ ...prev, statType: value }))} />
                      </div>
                      <RecentPicksTable rows={summary.recentRows} />
                    </SectionCard>
                  </>
                )}
              </div>
            )}
          </div>
        </section>
      </div>
    </>,
    document.body,
  );
};
