// Owns account refresh cycles, credential quarantine, generation fencing, and safe snapshots.
import { QUOTA_TTL_MS, QUOTA_TTL_JITTER, QUOTA_MANUAL_COOLDOWN_MS, DEFAULT_QUOTA_TIMEOUT_MS, DEFAULT_QUOTA_CONCURRENCY } from "./constants.js";
import { QuotaError, isObj, text, firstText, flagOf, getPath, normalizeProvider, credentialStatus, extractPlan, entryClaims, shortMessage, parseRecent, sortWindows } from "./helpers.js";
import { managementKeyRef, managementOrigin, createManagement, createLimiter } from "./management.js";
import { buildModelIndex, matchCredentials } from "./matching.js";
import { createOAuthProbes } from "./probes/oauth.js";
import { createGoogleProbes } from "./probes/google.js";
import { createBillingProbes } from "./probes/billing.js";
import { createPluginProbe, quotaPluginId } from "./probes/plugin.js";
import { AUTH_ERROR_CODES, AUTH_FAILURE_LIMIT, normalizeQuotaAuthState } from "./auth-state.js";

//#region Quota Controller

/**
 * Owns the quota state of every plugin account: key lookups, management API
 * reads, upstream quota probes, TTL/lockout policy and the public snapshot.
 *
 * Refresh triggers: a status read when the account's timed interval
 * (`deps.autoRefreshMs()`, 0 = none, ± `QUOTA_TTL_JITTER`) has passed since its
 * last full cycle; `refreshModels()` after a finished task (only the
 * credentials serving the used models); a manual `refresh()`, at most once per
 * `manualCooldownMs` per account; `saveKey()`. Attempt times and the last
 * snapshot persist through `deps.authStore`, so a reload starts no cycle.
 */
