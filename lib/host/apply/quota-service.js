// Quota controller wiring through account facts and credential references,
// plus the turn tracker that refreshes an account once per finished task.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createQuotaController, createTurnTracker } from "../../quota/index.js";

export function createQuotaService(shared) {
  const { ctx, resolveApiKey, describeApiKey, controller, updateDirectory, readState } = shared;
  // Quota ("额度" tab + composer badge): management keys live in the
  // credentials service under their own refs, never in account state.
  // Consecutive management-key rejections per account (never the key itself)
  // and the last snapshot with its attempt times, so a wrong key stays stopped
  // and a reload or restart starts no refresh.
  const quotaStatePath = join(updateDirectory, "quota-state.json");
  const quota = createQuotaController({
    authStore: {
      read: () => (existsSync(quotaStatePath) ? JSON.parse(readFileSync(quotaStatePath, "utf8")) : undefined),
      write: (value) => {
        mkdirSync(dirname(quotaStatePath), { recursive: true });
        const tmp = `${quotaStatePath}.${Date.now().toString(36)}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
        renameSync(tmp, quotaStatePath);
      },
    },
    listAccounts: () => controller.quotaAccounts(),
    sidebar: () => readState().sidebarQuota !== false,
    // Global `quotaRefreshMinutes`: the timed refresh interval, 0 = none.
    autoRefreshMs: () => readState().quotaRefreshMinutes * 60 * 1000,
    resolveKey: (ref) => resolveApiKey(ref),
    describeKey: (ref) => describeApiKey(ref),
    setKey: async (ref, value) => {
      const credentials = ctx.get("credentials");
      if (credentials === undefined) {
        throw new Error("Credentials service is not available on this host");
      }
      await credentials.set(ref, value);
    },
    unsetKey: async (ref) => {
      await ctx.get("credentials")?.unset(ref);
    },
    logger: ctx.logger,
  });
  ctx.effect(() => () => quota.dispose(), "cpa: quota");

  // Refresh after a finished task instead of per model call: the stream
  // listener only records (session, route, model) and passes the call on
  // untouched; `api-session/status` going idle ends the task.
  const turns = createTurnTracker({
    routeOwners: () => {
      const map = new Map();
      for (const account of controller.quotaAccounts()) for (const route of account.routes) map.set(route, account.id);
      return map;
    },
    refresh: (accountId, models) => quota.refreshModels(accountId, models),
    lastAttemptAt: (accountId) => quota.lastAttemptAt(accountId),
  });
  ctx.effect(() => () => turns.dispose(), "cpa: quota turns");
  ctx.on("llm/stream", (options, next) => {
    try {
      turns.request(options);
    } catch {
      /* recording never affects the call */
    }
    return next();
  });
  ctx.on("api-session/status", (sessionId, running) => {
    try {
      turns.status(sessionId, running);
    } catch {
      /* ignore */
    }
  });

  return { quota };
}
