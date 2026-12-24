import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createClient } from '@supabase/supabase-js';

declare global {
  // eslint-disable-next-line no-var
  var __propsmadnessSupabaseAdmin:
    | ReturnType<typeof createClient>
    | undefined;
  // eslint-disable-next-line no-var
  var __propsmadnessLocalEnvCache:
    | Map<string, string>
    | undefined;
}

const LOCAL_ENV_FILENAMES = [
  '.env.local',
  '.env',
  path.join('.vercel', '.env.development.local'),
];
const currentFilePath = fileURLToPath(import.meta.url);
const currentDir = path.dirname(currentFilePath);

function stripQuotes(value: string) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith('\'') && trimmed.endsWith('\''))
  ) {
    return trimmed.slice(1, -1);
  }

  return trimmed;
}

function parseEnvFile(filePath: string) {
  const envMap = new Map<string, string>();

  if (!fs.existsSync(filePath)) {
    return envMap;
  }

  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const separatorIndex = line.indexOf('=');
    if (separatorIndex <= 0) {
      continue;
    }

    const key = line.slice(0, separatorIndex).trim();
    const value = stripQuotes(line.slice(separatorIndex + 1));
    if (!key || !value) {
      continue;
    }

    envMap.set(key, value);
  }

  return envMap;
}

function loadLocalEnvFallback() {
  if (!globalThis.__propsmadnessLocalEnvCache) {
    const searchRoots = [
      process.cwd(),
      path.resolve(process.cwd(), 'frontend'),
      path.resolve(currentDir, '..', '..'),
      path.resolve(currentDir, '..', '..', '..'),
    ];

    const mergedEnv = new Map<string, string>();

    for (const root of searchRoots) {
      for (const filename of LOCAL_ENV_FILENAMES) {
        const filePath = path.join(root, filename);
        const fileEnv = parseEnvFile(filePath);
        for (const [key, value] of fileEnv) {
          if (!mergedEnv.has(key)) {
            mergedEnv.set(key, value);
          }
        }
      }
    }

    globalThis.__propsmadnessLocalEnvCache = mergedEnv;
  }

  return globalThis.__propsmadnessLocalEnvCache;
}

export function getOptionalEnv(name: string) {
  const runtimeValue = process.env[name]?.trim();
  if (runtimeValue) {
    return runtimeValue;
  }

  return loadLocalEnvFallback().get(name)?.trim() || '';
}

// Every Supabase request gets a deadline. On 2026-11-23 the database stopped
// answering and each read hung ~19.7s before the route threw a 500, so one slow
// query burned most of the function's budget and nothing downstream got a chance
// to degrade. Failing fast is strictly better here: readCached in dashboardData
// serves its last good value on a rejection, and the CDN can serve its own under
// stale-if-error. Tunable because the right number is a property of the database's
// health, not of this code.
const SUPABASE_REQUEST_TIMEOUT_MS = Number(getOptionalEnv('SUPABASE_REQUEST_TIMEOUT_MS')) || 5000;

async function fetchWithDeadline(input: RequestInfo | URL, init?: RequestInit) {
  // If a caller ever supplies its own signal it owns the deadline; nothing does today.
  if (init?.signal) {
    return fetch(input, init);
  }

  try {
    return await fetch(input, { ...init, signal: AbortSignal.timeout(SUPABASE_REQUEST_TIMEOUT_MS) });
  } catch (error) {
    // One retry, timeouts only. readCached's fallback Map is per-instance and
    // empty on a cold Lambda, so a brand-new visitor's first request has no
    // stale value to degrade to -- a single slow query 500s the whole page
    // instead of just being slow. A second deadline catches that without
    // masking a genuinely dead database, which still fails after this retry
    // burns its own timeout too.
    if (error instanceof Error && error.name === 'TimeoutError') {
      return fetch(input, { ...init, signal: AbortSignal.timeout(SUPABASE_REQUEST_TIMEOUT_MS) });
    }
    throw error;
  }
}

export function getSupabaseAdmin() {
  if (!globalThis.__propsmadnessSupabaseAdmin) {
    // Deliberately no VITE_SUPABASE_ANON_KEY fallback. It used to be the last
    // resort here, which meant a missing service key degraded silently: the API
    // kept serving on the anon role instead of failing, and it only worked because
    // 20260321_public_dashboard_readonly_rls.sql granted anon select on every
    // table. 20261223_revoke_anon_read.sql removes those grants, so the fallback
    // would now fail at the first query instead of at client construction --
    // further from the cause. Fail here. Do not re-add it.
    const url = getOptionalEnv('SUPABASE_URL');
    const key = getOptionalEnv('SUPABASE_SERVICE_ROLE_KEY')
      || getOptionalEnv('SUPABASE_SERVICE_KEY')
      || getOptionalEnv('SUPABASE_SECRET_KEY');

    if (!url) {
      throw new Error('Missing SUPABASE_URL.');
    }

    if (!key) {
      throw new Error('Missing SUPABASE_SECRET_KEY, SUPABASE_SERVICE_ROLE_KEY, or SUPABASE_SERVICE_KEY.');
    }

    globalThis.__propsmadnessSupabaseAdmin = createClient(url, key, {
      auth: {
        autoRefreshToken: false,
        detectSessionInUrl: false,
        persistSession: false,
      },
      global: {
        fetch: fetchWithDeadline,
      },
    });
  }

  return globalThis.__propsmadnessSupabaseAdmin;
}
