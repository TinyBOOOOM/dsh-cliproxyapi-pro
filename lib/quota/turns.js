// Refresh quota once per finished task: records which route/model each session
// uses and refreshes the owning account when its sessions have all finished.
import { QUOTA_TURN_MIN_INTERVAL_MS } from "./constants.js";

// Sessions tracked at once; the oldest is forgotten beyond this (a session
// whose end never arrives must not grow memory forever).
const MAX_SESSIONS = 500;

/**
 * Turn-based quota refresh.
 *
 * `request(options)` reads one model call (`llm/stream` options: `sessionId`,
 * `provider` = route key, `model`) and only records it. `status(sessionId,
 * running)` follows `api-session/status`: when a session stops running, the
 * models it used are queued for the accounts owning their routes. An account
 * refreshes once no other running session has used it, and no sooner than
 * `minIntervalMs` after its previous refresh of any kind; tasks finishing in
 * between are merged into one refresh when the interval has passed.
 *
 * @param deps.routeOwners - `() => Map<routeKey, accountId>`.
 * @param deps.refresh - `(accountId, models) => Promise` (quota `refreshModels`).
 * @param deps.lastAttemptAt - `(accountId) => ms | undefined`.
 */
export function createTurnTracker(deps) {
  const now = deps.now ?? Date.now;
  const setT = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = deps.clearTimeout ?? ((id) => clearTimeout(id));
  const minIntervalMs = Number.isFinite(deps.minIntervalMs) && deps.minIntervalMs >= 0 ? deps.minIntervalMs : QUOTA_TURN_MIN_INTERVAL_MS;
  // sessionId → Map<routeKey, Set<model>> for sessions that made a call and have not finished.
  const sessions = new Map();
  // accountId → Set<model> used by finished sessions, not refreshed yet.
  const pending = new Map();
  const timers = new Map();
  let disposed = false;

  const owners = () => {
    try {
      const map = deps.routeOwners();
      return map instanceof Map ? map : new Map();
    } catch {
      return new Map();
    }
  };

  /** Whether a still-running session used a route of this account. */
  const inUse = (accountId, routeMap) => {
    for (const usage of sessions.values()) {
      for (const route of usage.keys()) if (routeMap.get(route) === accountId) return true;
    }
    return false;
  };

  const consider = (accountId, routeMap) => {
    if (disposed || !pending.has(accountId) || timers.has(accountId)) return;
    // A session still using the account refreshes it when it finishes.
    if (inUse(accountId, routeMap)) return;
    let last;
    try {
      last = deps.lastAttemptAt(accountId);
    } catch {
      last = undefined;
    }
    const wait = Number.isFinite(last) ? last + minIntervalMs - now() : 0;
    if (wait > 0) {
      timers.set(accountId, setT(() => {
        timers.delete(accountId);
        consider(accountId, owners());
      }, wait));
      return;
    }
    const models = [...pending.get(accountId)];
    pending.delete(accountId);
    try {
      void Promise.resolve(deps.refresh(accountId, models)).catch(() => {});
    } catch {
      /* a refresh failure never reaches the model call or the session */
    }
  };

  return {
    /** Record one model call; never throws, never changes the call. */
    request(options) {
      if (disposed) return;
      const sessionId = options?.sessionId;
      const route = options?.provider;
      const model = options?.model;
      if (typeof sessionId !== "string" || sessionId === "" || typeof route !== "string" || route === "" || typeof model !== "string" || model === "") return;
      let usage = sessions.get(sessionId);
      if (usage === undefined) {
        if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
        usage = new Map();
        sessions.set(sessionId, usage);
      }
      let models = usage.get(route);
      if (models === undefined) usage.set(route, (models = new Set()));
      models.add(model);
    },

    /** `api-session/status`: a session that stops running has finished its task. */
    status(sessionId, running) {
      if (disposed || running !== false) return;
      const usage = sessions.get(sessionId);
      if (usage === undefined) return;
      sessions.delete(sessionId);
      const routeMap = owners();
      const touched = new Set();
      for (const [route, models] of usage) {
        const accountId = routeMap.get(route);
        if (accountId === undefined) continue;
        let set = pending.get(accountId);
        if (set === undefined) pending.set(accountId, (set = new Set()));
        for (const model of models) set.add(model);
        touched.add(accountId);
      }
      // Other finished sessions may have been waiting on this one.
      for (const accountId of new Set([...touched, ...pending.keys()])) consider(accountId, routeMap);
    },

    dispose() {
      disposed = true;
      for (const id of timers.values()) clearT(id);
      timers.clear();
      sessions.clear();
      pending.clear();
    },
  };
}
