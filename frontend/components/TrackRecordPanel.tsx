import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { CalibrationBin, PickLedgerRow, QuantileBucket, TrackRecordSummary } from '../types';
import { colors } from '../utils/propsmadness_colors';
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
  return points > 0 ? `+${formatted} pp` : `${formatted} pp`;
}

function formatCount(value: number) {
  return value.toLocaleString();
}

/** A single horizontal bar with a Wilson-interval whisker, hand-drawn SVG --
 *  this repo has no chart library (see BarChart.tsx). */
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
  const width = 240;
  const height = 28;
  const scaleX = (value: number) => Math.max(0, Math.min(width, value * width));

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
      <div style={{ width: 92, fontSize: 11, color: colors.fgSubtle, flexShrink: 0 }}>{label}</div>
      <svg width={width} height={height} style={{ flexShrink: 0 }}>
        <rect x={0} y={height / 2 - 4} width={width} height={8} rx={4} fill={colors.bgElevation2} />
        {rate !== null && (
          <rect x={0} y={height / 2 - 4} width={scaleX(rate)} height={8} rx={4} fill={barColor} />
        )}
        {low !== null && high !== null && (
          <>
            <line x1={scaleX(low)} x2={scaleX(high)} y1={height / 2} y2={height / 2} stroke={colors.fgDefault} strokeWidth={1.5} />
            <line x1={scaleX(low)} x2={scaleX(low)} y1={height / 2 - 4} y2={height / 2 + 4} stroke={colors.fgDefault} strokeWidth={1.5} />
            <line x1={scaleX(high)} x2={scaleX(high)} y1={height / 2 - 4} y2={height / 2 + 4} stroke={colors.fgDefault} strokeWidth={1.5} />
          </>
        )}
      </svg>
      <div style={{ fontSize: 12, color: colors.fgDefault, fontWeight: 600, minWidth: 56 }}>
        {formatPercent(rate)}
      </div>
      <div style={{ fontSize: 11, color: colors.fgSubtle }}>n={formatCount(sampleSize)}</div>
    </div>
  );
}

function QuantileSection({ buckets }: { buckets: QuantileBucket[] }) {
  if (!buckets.length) {
    return <div style={{ fontSize: 12, color: colors.fgSubtle }}>Not enough scored picks yet.</div>;
  }

  return (
    <div>
      {buckets.map((bucket) => (
        <div key={bucket.label} style={{ marginBottom: 10 }}>
          <WilsonBar
            label={`${bucket.label} (${bucket.rangeLow.toFixed(0)}–${bucket.rangeHigh.toFixed(0)})`}
            rate={bucket.record.hitRate}
            low={bucket.record.wilson?.low ?? null}
            high={bucket.record.wilson?.high ?? null}
            sampleSize={bucket.record.decided}
            barColor={colors.graphBarOver}
          />
          <div style={{ marginLeft: 102, fontSize: 11, color: colors.fgSubtle }}>
            price CLV {formatSignedPoints(bucket.priceClv.averagePriceClv)} (measured {bucket.priceClv.measured})
          </div>
        </div>
      ))}
    </div>
  );
}

function CalibrationSection({ bins }: { bins: CalibrationBin[] }) {
  if (!bins.length) {
    return <div style={{ fontSize: 12, color: colors.fgSubtle }}>No decided picks carry a model probability yet.</div>;
  }

  return (
    <div>
      {bins.map((bin) => (
        <WilsonBar
          key={bin.label}
          label={`${(bin.predictedLow * 100).toFixed(0)}–${(bin.predictedHigh * 100).toFixed(0)}%`}
          rate={bin.realizedRate}
          low={null}
          high={null}
          sampleSize={bin.sampleSize}
          barColor={colors.blue500}
        />
      ))}
      <div style={{ fontSize: 11, color: colors.fgSubtle, marginTop: 4 }}>
        n = {formatCount(bins.reduce((sum, bin) => sum + bin.sampleSize, 0))} decided picks carrying model_prob_pick
      </div>
    </div>
  );
}

