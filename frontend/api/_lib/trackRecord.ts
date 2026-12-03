/**
 * Pure aggregation over `pick_ledger` rows for the operator track-record panel.
 *
 * No I/O here on purpose -- `dashboardData.fetchTrackRecordPayload` does the
 * Supabase read and hands this module plain rows, so every function here is
 * testable with `frontend/scripts/verify_track_record.ts` the same way
 * `verify_similar_players.ts` guards `utils/similarPlayers.ts` (no frontend
 * test runner exists in this repo; that script is the TDD harness).
 *
 * The de-vig/price-CLV math mirrors `backend/prop_modeling/market_prices.py`
 * and `backend/utils/edge_score.py:_closing_price_value`. It is duplicated
 * rather than shared because there is no module boundary between the Python
 * backend and this TypeScript frontend -- the same tradeoff `market_prices.py`
 * itself documents for the two `_american_to_implied` copies it replaced.
 * Keep the sign convention identical to the Python side: price_clv =
 * published fair probability minus closing fair probability; positive means
 * the published price was better than the close.
 */

export type PickLedgerRow = {
  game_date: string;
  recommendation_key: string;
  player_id?: number | null;
  player_name?: string | null;
  team?: string | null;
  opponent?: string | null;
  game_id?: string | null;
  stat_type?: string | null;
  pick?: string | null;
  sportsbook?: string | null;
  line?: number | null;
  odds?: number | null;
  opposite_odds?: number | null;
  edge_score?: number | null;
  confidence?: number | null;
  model_prob_pick?: number | null;
  market_prob_pick?: number | null;
  origin?: string | null;
  first_logged_at?: string | null;
  refresh_label?: string | null;
  closing_line?: number | null;
  closing_odds?: number | null;
  closing_opposite_odds?: number | null;
  result_status?: string | null;
  final_value?: number | null;
  result_note?: string | null;
  graded_at?: string | null;
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function americanToImplied(odds: number | null | undefined): number | null {
  if (!isFiniteNumber(odds) || odds === 0) {
    return null;
  }
  return odds > 0 ? 100 / (odds + 100) : Math.abs(odds) / (Math.abs(odds) + 100);
}

function noVigProbability(sideImplied: number | null, oppositeImplied: number | null): number | null {
  if (sideImplied === null || oppositeImplied === null) {
    return null;
  }
  const denominator = sideImplied + oppositeImplied;
  return denominator > 0 ? sideImplied / denominator : null;
}

function noVigFromAmerican(sideOdds: number | null | undefined, oppositeOdds: number | null | undefined): number | null {
  return noVigProbability(americanToImplied(sideOdds), americanToImplied(oppositeOdds));
}

function payoutDecimal(odds: number | null | undefined): number | null {
  if (!isFiniteNumber(odds) || odds === 0) {
    return null;
  }
  return odds > 0 ? odds / 100 : 100 / Math.abs(odds);
}

export type PriceValue = {
  available: boolean;
  publishedProb: number | null;
  closingProb: number | null;
  priceClv: number | null;
  beatClose: boolean;
  devigged: boolean | null;
};

const BLANK_PRICE_VALUE: PriceValue = {
  available: false,
  publishedProb: null,
  closingProb: null,
  priceClv: null,
  beatClose: false,
  devigged: null,
};

/** The pick side's price taken vs. the close, in fair-probability points. */
export function closingPriceValue(row: PickLedgerRow): PriceValue {
  if (!isFiniteNumber(row.odds) || !isFiniteNumber(row.closing_odds)) {
    return BLANK_PRICE_VALUE;
  }

  const devigPublished = noVigFromAmerican(row.odds, row.opposite_odds);
  const devigClosing = noVigFromAmerican(row.closing_odds, row.closing_opposite_odds);

  let publishedProb: number | null;
  let closingProb: number | null;
  let devigged: boolean;

  if (devigPublished !== null && devigClosing !== null) {
    publishedProb = devigPublished;
    closingProb = devigClosing;
    devigged = true;
  } else {
    publishedProb = americanToImplied(row.odds);
    closingProb = americanToImplied(row.closing_odds);
    devigged = false;
  }

  if (publishedProb === null || closingProb === null) {
    return BLANK_PRICE_VALUE;
  }

  const priceClv = publishedProb - closingProb;
  return {
    available: true,
    publishedProb,
    closingProb,
    priceClv,
    beatClose: priceClv > 0,
    devigged,
  };
}

export type WilsonInterval = { low: number; high: number };

/** 95% Wilson score interval. Never render a hit rate without this next to it. */
export function wilsonInterval(successes: number, total: number, z = 1.959963984540054): WilsonInterval | null {
  if (total <= 0 || successes < 0 || successes > total) {
    return null;
  }
  const p = successes / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const center = p + z2 / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total));
  return {
    low: Math.max(0, (center - margin) / denominator),
    high: Math.min(1, (center + margin) / denominator),
  };
}

