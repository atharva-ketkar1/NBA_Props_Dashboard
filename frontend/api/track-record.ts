import { readOperatorToken } from './_lib/access.js';
import { fetchTrackRecordPayload } from './_lib/dashboardData.js';
import { summarizeTrackRecord, TrackRecordFilters } from './_lib/trackRecord.js';
import {
  enforceRateLimit,
  errorResponse,
  jsonResponse,
  methodNotAllowed,
  rejectBrowserNavigation,
  rejectCrossSiteBrowserRequest,
  rejectUnknownAppClient,
} from './_lib/http.js';

export const runtime = 'nodejs';
export const maxDuration = 30;

const OPERATOR_TOKEN_HEADER = 'x-propx-operator';
const KNOWN_QUERY_PARAMS = new Set(['origin', 'sportsbook', 'statType']);
// Loose but bounded: these only ever filter an in-memory array, never reach
// a query string or a shell, and an unrecognized value just matches nothing.
const FILTER_VALUE_PATTERN = /^[A-Za-z0-9_+-]{1,32}$/;

function notFound() {
  const response = errorResponse(404, 'Not found.');
  response.headers.set('X-Robots-Tag', 'noindex');
  return response;
}

function badRequest(message: string) {
  const response = errorResponse(400, message);
  response.headers.set('X-Robots-Tag', 'noindex');
  return response;
}

function parseFilterValue(value: string | null): string | null {
  if (!value) {
    return null;
  }
  return FILTER_VALUE_PATTERN.test(value) ? value : null;
}

async function handleGet(request: Request) {
  const crossSiteResponse = rejectCrossSiteBrowserRequest(request);
  if (crossSiteResponse) {
    return notFound();
  }

  const navigationResponse = rejectBrowserNavigation(request);
  if (navigationResponse) {
    return notFound();
  }

  const clientResponse = rejectUnknownAppClient(request);
  if (clientResponse) {
    return notFound();
  }

  // Tight pre-auth IP gate, cheap to absorb unauthenticated probing. This is
  // a speed bump, not the real control -- see the per-session quota below.
  const ipRateLimitResponse = enforceRateLimit(request, {
    bucket: 'track-record-ip',
    limit: 10,
    windowMs: 60_000,
  });
  if (ipRateLimitResponse) {
    return notFound();
  }

  const operatorToken = request.headers.get(OPERATOR_TOKEN_HEADER) ?? '';
  const operatorSession = operatorToken ? readOperatorToken(request, operatorToken) : null;
  if (!operatorSession) {
    return notFound();
  }

  // The real control: a per-session quota. Unlike the IP bucket above, a
  // session id cannot be rotated for free once minted, and it is keyed off
  // the token itself rather than the (spoofable, per-instance) client IP.
  const sessionRateLimitResponse = enforceRateLimit(request, {
    bucket: `track-record-session:${operatorSession.sessionId}`,
    limit: 30,
    windowMs: 60_000,
  });
  if (sessionRateLimitResponse) {
    return notFound();
  }
  const dailyRateLimitResponse = enforceRateLimit(request, {
    bucket: `track-record-session-daily:${operatorSession.sessionId}`,
    limit: 500,
    windowMs: 24 * 60 * 60_000,
  });
  if (dailyRateLimitResponse) {
    return notFound();
  }

  const url = new URL(request.url);
  for (const key of url.searchParams.keys()) {
    if (!KNOWN_QUERY_PARAMS.has(key)) {
      return badRequest(`Unknown query parameter: ${key}`);
    }
  }

  const origin = parseFilterValue(url.searchParams.get('origin'));
  const sportsbook = parseFilterValue(url.searchParams.get('sportsbook'));
  const statType = parseFilterValue(url.searchParams.get('statType'));
  const filters: TrackRecordFilters = { origin, sportsbook, statType };

  try {
    const rows = await fetchTrackRecordPayload();
    const summary = summarizeTrackRecord(rows, filters);

    const response = jsonResponse(summary);
    // Operator data must never sit in the shared CDN cache the way /api/edge's
    // s-maxage does -- jsonResponse already defaults to `private, no-store`
    // when no cache profile is given, which is exactly what this needs.
    response.headers.set('X-Robots-Tag', 'noindex');
    return response;
  } catch (error) {
    console.error('[api/track-record]', error);
    return errorResponse(500, 'Failed to load the track record.');
  }
}

export const GET = handleGet;

export default {
  async fetch(request: Request) {
    if (request.method !== 'GET') {
      return methodNotAllowed();
    }

    return handleGet(request);
  },
};