function RecentPicksTable({ rows }: { rows: PickLedgerRow[] }) {
  if (!rows.length) {
    return <div style={{ fontSize: 12, color: colors.fgSubtle }}>No graded picks match these filters.</div>;
  }

  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', fontSize: 11, borderCollapse: 'collapse' }}>
        <thead>
          <tr style={{ color: colors.fgSubtle, textAlign: 'left' }}>
            <th style={{ padding: '4px 8px' }}>Date</th>
            <th style={{ padding: '4px 8px' }}>Player</th>
            <th style={{ padding: '4px 8px' }}>Pick</th>
            <th style={{ padding: '4px 8px' }}>Book</th>
            <th style={{ padding: '4px 8px' }}>Origin</th>
            <th style={{ padding: '4px 8px' }}>Result</th>
            <th style={{ padding: '4px 8px' }}>Edge</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.recommendation_key} style={{ borderTop: `1px solid ${colors.borderMedium}`, color: colors.fgDefault }}>
              <td style={{ padding: '4px 8px' }}>{row.game_date}</td>
              <td style={{ padding: '4px 8px' }}>{row.player_name ?? '—'}</td>
              <td style={{ padding: '4px 8px' }}>
                {row.stat_type} {row.pick} {row.line ?? ''}
              </td>
              <td style={{ padding: '4px 8px' }}>{row.sportsbook ?? '—'}</td>
              <td style={{ padding: '4px 8px' }}>{row.origin ?? '—'}</td>
              <td
                style={{
                  padding: '4px 8px',
                  color: row.result_status === 'cashed' ? colors.green500 : (row.result_status === 'lost' ? colors.graphBarUnder : colors.fgSubtle),
                  fontWeight: 600,
                }}
              >
                {row.result_status ?? '—'}
              </td>
              <td style={{ padding: '4px 8px' }}>{row.edge_score?.toFixed(1) ?? '—'}</td>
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
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, color: colors.fgSubtle }}>
      {label}
      <select
        value={value ?? ''}
        onChange={(event) => onChange(event.target.value || null)}
        style={{
          background: colors.bgElevation1,
          color: colors.fgDefault,
          border: `1px solid ${colors.borderMedium}`,
          borderRadius: 6,
          padding: '4px 8px',
          fontSize: 12,
        }}
      >
        <option value="">All</option>
        {options.map((option) => (
          <option key={option} value={option}>{option}</option>
        ))}
      </select>
    </label>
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
      style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 24 }}
    >
      <div style={{ fontSize: 13, color: colors.fgSubtle }}>Operator access required.</div>
      <input
        type="password"
        autoFocus
        value={passphrase}
        onChange={(event) => setPassphrase(event.target.value)}
        placeholder="Passphrase"
        style={{
          background: colors.bgElevation1,
          color: colors.fgDefault,
          border: `1px solid ${colors.borderMedium}`,
          borderRadius: 6,
          padding: '8px 10px',
          fontSize: 13,
        }}
      />
      {error && <div style={{ fontSize: 12, color: colors.graphBarUnder }}>{error}</div>}
      <button
        type="submit"
        disabled={isSubmitting || !passphrase}
        style={{
          background: colors.blue500,
          color: 'white',
          borderRadius: 6,
          padding: '8px 10px',
          fontSize: 12,
          fontWeight: 600,
          border: 'none',
          cursor: isSubmitting ? 'default' : 'pointer',
          opacity: isSubmitting ? 0.7 : 1,
        }}
      >
        {isSubmitting ? 'Checking…' : 'Unlock'}
      </button>
    </form>
  );
}