export type RecordSummary = {
  decided: number;
  cashed: number;
  lost: number;
  push: number;
  void: number;
  pending: number;
  hitRate: number | null;
  wilson: WilsonInterval | null;
  roi: number | null;
};

/** W-L-P-void-pending breakdown, hit rate with its Wilson interval, and ROI at
 *  the published price. Push/void never enter the stake -- neither side ever
 *  had action, so counting them would understate variance either direction. */
export function computeRecordSummary(rows: PickLedgerRow[]): RecordSummary {
  let cashed = 0;
  let lost = 0;
  let push = 0;
  let voided = 0;
  let pending = 0;
  let profitUnits = 0;
  let stakedUnits = 0;

  for (const row of rows) {
    switch (row.result_status) {
      case 'cashed':
        cashed += 1;
        break;
      case 'lost':
        lost += 1;
        break;
      case 'push':
        push += 1;
        break;
      case 'void':
        voided += 1;
        break;
      default:
        pending += 1;
        break;
    }

    if (row.result_status === 'cashed') {
      const payout = payoutDecimal(row.odds);
      if (payout !== null) {
        profitUnits += payout;
        stakedUnits += 1;
      }
    } else if (row.result_status === 'lost') {
      profitUnits -= 1;
      stakedUnits += 1;
    }
  }

  const decided = cashed + lost;
  return {
    decided,
    cashed,
    lost,
    push,
    void: voided,
    pending,
    hitRate: decided > 0 ? cashed / decided : null,
    wilson: decided > 0 ? wilsonInterval(cashed, decided) : null,
    roi: stakedUnits > 0 ? profitUnits / stakedUnits : null,
  };
}

export type PriceClvSummary = {
  measured: number;
  beatClose: number;
  beatCloseRate: number | null;
  averagePriceClv: number | null;
  deviggedCount: number;
};

const BLANK_PRICE_CLV_SUMMARY: PriceClvSummary = {
  measured: 0,
  beatClose: 0,
  beatCloseRate: null,
  averagePriceClv: null,
  deviggedCount: 0,
};

/** Beat-the-close rate on price across a set of rows. Measurable even for a
 *  pick that was never graded -- the closing price lands on every live tick,
 *  independent of the result. */
export function computePriceClvSummary(rows: PickLedgerRow[]): PriceClvSummary {
  const values = rows.map(closingPriceValue).filter((value) => value.available);
  if (!values.length) {
    return BLANK_PRICE_CLV_SUMMARY;
  }

  const beatClose = values.filter((value) => value.beatClose).length;
  const totalClv = values.reduce((sum, value) => sum + (value.priceClv ?? 0), 0);
  const deviggedCount = values.filter((value) => value.devigged).length;

  return {
    measured: values.length,
    beatClose,
    beatCloseRate: beatClose / values.length,
    averagePriceClv: totalClv / values.length,
    deviggedCount,
  };
}

export type QuantileBucket = {
  label: string;
  rangeLow: number;
  rangeHigh: number;
  record: RecordSummary;
  priceClv: PriceClvSummary;
};

/** Hit rate and price CLV by edge_score QUANTILE bucket, not fixed bins.
 *  Fixed 5-point bins hide the ordering question this exists to answer when
 *  most of the sample sits in one or two bins -- see CLAUDE.md's own measured
 *  example (70-80 reading worse than 70-75 vs 75-80 split by a fixed line). */
