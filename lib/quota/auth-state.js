// Persisted quota state (quota-state.json): management-key rejection counts and
// the last snapshot per account. Never holds a key, token or raw upstream body.

// Consecutive management 401/403 answers after which automatic refresh stops
// (CPA bans the client address for 30 minutes after 5 failed attempts).
export const AUTH_FAILURE_LIMIT = 3;
// 1: `accounts` (failure counts) only. 2: adds `cache` (last attempt times and
// the last snapshot), so a reload or restart does not start a full refresh.
export const QUOTA_AUTH_STATE_VERSION = 2;

export const AUTH_ERROR_CODES = ["unauthorized", "forbidden"];
const AUTH_ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_CACHED_CREDENTIALS = 2000;

const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isoText = (value) => (typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value)) ? value : undefined);

function normalizeCacheEntry(entry) {
  if (!plain(entry)) return undefined;
  const attemptedAt = isoText(entry.attemptedAt);
  if (attemptedAt === undefined) return undefined;
  const out = { attemptedAt };
  const fullAt = isoText(entry.fullAt);
  if (fullAt !== undefined) out.fullAt = fullAt;
  if (typeof entry.origin === "string" && entry.origin.length <= 2048 && /^https?:\/\//i.test(entry.origin)) out.origin = entry.origin;
  const fetchedAt = isoText(entry.fetchedAt);
  if (fetchedAt !== undefined && Array.isArray(entry.credentials)) {
    out.fetchedAt = fetchedAt;
    // Pauses live in memory only: a restored credential is not paused.
    out.credentials = entry.credentials
      .filter((c) => plain(c) && typeof c.id === "string" && c.id !== "")
      .slice(0, MAX_CACHED_CREDENTIALS)
      .map((c) => ({ ...JSON.parse(JSON.stringify(c)), autoRefreshPaused: false }));
  }
  return out;
}

/**
 * The persisted quota state (`quota-state.json`):
 * `{ version: 2, accounts: { [id]: { authFailures, errorCode, errorStatus?, failedAt } },
 *    cache: { [id]: { attemptedAt, fullAt?, origin?, fetchedAt?, credentials? } } }`.
 * A version 1 file (no `cache`) reads losslessly. Never holds a key. Invalid
 * entries are dropped; accounts without failures are not kept in `accounts`.
 */
export function normalizeQuotaAuthState(raw) {
  const accounts = {};
  const cache = {};
  const input = plain(raw) ? raw.accounts : undefined;
  if (plain(input)) {
    for (const [id, entry] of Object.entries(input)) {
      if (!AUTH_ACCOUNT_ID.test(id) || entry === null || typeof entry !== "object") continue;
      const failures = Number.isInteger(entry.authFailures) && entry.authFailures > 0 ? Math.min(entry.authFailures, 1000) : 0;
      if (failures === 0) continue;
      accounts[id] = {
        authFailures: failures,
        errorCode: AUTH_ERROR_CODES.includes(entry.errorCode) ? entry.errorCode : "unauthorized",
        ...(Number.isInteger(entry.errorStatus) ? { errorStatus: entry.errorStatus } : {}),
        ...(typeof entry.failedAt === "string" && entry.failedAt.length <= 40 ? { failedAt: entry.failedAt } : {}),
      };
    }
  }
  const cached = plain(raw) ? raw.cache : undefined;
  if (plain(cached)) {
    for (const [id, entry] of Object.entries(cached)) {
      if (!AUTH_ACCOUNT_ID.test(id)) continue;
      const normalized = normalizeCacheEntry(entry);
      if (normalized !== undefined) cache[id] = normalized;
    }
  }
  return { version: QUOTA_AUTH_STATE_VERSION, accounts, cache };
}
