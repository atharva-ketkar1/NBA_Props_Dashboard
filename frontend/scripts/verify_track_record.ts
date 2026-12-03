/**
 * Regression gate for the track-record aggregation math.
 *
 *   cd frontend && npx vite-node scripts/verify_track_record.ts
 *
 * Exits non-zero on any failed assertion. Follows the `verify_similar_players.ts`
 * / `verify_design_tokens.py` convention: a standalone script run by hand,
 * because this repo has no frontend test runner.
 *
 * Covers: the price-CLV sign convention (and its de-vigged vs. one-sided
 * fallback), the Wilson interval, the record/ROI breakdown, quantile
 * bucketing boundaries, calibration binning, and the top-level filter +
 * summary orchestration.
 */

import {
  bucketByEdgeScoreQuantile,
  closingPriceValue,
  computeCalibrationBins,
  computePriceClvSummary,
  computeRecordSummary,
  filterRows,
  PickLedgerRow,
  summarizeTrackRecord,
  wilsonInterval,
} from '../api/_lib/trackRecord';

let failures = 0;

function assertClose(actual: number | null, expected: number, label: string, epsilon = 1e-6) {
  if (actual === null || Math.abs(actual - expected) > epsilon) {
    failures += 1;
    console.error(`FAIL: ${label} -- expected ${expected}, got ${actual}`);
    return;
  }
  console.log(`PASS: ${label}`);
}

function assertEqual(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) {
    failures += 1;
    console.error(`FAIL: ${label} -- expected ${String(expected)}, got ${String(actual)}`);
    return;
  }
  console.log(`PASS: ${label}`);
}

function assertTrue(condition: boolean, label: string) {
  if (!condition) {
    failures += 1;
    console.error(`FAIL: ${label}`);
    return;
  }
  console.log(`PASS: ${label}`);
}

function row(overrides: Partial<PickLedgerRow>): PickLedgerRow {
  return {
    game_date: '2026-12-01',
    recommendation_key: '1|2026-12-01|PTS|over',
    pick: 'over',
    sportsbook: 'dk',
    origin: 'tracker',
    stat_type: 'PTS',
    ...overrides,
  };
}

// --- closingPriceValue --------------------------------------------------

function noVig(sideOdds: number, oppositeOdds: number) {
  const implied = (odds: number) => (odds > 0 ? 100 / (odds + 100) : Math.abs(odds) / (Math.abs(odds) + 100));
  const side = implied(sideOdds);
  const opp = implied(oppositeOdds);
  return side / (side + opp);
}

{
  const published = noVig(-110, -110);
  const closing = noVig(-130, 110);
  const expectedClv = published - closing;
  const value = closingPriceValue(row({ odds: -110, opposite_odds: -110, closing_odds: -130, closing_opposite_odds: 110 }));
  assertTrue(value.available, 'closingPriceValue: devigged pair is available');
  assertTrue(value.devigged === true, 'closingPriceValue: both-sided prices are flagged devigged');
  assertClose(value.priceClv, expectedClv, 'closingPriceValue: price_clv matches published-minus-closing fair prob', 1e-9);
  assertEqual(value.beatClose, expectedClv > 0, 'closingPriceValue: beatClose sign matches price_clv sign');
}

{
  // Missing opposite price on either side: never silently mix populations --
  // falls back to one-sided for BOTH sides, flagged devigged:false.
  const value = closingPriceValue(row({ odds: -110, opposite_odds: null, closing_odds: -130, closing_opposite_odds: 110 }));
  assertTrue(value.available, 'closingPriceValue: one-sided fallback is still available');
  assertEqual(value.devigged, false, 'closingPriceValue: one-sided fallback is flagged devigged:false');
}

{
  const value = closingPriceValue(row({ odds: null, closing_odds: -130 }));
  assertEqual(value.available, false, 'closingPriceValue: missing published odds is unavailable');
}

{
  const value = closingPriceValue(row({ odds: -110, closing_odds: null }));
  assertEqual(value.available, false, 'closingPriceValue: missing closing odds is unavailable');
}

// --- wilsonInterval -------------------------------------------------------

{
  const interval = wilsonInterval(150, 243);
  assertTrue(interval !== null, 'wilsonInterval: returns an interval for a real sample');
  if (interval) {
    assertTrue(interval.low < 150 / 243 && interval.high > 150 / 243, 'wilsonInterval: bounds straddle the point estimate');
    assertTrue(interval.low >= 0 && interval.high <= 1, 'wilsonInterval: bounds stay within [0, 1]');
  }
}

assertEqual(wilsonInterval(0, 0), null, 'wilsonInterval: zero total is null, not division by zero');

// --- computeRecordSummary -------------------------------------------------