export function bucketByEdgeScoreQuantile(rows: PickLedgerRow[], bucketCount = 5): QuantileBucket[] {
  const scored = rows.filter((row) => isFiniteNumber(row.edge_score));
  if (!scored.length) {
    return [];
  }

  const sorted = [...scored].sort((a, b) => (a.edge_score as number) - (b.edge_score as number));
  const total = sorted.length;
  const buckets: QuantileBucket[] = [];

  for (let index = 0; index < bucketCount; index += 1) {
    const start = Math.floor((index * total) / bucketCount);
    const end = Math.floor(((index + 1) * total) / bucketCount);
    const slice = sorted.slice(start, end);
    if (!slice.length) {
      continue;
    }

    const scores = slice.map((row) => row.edge_score as number);
    buckets.push({
      label: `Q${index + 1}`,
      rangeLow: Math.min(...scores),
      rangeHigh: Math.max(...scores),
      record: computeRecordSummary(slice),
      priceClv: computePriceClvSummary(slice),
    });
  }

  return buckets;
}

export type CalibrationBin = {
  label: string;
  predictedLow: number;
  predictedHigh: number;
  sampleSize: number;
  realizedRate: number | null;
};

/** model_prob_pick decile vs. realized rate, on the subset that carries a
 *  decided result and a recorded probability. */
export function computeCalibrationBins(rows: PickLedgerRow[], binCount = 10): CalibrationBin[] {
  const withProbability = rows.filter((row) => (
    isFiniteNumber(row.model_prob_pick)
    && (row.result_status === 'cashed' || row.result_status === 'lost')
  ));
  if (!withProbability.length) {
    return [];
  }

  const sorted = [...withProbability].sort(
    (a, b) => (a.model_prob_pick as number) - (b.model_prob_pick as number),
  );
  const total = sorted.length;
  const bins: CalibrationBin[] = [];

  for (let index = 0; index < binCount; index += 1) {
    const start = Math.floor((index * total) / binCount);
    const end = Math.floor(((index + 1) * total) / binCount);
    const slice = sorted.slice(start, end);
    if (!slice.length) {
      continue;
    }

    const probabilities = slice.map((row) => row.model_prob_pick as number);
    const cashed = slice.filter((row) => row.result_status === 'cashed').length;
    bins.push({
      label: `D${index + 1}`,
      predictedLow: Math.min(...probabilities),
      predictedHigh: Math.max(...probabilities),
      sampleSize: slice.length,
      realizedRate: cashed / slice.length,
    });
  }

  return bins;
}

export type TrackRecordFilters = {
  origin?: string | null;
  sportsbook?: string | null;
  statType?: string | null;
};

export function filterRows(rows: PickLedgerRow[], filters: TrackRecordFilters): PickLedgerRow[] {
  return rows.filter((row) => (
    (!filters.origin || row.origin === filters.origin)
    && (!filters.sportsbook || row.sportsbook === filters.sportsbook)
    && (!filters.statType || row.stat_type === filters.statType)
  ));
}

function distinctSorted(values: Array<string | null | undefined>): string[] {
  return Array.from(new Set(values.filter((value): value is string => Boolean(value)))).sort();
}

/** Raw rows exposed to the client are capped hard, with no offset/cursor
 *  parameter -- see frontend/api/track-record.ts. Aggregates have no cap. */
export const RECENT_ROWS_CAP = 100;

export type SampleReadiness = {
  /** Rows actually eligible for this breakdown (has edge_score, or has
   *  model_prob_pick + a decided result). */
  sampleSize: number;
  /** Rows per bucket/bin this breakdown is using -- shrinks with sampleSize. */
  bucketCount: number;
  /** The bucketCount below which the breakdown is suppressed entirely,
   *  because a 1-bucket "breakdown" is just the aggregate already shown in
   *  the Record section above it. */
  minimumBucketCount: number;
  /** The sampleSize at which bucketCount first reaches minimumBucketCount --
   *  what the UI tells the operator they're waiting on. */
  minimumSampleSize: number;
};