/**
 * Operator-only panel: "is the Signal Score ordering anything?" Behind
 * VITE_SHOW_TRACK_RECORD for the entry point and a short-TTL signed token
 * (minted via a passphrase, never inlined or persisted) for the data itself.
 * A 61.7% hit rate with no price-CLV behind it is not a publishable claim --
 * this panel's job is to be trustworthy, not flattering.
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
    } catch {
      setLoadError('Could not load the track record.');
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
      // The token is never persisted, so closing the panel is effectively
      // the only "log out" this needs -- it expires in minutes regardless.
      setAuthError(null);
      setLoadError(null);
    }
  }, [isOpen]);

  const filterOptions = useMemo(() => summary?.filterOptions ?? { origins: [], sportsbooks: [], statTypes: [] }, [summary]);

  if (!isOpen) {
    return null;
  }

  return createPortal(
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 60,
        display: 'flex',
        justifyContent: 'flex-end',
        background: 'rgba(0,0,0,0.5)',
      }}
      onClick={onClose}
    >
      <div
        onClick={(event) => event.stopPropagation()}
        style={{
          width: 'min(640px, 100vw)',
          height: '100%',
          background: colors.bgCanvas,
          borderLeft: `1px solid ${colors.borderMedium}`,
          overflowY: 'auto',
          color: colors.fgDefault,
        }}
      >
        <div style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '16px 20px',
          borderBottom: `1px solid ${colors.borderMedium}`,
          position: 'sticky',
          top: 0,
          background: colors.bgCanvas,
        }}
        >
          <div style={{ fontSize: 14, fontWeight: 700 }}>Track Record</div>
          <button type="button" onClick={onClose} style={{ background: 'none', border: 'none', color: colors.fgSubtle, cursor: 'pointer' }}>
            <X size={18} />
          </button>
        </div>

        {!operatorToken ? (
          <PassphraseGate onSubmit={handleUnlock} error={authError} isSubmitting={isAuthenticating} />
        ) : (
          <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 24 }}>
            {loadError && <div style={{ fontSize: 12, color: colors.graphBarUnder }}>{loadError}</div>}
            {isLoading && !summary && <div style={{ fontSize: 12, color: colors.fgSubtle }}>Loading…</div>}

            {summary && (
              <>
                <section>
                  <div style={{ fontSize: 11, fontWeight: 700, color: colors.fgSubtle, marginBottom: 8, textTransform: 'uppercase', letterSpacing: 0.4 }}>
                    Price CLV
                  </div>
                  <div style={{ display: 'flex', gap: 24 }}>
                    <div>
                      <div style={{ fontSize: 20, fontWeight: 700 }}>{formatSignedPoints(summary.priceClv.averagePriceClv)}</div>
                      <div style={{ fontSize: 11, color: colors.fgSubtle }}>avg, {formatCount(summary.priceClv.measured)} measured</div>
                    </div>
                    <div>
                      <div style={{ fontSize: 20, fontWeight: 700 }}>{formatPercent(summary.priceClv.beatCloseRate)}</div>
                      <div style={{ fontSize: 11, color: colors.fgSubtle }}>beat the close</div>
                    </div>
                    <div>
                      <div style={{ fontSize: 20, fontWeight: 700 }}>{formatCount(summary.priceClv.deviggedCount)}</div>
                      <div style={{ fontSize: 11, color: colors.fgSubtle }}>de-vigged (two-sided)</div>
                    </div>
                  </div>
                </section>

                <section>
                  <div style={{ fontSize: 11, fontWeight: 700, color: colors.fgSubtle, marginBottom: 8, textTransform: 'uppercase', letterSpacing: 0.4 }}>
                    Record
                  </div>
                  <WilsonBar
                    label="Hit rate"
                    rate={summary.record.hitRate}
                    low={summary.record.wilson?.low ?? null}
                    high={summary.record.wilson?.high ?? null}
                    sampleSize={summary.record.decided}
                    barColor={colors.graphBarOver}
                  />
                  <div style={{ fontSize: 11, color: colors.fgSubtle, marginLeft: 102 }}>
                    {summary.record.cashed}-{summary.record.lost}
                    {summary.record.push ? ` (${summary.record.push} push)` : ''}
                    {summary.record.void ? ` (${summary.record.void} void)` : ''}
                    {' · ROI '}{summary.record.roi !== null ? formatPercent(summary.record.roi) : '—'}
                    {summary.record.pending ? ` · ${summary.record.pending} pending` : ''}
                  </div>
                </section>

                <section>
                  <div style={{ fontSize: 11, fontWeight: 700, color: colors.fgSubtle, marginBottom: 8, textTransform: 'uppercase', letterSpacing: 0.4 }}>
                    Ordering check (by edge_score quantile)
                  </div>
                  <QuantileSection buckets={summary.quantileBuckets} />
                </section>

                <section>
                  <div style={{ fontSize: 11, fontWeight: 700, color: colors.fgSubtle, marginBottom: 8, textTransform: 'uppercase', letterSpacing: 0.4 }}>
                    Calibration (model_prob_pick decile vs. realized)
                  </div>
                  <CalibrationSection bins={summary.calibration} />
                </section>

                <section>
                  <div style={{ fontSize: 11, fontWeight: 700, color: colors.fgSubtle, marginBottom: 8, textTransform: 'uppercase', letterSpacing: 0.4 }}>
                    Recent graded picks
                  </div>
                  <div style={{ display: 'flex', gap: 12, marginBottom: 10, flexWrap: 'wrap' }}>
                    <FilterSelect label="Origin" value={filters.origin} options={filterOptions.origins} onChange={(value) => setFilters((prev) => ({ ...prev, origin: value }))} />
                    <FilterSelect label="Book" value={filters.sportsbook} options={filterOptions.sportsbooks} onChange={(value) => setFilters((prev) => ({ ...prev, sportsbook: value }))} />
                    <FilterSelect label="Stat" value={filters.statType} options={filterOptions.statTypes} onChange={(value) => setFilters((prev) => ({ ...prev, statType: value }))} />
                  </div>
                  <RecentPicksTable rows={summary.recentRows} />
                </section>
              </>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
};
