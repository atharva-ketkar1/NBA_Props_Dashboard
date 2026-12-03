import { timingSafeEqual } from 'crypto';
import { getOptionalEnv } from './_lib/supabaseAdmin.js';
import { getOrCreateSession, issueOperatorAccessToken } from './_lib/access.js';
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
export const maxDuration = 10;

// A 404, not a 401/403: this route's whole design is to never confirm its
// own existence. Every rejection path -- missing secret, malformed body,
// wrong passphrase -- returns byte-for-byte the same response, so a prober
// cannot distinguish "wrong password" from "no such route".
function notFound() {
  const response = errorResponse(404, 'Not found.');
  response.headers.set('X-Robots-Tag', 'noindex');
  return response;
}

function timingSafeStringsEqual(a: string, b: string) {
  const bufferA = Buffer.from(a);
  const bufferB = Buffer.from(b);
  // Comparing against a fixed-length buffer first (rather than short-
  // circuiting on `bufferA.length !== bufferB.length`) keeps the length
  // mismatch case from being a faster rejection than a same-length wrong
  // guess -- the whole point of timingSafeEqual.
  if (bufferA.length !== bufferB.length) {
    timingSafeEqual(bufferA, bufferA);
    return false;
  }
  return timingSafeEqual(bufferA, bufferB);
}

async function handlePost(request: Request) {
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

  // Tight pre-auth gate: this is the only control that holds before a
  // session exists, and it has to be cheap to absorb unauthenticated probing.
  const rateLimitResponse = enforceRateLimit(request, {
    bucket: 'operator-access',
    limit: 10,
    windowMs: 60_000,
  });
  if (rateLimitResponse) {
    return notFound();
  }

  const operatorSecret = getOptionalEnv('OPERATOR_ACCESS_SECRET');
  if (!operatorSecret) {
    return notFound();
  }

  let passphrase: unknown;
  try {
    const body = await request.json();
    passphrase = (body as { passphrase?: unknown } | null)?.passphrase;
  } catch {
    return notFound();
  }

  if (typeof passphrase !== 'string' || !passphrase) {
    return notFound();
  }

  if (!timingSafeStringsEqual(passphrase, operatorSecret)) {
    return notFound();
  }

  const { sessionCookie, sessionId } = getOrCreateSession(request);
  const { token, expiresAt } = issueOperatorAccessToken(sessionId);

  const headers = new Headers();
  if (sessionCookie) {
    headers.set('Set-Cookie', sessionCookie);
  }
  headers.set('X-Robots-Tag', 'noindex');

  return jsonResponse({ operatorToken: token, expiresAt }, { headers });
}

export const POST = handlePost;

export default {
  async fetch(request: Request) {
    if (request.method !== 'POST') {
      return methodNotAllowed();
    }

    return handlePost(request);
  },
};