const MIN_PER_QUANTILE_BUCKET = 4;
const MAX_QUANTILE_BUCKETS = 5;
const MIN_PER_CALIBRATION_BIN = 4;
const MAX_CALIBRATION_BINS = 10;

/** How many buckets a sample this size can support without most of them
 *  holding 0-1 rows -- e.g. CLAUDE.md's own example of a 5-point edge_score
 *  bin reading worse than its two halves split differently, because the
 *  split line fell inside a thin sample. Caps at `maxBuckets`, floors at 1
 *  (a lone bucket means "not enough yet", handled by the caller). */
function adaptiveBucketCount(sampleSize: number, maxBuckets: number, minPerBucket: number): number {
  if (sampleSize < minPerBucket) {
    return 1;
  }
  return Math.max(1, Math.min(maxBuckets, Math.floor(sampleSize / minPerBucket)));
}

export type TrackRecordSummary = {
  record: RecordSummary;
  priceClv: PriceClvSummary;
  quantileBuckets: QuantileBucket[];
  quantileReadiness: SampleReadiness;
  calibration: CalibrationBin[];
  calibrationReadiness: SampleReadiness;
  recentRows: PickLedgerRow[];
  filterOptions: {
    origins: string[];
    sportsbooks: string[];
    statTypes: string[];
  };
};

export function summarizeTrackRecord(rows: PickLedgerRow[], filters: TrackRecordFilters = {}): TrackRecordSummary {
  const filtered = filterRows(rows, filters);
  const graded = filtered.filter((row) => row.result_status && row.result_status !== 'pending');
  const recentRows = [...graded]
    .sort((a, b) => String(b.graded_at ?? '').localeCompare(String(a.graded_at ?? '')))
    .slice(0, RECENT_ROWS_CAP);

  const scoredCount = graded.filter((row) => isFiniteNumber(row.edge_score)).length;
  const quantileBucketCount = adaptiveBucketCount(scoredCount, MAX_QUANTILE_BUCKETS, MIN_PER_QUANTILE_BUCKET);
  const quantileReadiness: SampleReadiness = {
    sampleSize: scoredCount,
    bucketCount: quantileBucketCount,
    minimumBucketCount: 2,
    minimumSampleSize: 2 * MIN_PER_QUANTILE_BUCKET,
  };

  const withProbCount = graded.filter((row) => (
    isFiniteNumber(row.model_prob_pick)
    && (row.result_status === 'cashed' || row.result_status === 'lost')
  )).length;
  const calibrationBinCount = adaptiveBucketCount(withProbCount, MAX_CALIBRATION_BINS, MIN_PER_CALIBRATION_BIN);
  const calibrationReadiness: SampleReadiness = {
    sampleSize: withProbCount,
    bucketCount: calibrationBinCount,
    minimumBucketCount: 2,
    minimumSampleSize: 2 * MIN_PER_CALIBRATION_BIN,
  };

  return {
    record: computeRecordSummary(graded),
    // Price CLV is measured over every filtered row, graded or not -- the
    // closing price lands every live tick regardless of whether the pick was
    // ever resolved.
    priceClv: computePriceClvSummary(filtered),
    // A 1-bucket "breakdown" is the aggregate already shown in Record, so it
    // is suppressed (empty array) rather than rendered as a single bar.
    quantileBuckets: quantileBucketCount >= quantileReadiness.minimumBucketCount
      ? bucketByEdgeScoreQuantile(graded, quantileBucketCount)
      : [],
    quantileReadiness,
    calibration: calibrationBinCount >= calibrationReadiness.minimumBucketCount
      ? computeCalibrationBins(graded, calibrationBinCount)
      : [],
    calibrationReadiness,
    recentRows,
    filterOptions: {
      origins: distinctSorted(rows.map((row) => row.origin)),
      sportsbooks: distinctSorted(rows.map((row) => row.sportsbook)),
      statTypes: distinctSorted(rows.map((row) => row.stat_type)),
    },
  };
}
