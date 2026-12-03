import { colors } from './propsmadness_colors';

const ZONE_KEYS = ['left_corner', 'right_corner', 'restricted_area', 'paint', 'mid_range', 'top_key'] as const;
const EMPTY_ZONE_RECORD = { percentage: '0%', makes: '0', rank: '30' };

export function getOppZoneColor(rankStr: string | number) {
  const rank = typeof rankStr === 'string' ? parseInt(rankStr) : rankStr;

  if (!rank || rank < 1 || rank > 30) return colors.neutral1; // Fallback for missing/bad data

  // PropsMadness 5-Tier Scale (1-30) / Bell Curve
  if (rank <= 6) return colors.courtRed;         // Red (Very Tough)
  if (rank <= 10) return colors.courtOrange;     // Orange (Tough)
  if (rank <= 20) return colors.courtYellow;     // Yellow (Neutral Noise)
  if (rank <= 24) return colors.courtLightGreen; // Light Green (Favorable)
  return colors.courtGreen;                      // Green (Highly Favorable)
}

/** Builds a `getZoneColor(percentage)` for a component's own tier cutoffs.
 * `strict: true` matches `> min` instead of `>= min` -- AssistZones and
 * ShootingZones disagree on whether the yellow tier's lower bound is
 * inclusive, and this keeps that difference explicit rather than silently
 * normalizing it.
 */
export function makeZoneColorScale(
  tiers: Array<{ min: number; color: string; strict?: boolean }>,
  fallbackColor: string,
) {
  return function getZoneColor(percentageString: string) {
    const pct = parseInt(percentageString.replace('%', '')) || 0;
    for (const tier of tiers) {
      if (tier.strict ? pct > tier.min : pct >= tier.min) return tier.color;
    }
    return fallbackColor;
  };
}

export function processZoneData(
  zoneData: any,
  getZoneColor: (percentage: string) => string,
  isOppData: boolean = false,
) {
  if (!zoneData) {
    const empty: any = {};
    for (const key of ZONE_KEYS) {
      empty[key] = { ...EMPTY_ZONE_RECORD, color: '#121212' };
    }
    return empty;
  }

  const result: any = {};
  for (const key of ZONE_KEYS) {
    const raw = zoneData[key] || EMPTY_ZONE_RECORD;
    result[key] = {
      percentage: raw.percentage,
      makes: raw.makes,
      rank: raw.rank || '30',
      color: isOppData ? getOppZoneColor(raw.rank || '30') : getZoneColor(raw.percentage),
    };
  }
  return result;
}
