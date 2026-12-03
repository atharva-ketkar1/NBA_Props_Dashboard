/**
 * ASSETS_BASE: base URL for static assets (logos, headshots).
 *
 * - Local dev (VITE_USE_DB=false): '' → falls through to VITE_API_BASE_URL
 * - Production (Vercel): '' → relative paths like /assets/team_logos/...
 *   (Vite serves frontend/public/ as root, so /assets/... works)
 *
 * This replaces all `${import.meta.env.VITE_API_BASE_URL}/assets/...`
 * references throughout the frontend components.
 */
export const ASSETS_BASE = import.meta.env.VITE_ASSETS_URL ?? '';

/**
 * USE_DB: which delivery mode the app is built for.
 *
 * - true (DB mode): fetch from the Vercel serverless routes in frontend/api/.
 * - false/unset (JSON mode): fetch master_feed.json and friends from
 *   VITE_API_BASE_URL and filter in memory.
 *
 * A single source of truth -- this used to be declared independently in
 * App.tsx, Sidebar.tsx and BarChart.tsx.
 */
export const USE_DB = import.meta.env.VITE_USE_DB === 'true';
