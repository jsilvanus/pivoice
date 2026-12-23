/**
 * Access levels (shared contract: piecosystem docs/access-levels.md).
 *
 * Five levels, each including the ones below it:
 *   admin > setup > operate > content-creation > view
 *
 * Machine callers hold one static key per level, set in this service's env as
 * PIVOICE_KEY_<LEVEL> (for example PIVOICE_KEY_OPERATE). A key never has more than one level.
 *
 * The enforcement flag PIVOICE_ACCESS_ENFORCE is `off` by default:
 *   off  - the legacy PIVOICE_API_TOKEN check only; nothing else changes.
 *   log  - the level check runs and logs each request it would refuse; the legacy check still decides.
 *   on   - refuse with 401 (no or unknown token) or 403 (token level too low). The legacy token is not accepted.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

export const LEVELS = ['view', 'content-creation', 'operate', 'setup', 'admin'];

const RANK = { view: 0, 'content-creation': 1, operate: 2, setup: 3, admin: 4 };

export function readEnforceMode(env = process.env) {
  const raw = (env.PIVOICE_ACCESS_ENFORCE ?? '').trim().toLowerCase();
  if (raw === 'log' || raw === 'on') return raw;
  if (raw !== '' && raw !== 'off') console.warn(`pivoice: PIVOICE_ACCESS_ENFORCE='${raw}' is not off, log or on; using off`);
  return 'off';
}

const digest = (value) => createHash('sha256').update(value, 'utf8').digest();

/** Reads PIVOICE_KEY_<LEVEL> for every level. Empty values are ignored. */
export function readAccessKeys(env = process.env) {
  const keys = [];
  for (const level of LEVELS) {
    const name = `PIVOICE_KEY_${level.replace(/-/g, '_').toUpperCase()}`;
    const value = (env[name] ?? '').trim();
    if (value !== '') keys.push({ level, digest: digest(value) });
  }
  return keys;
}

export function levelFromAuthorization(header, keys) {
  const m = /^Bearer\s+(.+)$/i.exec((header ?? '').trim());
  if (!m) return undefined;
  const presented = digest(m[1].trim());
  let found;
  for (const key of keys) {
    if (timingSafeEqual(presented, key.digest) && (found === undefined || RANK[key.level] > RANK[found])) found = key.level;
  }
  return found;
}

/** Route classes keyed by "METHOD /api/v1/path". Unlisted GET is view; other unlisted methods are admin. */
export const ROUTE_LEVELS = {
  // Live actions: capture, sessions, mixer levels (the sound rule still applies to mixer changes)
  'POST /api/v1/capture/start': 'operate',
  'POST /api/v1/capture/stop': 'operate',
  'POST /api/v1/activity/session/start': 'operate',
  'POST /api/v1/activity/session/stop': 'operate',
  'PUT /api/v1/audio/mixer': 'operate',
  'POST /api/v1/vad/noise-floor': 'operate',

  // Lasting configuration
  'PUT /api/v1/config': 'setup',
  'PUT /api/v1/translation': 'setup',
  'PUT /api/v1/logging': 'setup',
  'PUT /api/v1/activity/idle-close': 'setup',
  'PUT /api/v1/feedback-guard': 'setup',
};

export function routeLevel(method, pattern) {
  const declared = ROUTE_LEVELS[`${method.toUpperCase()} ${pattern}`];
  if (declared) return declared;
  if (method === 'GET' || method === 'HEAD') return 'view';
  return 'admin';
}

/** Decides one request: { allowed, status, required, presented }. */
export function decide(method, pattern, authorization, keys) {
  const required = routeLevel(method, pattern);
  const presented = levelFromAuthorization(authorization, keys);
  if (presented === undefined) return { allowed: false, status: 401, required, presented };
  if (RANK[presented] < RANK[required]) return { allowed: false, status: 403, required, presented };
  return { allowed: true, status: 200, required, presented };
}