export function createQuotaController(deps) {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const ttlMs = Number.isFinite(deps.ttlMs) && deps.ttlMs >= 0 ? deps.ttlMs : QUOTA_TTL_MS;
  /** The timed refresh interval now in force; 0 = no timed refresh. */
  const autoIntervalMs = () => {
    try {
      const value = deps.autoRefreshMs?.();
      if (Number.isFinite(value) && value >= 0) return value;
    } catch {}
    return ttlMs;
  };
  const cooldownMs = Number.isFinite(deps.manualCooldownMs) && deps.manualCooldownMs >= 0 ? deps.manualCooldownMs : QUOTA_MANUAL_COOLDOWN_MS;
  const rollJitter = () => 1 + QUOTA_TTL_JITTER * (2 * Math.min(1, Math.max(0, Number(random()) || 0)) - 1);
  const timeoutMs = Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : DEFAULT_QUOTA_TIMEOUT_MS;
  const concurrency = Number.isInteger(deps.concurrency) && deps.concurrency > 0 ? deps.concurrency : DEFAULT_QUOTA_CONCURRENCY;
  const logger = deps.logger;
  const root = new AbortController();
  const pool = createLimiter(concurrency);
  const states = new Map();
  let disposed = false;

  // Consecutive management 401/403 counts, attempt times and the last snapshot
  // survive reloads through `deps.authStore` ({ read(), write(state) });
  // without one they live in memory.
  const readAuth = () => {
    try {
      return normalizeQuotaAuthState(deps.authStore?.read?.());
    } catch {
      return normalizeQuotaAuthState(undefined);
    }
  };
  const writeStore = (section, id, entry) => {
    if (deps.authStore?.write === undefined) return;
    try {
      const next = readAuth();
      if (entry === undefined) {
        if (next[section][id] === undefined) return;
        delete next[section][id];
      } else {
        next[section][id] = entry;
      }
      deps.authStore.write(normalizeQuotaAuthState(next));
    } catch (error) {
      log("warn", `dsh-cliproxyapi: could not save the quota state: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const writeAuthEntry = (id, entry) => writeStore("accounts", id, entry);
  const isoOf = (ms) => (ms === undefined ? undefined : new Date(ms).toISOString());
  /** Persist an account's attempt times and snapshot (no keys: snapshots never hold one). */
  const writeCacheEntry = (id, st) => {
    if (st.lastAttemptAt === undefined) return writeStore("cache", id, undefined);
    writeStore("cache", id, {
      attemptedAt: isoOf(st.lastAttemptAt),
      ...(st.lastFullAt === undefined ? {} : { fullAt: isoOf(st.lastFullAt) }),
      ...(st.cacheOrigin === undefined ? {} : { origin: st.cacheOrigin }),
      ...(st.data === null ? {} : { fetchedAt: st.data.fetchedAt, credentials: st.data.credentials }),
    });
  };
  const msOf = (iso) => (iso === undefined ? undefined : Date.parse(iso));

  const stateFor = (id) => {
    let st = states.get(id);
    if (st === undefined) {
      const stored = readAuth();
      const saved = stored.accounts[id];
      const cached = stored.cache[id];
      const data = cached?.credentials === undefined ? null : { credentials: cached.credentials, fetchedAt: cached.fetchedAt };
      st = {
        gen: 0,
        inflight: null,
        result: saved !== undefined
          ? { state: "error", errorCode: saved.errorCode, ...(saved.errorStatus === undefined ? {} : { errorStatus: saved.errorStatus }) }
          : data === null ? null : { state: "ok" },
        data,
        // Any non-key cycle failure: no automatic retry until a manual refresh or key save.
        lockedOut: false,
        // Consecutive management-key rejections; AUTH_FAILURE_LIMIT stops automatic refresh.
        authFailures: saved?.authFailures ?? 0,
        pausedCredentials: new Map(),
        // Any cycle (cooldowns); the last full cycle (timed refresh).
        lastAttemptAt: msOf(cached?.attemptedAt),
        lastFullAt: msOf(cached?.fullAt),
        jitter: rollJitter(),
        // The management origin the stored snapshot came from.
        cacheOrigin: cached?.origin,
        // The management contract this account's server answered last
        // ({ origin, version }, in memory): tried first next cycle, re-negotiated
        // when its route disappears (CPA upgraded past v0, or downgraded).
        api: null,
      };
      states.set(id, st);
    }
    return st;
  };
  const authPaused = (st) => st.authFailures >= AUTH_FAILURE_LIMIT;
  /** Neither a rejected key past the limit nor a failed cycle is retried in the background. */
  const autoPaused = (st) => st.lockedOut || authPaused(st);
  /** Until when a manual refresh of this account is ignored (ms), or undefined. */
  const cooldownUntil = (st) =>
    cooldownMs > 0 && st.inflight === null && st.lastAttemptAt !== undefined && now() - st.lastAttemptAt < cooldownMs
      ? st.lastAttemptAt + cooldownMs
      : undefined;
  const accountOrigin = (account) => managementOrigin(account.endpoint) ?? managementOrigin(account.baseURL);
  /** Forget an account's failure count (a new key, a cleared key, a removed account). */
  const resetAuth = (id, st = states.get(id)) => {
    if (st !== undefined) st.authFailures = 0;
    writeAuthEntry(id, undefined);
  };

  const log = (level, message) => {
    try {
      logger?.[level]?.(message);
    } catch {
      /* logging must never break a refresh */
    }
  };

  const listAccounts = () => {
    try {
      const list = deps.listAccounts();
      return Array.isArray(list) ? list.filter((a) => isObj(a) && text(a.id) !== "") : [];
    } catch {
      return [];
    }
  };

  const findAccount = (accountId) => {
    const account = listAccounts().find((a) => a.id === accountId);
    if (account === undefined) throw new Error(`dsh-cliproxyapi: unknown account ${JSON.stringify(String(accountId))}`);
    return account;
  };

  const keyConfigured = async (ref) => {
    try {
      return (await deps.describeKey(ref))?.configured === true;
    } catch {
      return false;
    }
  };

  const { management, listCredentials, apiCall, loadModels } = createManagement({ fetchImpl, timeoutMs });

  // --- Provider quota probes: each returns { windows, plan? } or throws QuotaError ---
  const PROBES = {
    ...createOAuthProbes({ apiCall, now }),
    ...createGoogleProbes({ apiCall, now }),
    ...createBillingProbes({ apiCall, management, now }),
  };
  PROBES.gemini = PROBES["gemini-cli"];
  const pluginProbe = createPluginProbe({ management });

  async function loadCredential(ctx, entry, previous) {
    const id = firstText(entry.name, entry.id);
    const provider = normalizeProvider(firstText(entry.provider, entry.type)) || "unknown";
    const prefix = text(firstText(entry.prefix, getPath(entry, ["attributes", "prefix"]), getPath(entry, ["metadata", "prefix"]))).replace(/^\/+|\/+$/g, "").toLowerCase();
    const status = credentialStatus(entry);
    const credential = {
      id,
      label: firstText(entry.label, entry.email, entry.account_email, typeof entry.account === "string" ? entry.account : ""),
      provider,
    };
    const plan = extractPlan(entry) || extractPlan(...entryClaims(entry)) || previous?.plan || "";
    credential.status = status;
    const statusMessage = shortMessage(firstText(entry.status_message, entry.statusMessage));
    if (statusMessage !== "") credential.statusMessage = statusMessage;
    if (prefix !== "") credential.prefix = prefix;
    const recent = parseRecent(entry);
    const paused = ctx.pausedCredentials.get(id);
    if (paused !== undefined) {
      // Keep the failure sticky even if CPA temporarily removes/re-adds the file.
      // No model read, token download or upstream probe for this credential.
      return {
        ...credential,
        ...(plan === "" ? {} : { plan }),
        models: paused.provider === provider && paused.prefix === prefix ? paused.models : null,
        quotaState: "error",
        quotaErrorCode: paused.quotaErrorCode,
        autoRefreshPaused: true,
        windows: [],
        ...(recent === undefined ? {} : { recent }),
      };
    }

    // A model-scoped cycle (after a finished task) keeps the last result of
    // credentials that do not serve the used models: listing fields only.
    if (ctx.targets !== null && !ctx.targets.has(id) && previous !== undefined
      && previous.provider === provider && text(previous.prefix) === prefix) {
      const kept = { ...previous };
      delete kept.statusMessage;
      delete kept.recent;
      return { ...kept, ...credential, ...(recent === undefined ? {} : { recent }) };
    }

    const authIndex = firstText(entry.auth_index, entry.authIndex);
    // Built-in probes win; any other credential CPA marks `supports_quota`
    // (a CPA quota plugin or a declarative quota_probe) goes through CPA's
    // own normalized route. v8 only serves plugin quota routes, so there a
    // credential needs the `quota_plugin_id` v8 lists for it.
    const pluginQuota = flagOf(entry.supports_quota ?? entry.supportsQuota) === true
      && (ctx.api?.version !== "v8" || quotaPluginId(entry) !== "");
    const probe = PROBES[provider] ?? (pluginQuota ? pluginProbe : undefined);
    const [models, quota] = await Promise.all([
      loadModels(ctx, id, prefix, status),
      (async () => {
        if (probe === undefined) return { quotaState: "unsupported", windows: [] };
        if (authIndex === "") return { quotaState: "error", quotaErrorCode: "missing-auth-index", windows: [] };
        try {
          const result = await probe(ctx, entry, authIndex, plan);
          return { quotaState: "ok", windows: sortWindows(result.windows), plan: result.plan };
        } catch (error) {
          if (error?.code === "aborted") throw error;
          return { quotaState: "error", quotaErrorCode: error instanceof QuotaError ? error.code : "invalid-response", windows: [] };
        }
      })(),
    ]);
    const finalPlan = quota.plan || plan;
    if (quota.quotaState === "error") {
      ctx.pausedCredentials.set(id, { models, provider, prefix, quotaErrorCode: quota.quotaErrorCode });
    }
    return {
      ...credential,
      autoRefreshPaused: quota.quotaState === "error",
      ...(finalPlan === "" ? {} : { plan: finalPlan }),
      models,
      quotaState: quota.quotaState,
      ...(quota.quotaErrorCode === undefined ? {} : { quotaErrorCode: quota.quotaErrorCode }),
      windows: quota.windows,
      ...(recent === undefined ? {} : { recent }),
    };
  }

  async function runCycle(account, signal, retryPaused, targets) {
    let key;
    try {
      key = await deps.resolveKey(managementKeyRef(account.id));
    } catch {
      key = undefined;
    }
    if (typeof key !== "string" || key.trim() === "") return { kind: "nokey" };
    const origin = accountOrigin(account);
    if (origin === undefined) throw new QuotaError("no-endpoint");
    // A cycle owns its copy: cancelled/obsolete work must not change lockouts.
    const pausedCredentials = retryPaused ? new Map() : new Map(stateFor(account.id).pausedCredentials);
    const ctx = { origin, key: key.trim(), signal, pausedCredentials, targets };
    const known = stateFor(account.id).api;
    const { api, files } = await listCredentials(ctx, known?.origin === origin ? known.version : undefined);
    ctx.api = api;
    const entries = Array.isArray(files) ? files : Array.isArray(files?.files) ? files.files : null;
    if (entries === null) throw new QuotaError("invalid-response");
    const previous = new Map((stateFor(account.id).data?.credentials ?? []).map((c) => [c.id, c]));
    const seen = new Set();
    const unique = entries.filter((e) => {
      if (!isObj(e)) return false;
      const name = firstText(e.name, e.id);
      if (name === "" || seen.has(name)) return false;
      seen.add(name);
      return true;
    });
    const credentials = await Promise.all(unique.map((entry) => pool(() => loadCredential(ctx, entry, previous.get(firstText(entry.name, entry.id))), signal)));
    return { kind: "ok", credentials, pausedCredentials, api: { origin, version: api.version } };
  }

  /**
   * Credential ids serving `models` in the account's last snapshot, or null
   * (a full cycle) when there is no snapshot or a model matches none.
   */
  function credentialTargets(account, st, models) {
    if (st.data === null) return null;
    const entry = { credentials: st.data.credentials, pickerModels: Array.isArray(account.pickerModels) ? account.pickerModels : [] };
    const targets = new Set();
    for (const model of models) {
      const { credentialIds } = matchCredentials(entry, model);
      if (credentialIds.length === 0) return null;
      for (const id of credentialIds) targets.add(id);
    }
    return targets.size === 0 ? null : targets;
  }

  /** `targets`: credential ids to probe (others keep their last result), or null for all. */
  function startRefresh(account, retryPaused = false, targets = null) {
    const st = stateFor(account.id);
    if (st.inflight !== null) {
      const active = st.inflight;
      // A manual recovery must not disappear into a background cycle that
      // skips quarantined credentials. Queue at most one recovery, never overlap.
      if (retryPaused && !active.retryPaused && st.pausedCredentials.size > 0) {
        active.recovery ??= active.promise.then(() => {
          if (disposed || st.gen !== active.gen) return;
          return startRefresh(account, true);
        });
        return active.recovery;
      }
      return active.promise;
    }
    const controller = new AbortController();
    const onRootAbort = () => controller.abort();
    root.signal.addEventListener("abort", onRootAbort, { once: true });
    const gen = ++st.gen;
    const current = () => !disposed && st.gen === gen;
    const promise = (async () => {
      try {
        const result = await runCycle(account, controller.signal, retryPaused, targets);
        if (!current()) return;
        if (result.kind === "nokey") {
          st.result = { state: "nokey" };
        } else {
          const fetchedAt = new Date(now()).toISOString();
          st.data = { credentials: result.credentials, fetchedAt };
          st.pausedCredentials = result.pausedCredentials;
          st.result = { state: "ok" };
          st.lockedOut = false;
          if (st.api?.version !== result.api.version || st.api?.origin !== result.api.origin) {
            log("info", `dsh-cliproxyapi: account ${account.id} uses the CPA management API ${result.api.version}`);
          }
          st.api = result.api;
          st.cacheOrigin = result.api.origin;
          if (st.authFailures > 0) resetAuth(account.id, st);
        }
      } catch (error) {
        if (!current()) return;
        const code = error instanceof QuotaError && error.code !== "aborted" ? error.code : error?.code === "aborted" ? null : "network";
        if (code === null) return;
        st.result = { state: "error", errorCode: code, ...(error?.status === undefined ? {} : { errorStatus: error.status }) };
        if (AUTH_ERROR_CODES.includes(code)) {
          // A rejected management key is retried in the background until
          // AUTH_FAILURE_LIMIT consecutive rejections (persisted across reloads).
          st.authFailures += 1;
          writeAuthEntry(account.id, {
            authFailures: st.authFailures,
            errorCode: code,
            ...(error?.status === undefined ? {} : { errorStatus: error.status }),
            failedAt: new Date(now()).toISOString(),
          });
        } else {
          // Repeated quota probes can invalidate upstream sessions: fail closed
          // for every other cycle error.
          st.lockedOut = true;
        }
        log(
          "warn",
          `dsh-cliproxyapi: quota refresh failed for account ${account.id}: ${code}${error?.status === undefined ? "" : ` (${error.status})`}` +
            (AUTH_ERROR_CODES.includes(code)
              ? ` — management key rejected ${st.authFailures}/${AUTH_FAILURE_LIMIT}${authPaused(st) ? "; automatic refresh stopped" : ""}`
              : "")
        );
      } finally {
        root.signal.removeEventListener("abort", onRootAbort);
        if (st.gen === gen) {
          st.inflight = null;
          if (!disposed) {
            st.lastAttemptAt = now();
            if (targets === null) {
              st.lastFullAt = st.lastAttemptAt;
              st.jitter = rollJitter();
            }
            writeCacheEntry(account.id, st);
          }
        }
      }
    })();
    st.inflight = { gen, controller, promise, retryPaused, recovery: null };
    return promise;
  }

  function cancelInflight(st) {
    if (st.inflight === null) return;
    st.inflight.controller.abort();
    st.inflight = null;
    st.gen += 1;
  }

  async function buildSnapshot(prepared) {
    const accounts = prepared ?? (await prepare());
    const out = [];
    for (const { account, keyRef, keyConfigured: configured } of accounts) {
      const st = stateFor(account.id);
      const refreshing = st.inflight !== null;
      let state;
      if (!configured) state = "nokey";
      else if (st.result === null || (st.result.state === "nokey")) state = refreshing ? "loading" : "idle";
      else state = st.result.state;
      const pickerModels = (Array.isArray(account.pickerModels) ? account.pickerModels : [])
        .filter((m) => isObj(m) && text(m.id) !== "")
        .map((m) => ({ id: text(m.id), route: text(m.route), ...(text(m.ownedBy) === "" ? {} : { ownedBy: text(m.ownedBy) }) }));
      const entry = {
        accountId: account.id,
        displayName: text(account.displayName) || account.id,
        provider: text(account.provider),
        routes: Array.isArray(account.routes) ? account.routes.filter((r) => typeof r === "string") : [],
        enabled: account.enabled === true,
        keyRef,
        keyConfigured: configured,
        state,
        ...(state === "error" ? { errorCode: st.result.errorCode, ...(st.result.errorStatus === undefined ? {} : { errorStatus: st.result.errorStatus }) } : {}),
        ...(configured && st.data !== null ? { fetchedAt: st.data.fetchedAt } : {}),
        ...(configured && st.api !== null ? { managementApi: st.api.version } : {}),
        refreshing,
        autoRefreshPaused: configured && st.lockedOut,
        ...(configured && cooldownUntil(st) !== undefined ? { cooldownUntil: isoOf(cooldownUntil(st)) } : {}),
        ...(configured && st.authFailures > 0
          ? { authFailures: st.authFailures, authFailureLimit: AUTH_FAILURE_LIMIT, authPaused: authPaused(st) }
          : {}),
        credentials: configured && st.data !== null ? structuredClone(st.data.credentials) : [],
        pickerModels,
      };
      Object.assign(entry, buildModelIndex(entry));
      out.push(entry);
    }
    return {
      generatedAt: new Date(now()).toISOString(),
      refreshing: out.some((a) => a.refreshing),
      // The global sidebar switch, so the page learns it from the same read.
      sidebar: deps.sidebar?.() !== false,
      accounts: out,
    };
  }

  async function prepare() {
    const accounts = listAccounts();
    const known = new Set(accounts.map((a) => a.id));
    for (const [id, st] of states) {
      if (!known.has(id)) {
        cancelInflight(st);
        states.delete(id);
        // An empty list may be a failed read; keep the stored count then.
        if (accounts.length > 0) {
          resetAuth(id);
          writeStore("cache", id, undefined);
        }
      }
    }
    for (const account of accounts) {
      // A snapshot of another CPA server (the account's address changed) is dropped.
      const st = stateFor(account.id);
      const origin = accountOrigin(account);
      if (st.inflight !== null || st.cacheOrigin === undefined || origin === undefined || st.cacheOrigin === origin) continue;
      st.data = null;
      if (st.result?.state === "ok") st.result = null;
      st.pausedCredentials.clear();
      st.lastAttemptAt = undefined;
      st.lastFullAt = undefined;
      st.cacheOrigin = undefined;
      writeCacheEntry(account.id, st);
    }
    return Promise.all(accounts.map(async (account) => {
      const keyRef = managementKeyRef(account.id);
      return { account, keyRef, keyConfigured: await keyConfigured(keyRef) };
    }));
  }

  return {
    async snapshot() {
      const prepared = await prepare();
      if (!disposed) {
        const at = now();
        const interval = autoIntervalMs();
        for (const { account, keyConfigured: configured } of prepared) {
          if (account.enabled !== true || !configured) continue;
          const st = stateFor(account.id);
          if (st.inflight !== null || autoPaused(st)) continue;
          // Timed refresh: only after the (jittered) interval since the last
          // full cycle; none at all while the interval is 0. An account never
          // read before is read once, also then.
          if (st.lastFullAt !== undefined && (interval <= 0 || at - st.lastFullAt < interval * st.jitter)) continue;
          if (st.lastFullAt === undefined && interval <= 0 && st.lastAttemptAt !== undefined) continue;
          startRefresh(account);
        }
      }
      return buildSnapshot(prepared);
    },

    /**
     * Manual refresh. `options.wait === false` starts the refresh and returns
     * at once (snapshot shows `refreshing`). An account refreshed less than
     * `manualCooldownMs` ago is left alone (its snapshot reports `cooldownUntil`).
     */
    async refresh(accountId, options = {}) {
      const wait = options?.wait !== false;
      if (accountId !== undefined && accountId !== null && accountId !== "") {
        const account = findAccount(accountId);
        if (!disposed) {
          const st = stateFor(account.id);
          if (cooldownUntil(st) === undefined && (await keyConfigured(managementKeyRef(account.id)))) {
            // A manual refresh tries once even when paused. The key-rejection
            // count is kept, so another rejection past the limit pauses again
            // at once (a success resets it).
            st.lockedOut = false;
            const running = startRefresh(account, true);
            if (wait) await running;
          }
        }
        return buildSnapshot();
      }
      const prepared = await prepare();
      if (!disposed) {
        // Refresh-all never retries a paused account; only refresh(id) tries it once, and saveKey resets it.
        await Promise.all(prepared
          .filter(({ account, keyConfigured: configured }) => {
            const st = stateFor(account.id);
            return account.enabled === true && configured && !autoPaused(st) && cooldownUntil(st) === undefined;
          })
          .map(({ account }) => (wait ? startRefresh(account) : (startRefresh(account), undefined))));
      }
      return buildSnapshot(prepared);
    },

    /**
     * Background refresh after a finished task that used `models` of this
     * account: probes only the credentials serving them (all, without a
     * snapshot or when a model matches none). Skips disabled, keyless, paused
     * and already refreshing accounts, and paused credentials.
     */
    async refreshModels(accountId, models = []) {
      if (disposed) return;
      const account = listAccounts().find((a) => a.id === accountId);
      if (account === undefined || account.enabled !== true) return;
      if (!(await keyConfigured(managementKeyRef(account.id)))) return;
      const st = stateFor(account.id);
      if (disposed || st.inflight !== null || autoPaused(st)) return;
      const wanted = (Array.isArray(models) ? models : []).filter((m) => typeof m === "string" && m !== "");
      await startRefresh(account, false, wanted.length === 0 ? null : credentialTargets(account, st, wanted));
    },

    /** When the account's last cycle of any kind ended (ms), if any. */
    lastAttemptAt(accountId) {
      const st = states.get(accountId) ?? (listAccounts().some((a) => a.id === accountId) ? stateFor(accountId) : undefined);
      return st?.lastAttemptAt;
    },

    async saveKey(accountId, input = {}, options = {}) {
      const wait = options?.wait !== false;
      const account = findAccount(accountId);
      const ref = managementKeyRef(account.id);
      const st = stateFor(account.id);
      if (input?.clear === true) {
        cancelInflight(st);
        await deps.unsetKey(ref);
        st.data = null;
        st.pausedCredentials.clear();
        st.result = null;
        st.lockedOut = false;
        resetAuth(account.id, st);
        st.lastAttemptAt = undefined;
        st.lastFullAt = undefined;
        st.cacheOrigin = undefined;
        writeCacheEntry(account.id, st);
        return buildSnapshot();
      }
      const value = typeof input?.managementKey === "string" ? input.managementKey.trim() : "";
      if (value !== "") {
        if (/\s/.test(value)) throw new Error("dsh-cliproxyapi: management key must not contain whitespace");
        cancelInflight(st);
        await deps.setKey(ref, value);
        st.result = null;
        st.lockedOut = false;
        resetAuth(account.id, st);
      }
      if (!disposed && (await keyConfigured(ref))) {
        st.lockedOut = false;
        const running = startRefresh(account, true);
        if (wait) await running;
      }
      return buildSnapshot();
    },

    /**
     * A credential reference changed outside saveKey (e.g. the DSH credentials
     * page): when it is an account's management key, forget its failure count
     * and lift its lockout, as saving the key would.
     * @returns the account id, or undefined for any other reference.
     */
    keyChanged(ref) {
      const account = listAccounts().find((a) => managementKeyRef(a.id) === ref);
      if (account === undefined) return undefined;
      const st = stateFor(account.id);
      st.lockedOut = false;
      // A new key is worth one read: the next status read refreshes in the background.
      st.lastFullAt = undefined;
      resetAuth(account.id, st);
      return account.id;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      root.abort();
      for (const st of states.values()) {
        st.inflight?.controller.abort();
        st.inflight = null;
      }
    },
  };
}

//#endregion
