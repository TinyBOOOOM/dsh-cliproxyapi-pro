// Quota refresh schedule: persisted snapshot, timed interval, manual cooldown and model-scoped refresh.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { QUOTA_TTL_MS, normalizeQuotaAuthState } from "../../lib/quota/index.js";
import { FAKE_KEY, START, json, harness, scenarioHandler, credentialById } from "../helpers/quota-harness.mjs";

const memoryStore = () => {
  const box = { stored: undefined };
  box.store = { read: () => box.stored, write: (value) => { box.stored = structuredClone(value); } };
  return box;
};
const tick = () => new Promise((r) => setImmediate(r));
const probesOf = (h, index) => h.calls.filter((c) => c.body?.auth_index === index).length;

describe("quota refresh schedule", () => {
  it("restores the last snapshot after a reload without starting a refresh", async () => {
    const box = memoryStore();
    const first = harness({ handler: scenarioHandler(), authStore: box.store });
    const fresh = await first.controller.refresh("default");
    first.controller.dispose();
    assert.equal(box.stored.version, 2);
    assert.equal(box.stored.cache.default.attemptedAt, new Date(START).toISOString());
    assert.equal(box.stored.cache.default.fullAt, new Date(START).toISOString());
    assert.equal(box.stored.cache.default.origin, "http://127.0.0.1:8317");
    assert.equal(JSON.stringify(box.stored).includes(FAKE_KEY), false, "the stored snapshot holds no key");

    const next = harness({ handler: scenarioHandler(), authStore: box.store });
    next.clock.now += 60 * 1000;
    let snap = await next.controller.snapshot();
    await tick();
    assert.equal(next.calls.length, 0, "a reload reads the stored snapshot instead of upstream");
    assert.equal(snap.accounts[0].state, "ok");
    assert.equal(snap.accounts[0].fetchedAt, fresh.accounts[0].fetchedAt);
    assert.deepEqual(credentialById(snap.accounts[0], "codex.json").windows, credentialById(fresh.accounts[0], "codex.json").windows);

    next.clock.now = START + QUOTA_TTL_MS;
    snap = await next.controller.snapshot();
    assert.equal(snap.refreshing, true, "the timed interval counts from the stored attempt");
    await next.controller.refresh("default");
    next.controller.dispose();
  });

  it("reads a version 1 file losslessly and drops invalid cache entries", () => {
    const v1 = { version: 1, accounts: { default: { authFailures: 2, errorCode: "forbidden", errorStatus: 403, failedAt: "2026-10-21T06:00:00.000Z" } } };
    assert.deepEqual(normalizeQuotaAuthState(v1), { version: 2, accounts: v1.accounts, cache: {} });
    const state = normalizeQuotaAuthState({
      cache: {
        ok: { attemptedAt: "2026-10-21T06:00:00.000Z", fetchedAt: "2026-10-21T06:00:00.000Z", credentials: [{ id: "a", autoRefreshPaused: true }, { nope: 1 }] },
        noTime: { credentials: [] },
        "bad id": { attemptedAt: "2026-10-21T06:00:00.000Z" },
      },
    });
    assert.deepEqual(Object.keys(state.cache), ["ok"]);
    assert.deepEqual(state.cache.ok.credentials, [{ id: "a", autoRefreshPaused: false }], "pauses are not restored");
  });

  it("drops a stored snapshot of another CPA server", async () => {
    const box = memoryStore();
    const first = harness({ handler: scenarioHandler(), authStore: box.store });
    await first.controller.refresh("default");
    first.controller.dispose();
    const next = harness({ handler: scenarioHandler(), authStore: box.store });
    next.accounts[0].endpoint = "http://10.0.0.2:8317/v1";
    const snap = await next.controller.snapshot();
    assert.equal(snap.accounts[0].credentials.length, 0);
    assert.equal(snap.refreshing, true, "the new server is read at once");
    await next.controller.refresh("default");
    assert.ok(next.calls.every((c) => c.url.startsWith("http://10.0.0.2:8317/")));
    next.controller.dispose();
  });

  it("follows the configured interval; 0 reads a never-read account once and then only on demand", async () => {
    let minutes = 60;
    const h = harness({ handler: scenarioHandler(), autoRefreshMs: () => minutes * 60 * 1000 });
    await h.controller.refresh("default");
    const count = h.calls.length;
    h.clock.now += 60 * 60 * 1000 - 1;
    assert.equal((await h.controller.snapshot()).refreshing, false);
    h.clock.now += 1;
    assert.equal((await h.controller.snapshot()).refreshing, true);
    await h.controller.refresh("default");
    minutes = 0;
    h.clock.now += 10 * 24 * 60 * 60 * 1000;
    const before = h.calls.length;
    assert.equal((await h.controller.snapshot()).refreshing, false, "no timed refresh while off");
    await tick();
    assert.equal(h.calls.length, before);
    assert.ok(before > count);

    const off = harness({ handler: scenarioHandler(), autoRefreshMs: () => 0 });
    assert.equal((await off.controller.snapshot()).refreshing, true, "an account never read is read once");
    await off.controller.refresh("default");
    off.clock.now += 10 * 24 * 60 * 60 * 1000;
    assert.equal((await off.controller.snapshot()).refreshing, false);
    h.controller.dispose();
    off.controller.dispose();
  });

  it("stretches the interval by at most the jitter", async () => {
    for (const [random, factor] of [[0, 0.9], [1, 1.1]]) {
      const h = harness({ handler: scenarioHandler() });
      // A harness fixes random() at 0.5; rebuild one with a chosen value.
      const { createQuotaController } = await import("../../lib/quota/index.js");
      const controller = createQuotaController({
        listAccounts: () => h.accounts,
        resolveKey: async () => FAKE_KEY,
        describeKey: async () => ({ configured: true }),
        fetch: async (url, init = {}) => (h.calls.push({ url }), scenarioHandler()(url, init.body === undefined ? undefined : JSON.parse(init.body))),
        now: () => h.clock.now,
        random: () => random,
        manualCooldownMs: 0,
      });
      await controller.refresh("default");
      const due = Math.ceil(QUOTA_TTL_MS * factor);
      h.clock.now = START + due - 1;
      assert.equal((await controller.snapshot()).refreshing, false, `not before ${factor}× the interval`);
      h.clock.now = START + due;
      assert.equal((await controller.snapshot()).refreshing, true, `at ${factor}× the interval`);
      await controller.refresh("default");
      controller.dispose();
    }
  });

  it("runs a manual refresh at most once per cooldown, across callers", async () => {
    const h = harness({ handler: scenarioHandler(), manualCooldownMs: 120 * 1000 });
    await h.controller.refresh("default");
    const count = h.calls.length;
    h.clock.now += 30 * 1000;
    let snap = await h.controller.refresh("default");
    assert.equal(h.calls.length, count, "a second click (any tab) is ignored");
    assert.equal(snap.accounts[0].cooldownUntil, new Date(START + 120 * 1000).toISOString());
    await h.controller.refresh();
    assert.equal(h.calls.length, count, "refresh-all skips accounts in cooldown");
    h.clock.now = START + 120 * 1000;
    snap = await h.controller.refresh("default");
    assert.ok(h.calls.length > count);
    assert.equal(snap.accounts[0].cooldownUntil, new Date(START + 240 * 1000).toISOString());
    const saved = h.calls.length;
    await h.controller.saveKey("default", { managementKey: "another-key" });
    assert.ok(h.calls.length > saved, "saving a key is not held back by the cooldown");
    h.controller.dispose();
  });

  it("refreshes only the credentials serving the used models after a task", async () => {
    const h = harness({ handler: scenarioHandler() });
    const full = await h.controller.refresh("default");
    const codex = probesOf(h, "2");
    const claude = probesOf(h, "1");
    h.clock.now += 5 * 60 * 1000;
    await h.controller.refreshModels("default", ["gpt-6.1-sol"]);
    assert.equal(probesOf(h, "2"), codex + 1, "the serving credential is probed");
    assert.equal(probesOf(h, "1"), claude, "other credentials are not");
    assert.equal(h.controller.lastAttemptAt("default"), h.clock.now);
    const snap = await h.controller.snapshot();
    assert.deepEqual(credentialById(snap.accounts[0], "claude.json").windows, credentialById(full.accounts[0], "claude.json").windows);
    assert.equal(snap.accounts[0].credentials.length, full.accounts[0].credentials.length);

    // A partial refresh does not move the timed full refresh.
    h.clock.now = START + QUOTA_TTL_MS;
    assert.equal((await h.controller.snapshot()).refreshing, true);
    await h.controller.refresh("default");

    // A model no credential is known to serve refreshes the whole account.
    const before = probesOf(h, "1");
    await h.controller.refreshModels("default", ["mystery-model"]);
    assert.ok(probesOf(h, "1") > before);
    h.controller.dispose();
  });

  it("skips paused, disabled and keyless accounts after a task", async () => {
    const failing = harness({ handler: () => json(503, {}) });
    await failing.controller.refresh("default");
    const count = failing.calls.length;
    await failing.controller.refreshModels("default", ["gpt-6.1-sol"]);
    assert.equal(failing.calls.length, count, "a paused account stays paused");

    const disabled = harness({ handler: scenarioHandler() });
    disabled.accounts[0].enabled = false;
    await disabled.controller.refreshModels("default", ["gpt-6.1-sol"]);
    const keyless = harness({ keys: {}, handler: scenarioHandler() });
    await keyless.controller.refreshModels("default", ["gpt-6.1-sol"]);
    await keyless.controller.refreshModels("missing", ["gpt-6.1-sol"]);
    assert.equal(disabled.calls.length + keyless.calls.length, 0);
    assert.equal(keyless.controller.lastAttemptAt("missing"), undefined);
  });
});