{
  const rows = [
    row({ recommendation_key: 'a', result_status: 'cashed', odds: -110 }),
    row({ recommendation_key: 'b', result_status: 'cashed', odds: 120 }),
    row({ recommendation_key: 'c', result_status: 'lost', odds: -110 }),
    row({ recommendation_key: 'd', result_status: 'push' }),
    row({ recommendation_key: 'e', result_status: 'void' }),
    row({ recommendation_key: 'f', result_status: 'pending' }),
  ];
  const summary = computeRecordSummary(rows);
  assertEqual(summary.cashed, 2, 'computeRecordSummary: counts cashed');
  assertEqual(summary.lost, 1, 'computeRecordSummary: counts lost');
  assertEqual(summary.push, 1, 'computeRecordSummary: counts push');
  assertEqual(summary.void, 1, 'computeRecordSummary: counts void');
  assertEqual(summary.pending, 1, 'computeRecordSummary: counts pending');
  assertEqual(summary.decided, 3, 'computeRecordSummary: decided excludes push/void/pending');
  assertClose(summary.hitRate, 2 / 3, 'computeRecordSummary: hit rate is cashed / decided');
  // ROI: +0.909 (cashed @ -110) + 1.2 (cashed @ +120) - 1 (lost @ -110), over 3 staked units.
  assertClose(summary.roi as number, (100 / 110 + 1.2 - 1) / 3, 'computeRecordSummary: ROI at published odds', 1e-6);
}

{
  const summary = computeRecordSummary([]);
  assertEqual(summary.decided, 0, 'computeRecordSummary: empty input has zero decided');
  assertEqual(summary.hitRate, null, 'computeRecordSummary: empty input has null hit rate, not NaN');
  assertEqual(summary.wilson, null, 'computeRecordSummary: empty input has null wilson interval');
}

// --- computePriceClvSummary ------------------------------------------------

{
  const rows = [
    row({ recommendation_key: 'a', odds: -110, opposite_odds: -110, closing_odds: -130, closing_opposite_odds: 110 }),
    row({ recommendation_key: 'b', odds: -105, closing_odds: -115 }), // one-sided
    row({ recommendation_key: 'c', odds: -110 }), // no closing price yet: excluded
  ];
  const summary = computePriceClvSummary(rows);
  assertEqual(summary.measured, 2, 'computePriceClvSummary: only priced rows are measured');
  assertEqual(summary.deviggedCount, 1, 'computePriceClvSummary: devigged count separates the two populations');
}

// --- bucketByEdgeScoreQuantile --------------------------------------------

{
  const rows = Array.from({ length: 10 }, (_, index) => row({
    recommendation_key: `q${index}`,
    edge_score: 50 + index,
    result_status: index % 2 === 0 ? 'cashed' : 'lost',
    odds: -110,
  }));
  const buckets = bucketByEdgeScoreQuantile(rows, 5);
  assertEqual(buckets.length, 5, 'bucketByEdgeScoreQuantile: splits into the requested bucket count');
  assertEqual(buckets.reduce((sum, bucket) => sum + bucket.record.decided, 0), 10, 'bucketByEdgeScoreQuantile: every row lands in exactly one bucket');
  assertTrue(buckets[0].rangeHigh <= buckets[buckets.length - 1].rangeLow, 'bucketByEdgeScoreQuantile: buckets are ordered low to high');
}

assertEqual(bucketByEdgeScoreQuantile([]).length, 0, 'bucketByEdgeScoreQuantile: empty input is an empty array, not a throw');

// --- computeCalibrationBins ------------------------------------------------

{
  const rows = Array.from({ length: 10 }, (_, index) => row({
    recommendation_key: `c${index}`,
    model_prob_pick: 0.5 + index * 0.04,
    result_status: 'cashed',
  }));
  const bins = computeCalibrationBins(rows, 5);
  assertEqual(bins.length, 5, 'computeCalibrationBins: splits into the requested bin count');
  assertEqual(bins.every((bin) => bin.realizedRate === 1), true, 'computeCalibrationBins: an all-cashed subset reads 100% realized');
}

{
  // A pending pick carries no decided result and must not enter calibration.
  const bins = computeCalibrationBins([row({ model_prob_pick: 0.6, result_status: 'pending' })]);
  assertEqual(bins.length, 0, 'computeCalibrationBins: pending picks are excluded entirely');
}

// --- filterRows / summarizeTrackRecord -------------------------------------

{
  const rows = [
    row({ recommendation_key: 'a', origin: 'tracker', sportsbook: 'dk', stat_type: 'PTS' }),
    row({ recommendation_key: 'b', origin: 'preview', sportsbook: 'fd', stat_type: 'AST' }),
  ];
  assertEqual(filterRows(rows, { origin: 'preview' }).length, 1, 'filterRows: filters by origin');
  assertEqual(filterRows(rows, {}).length, 2, 'filterRows: no filters passes everything through');
}

{
  const rows = [
    row({
      recommendation_key: 'a', result_status: 'cashed', odds: -110, opposite_odds: -110,
      closing_odds: -120, closing_opposite_odds: 105, edge_score: 80, model_prob_pick: 0.6,
      graded_at: '2026-12-02T01:00:00Z',
    }),
    row({
      recommendation_key: 'b', result_status: 'pending', odds: -105, origin: 'preview',
    }),
  ];
  const summary = summarizeTrackRecord(rows);
  assertEqual(summary.record.decided, 1, 'summarizeTrackRecord: record counts only graded rows');
  assertEqual(summary.recentRows.length, 1, 'summarizeTrackRecord: recentRows excludes pending picks');
  assertEqual(summary.filterOptions.origins.length, 2, 'summarizeTrackRecord: filterOptions is built from every row, not just graded ones');

  const filtered = summarizeTrackRecord(rows, { origin: 'preview' });
  assertEqual(filtered.record.decided, 0, 'summarizeTrackRecord: a filter with no graded matches reads zero decided');
}

if (failures > 0) {
  console.error(`\n${failures} assertion(s) failed.`);
  process.exit(1);
}

console.log('\nAll track-record aggregation checks passed.');
