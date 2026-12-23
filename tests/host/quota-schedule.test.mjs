// Quota refresh schedule wiring: the global interval setting and the turn-based refresh listeners.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeState } from "../../lib/index.js";
import { managementKeyRef } from "../../lib/quota/index.js";
import { mountPlugin } from "../helpers/host-mount.mjs";
import { recordedFetch } from "../helpers/model-fixtures.mjs";
import { scenarioHandler } from "../helpers/quota-harness.mjs";

const STATE = { accounts: [{ id: "default", baseURL: "http://b.test", selectedModels: ["claude-opus-5-5"] }] };

/** CPA catalogs from the recorded server, management routes from the quota scenario. */
function cpaFetch(calls) {
  const catalogs = recordedFetch({ "b.test": "server-b" });
  const management = scenarioHandler();
  return async (url, init = {}) => {
    if (String(url).includes("/management/")) {
      calls.push(String(url));
      return management(String(url), init.body === undefined ? undefined : JSON.parse(init.body));
    }
    return catalogs(url, init);
  };
}

async function until(check, what) {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("quota refresh schedule (host)", () => {
  it("normalizes quotaRefreshMinutes: default 180, 0 = off, 30–1440 minutes", () => {
    assert.equal(normalizeState({ accounts: [] }).quotaRefreshMinutes, 180);
    assert.equal(normalizeState({ provider: "cli-proxy" }).quotaRefreshMinutes, 180, "a v1 file migrates with the default");
    for (const value of [0, 30, 360, 1440]) assert.equal(normalizeState({ quotaRefreshMinutes: value, accounts: [] }).quotaRefreshMinutes, value);
    assert.equal(normalizeState({ quotaRefreshMinutes: "60", accounts: [] }).quotaRefreshMinutes, 60, "numeric text like the other numeric globals");
    for (const value of [10, 1441, 90.5, -1, "soon", null]) assert.equal(normalizeState({ quotaRefreshMinutes: value, accounts: [] }).quotaRefreshMinutes, 180, String(value));
  });

  it("saves the interval as a global setting", async () => {
    const m = mountPlugin({ state: STATE, fetchImpl: recordedFetch({ "b.test": "server-b" }) });
    try {
      let res = await m.call("GET", "/api/dsh-cliproxyapi/status");
      assert.equal(res.body.global.quotaRefreshMinutes, 180);
      res = await m.call("POST", "/api/dsh-cliproxyapi/save", { quotaRefreshMinutes: 0 });
      assert.equal(res.code, 200, res.body?.error);
      assert.equal(res.body.global.quotaRefreshMinutes, 0);
      assert.equal(JSON.parse(readFileSync(join(m.stateDir, "state.json"), "utf8")).quotaRefreshMinutes, 0);
      assert.equal(res.body.accounts[0].config.baseURL, "http://b.test", "a global-only save leaves the account alone");
    } finally {
      m.dispose();
    }
  });

  it("refreshes the account once a task that used it has finished; the call itself is untouched", async () => {
    const calls = [];
    const m = mountPlugin({ state: STATE, fetchImpl: cpaFetch(calls), credentials: { [managementKeyRef("default")]: "mgmt-key" } });
    try {
      const listeners = m.listeners["llm/stream"] ?? [];
      assert.equal(listeners.length, 2, "tool-name repair and the turn recorder");
      const record = listeners[1];
      const [status] = m.listeners["api-session/status"] ?? [];
      assert.equal(typeof status, "function");

      const upstream = (async function* () {})();
      const options = Object.freeze({ sessionId: "s1", provider: "cli-proxy-messages", model: "claude-opus-5-5", messages: [] });
      for (let i = 0; i < 5; i++) assert.equal(record(options, () => upstream), upstream, "the stream is passed on as is");
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(calls.length, 0, "nothing is read while the task runs");

      status("s1", false);
      await until(async () => (await m.call("GET", "/api/dsh-cliproxyapi/quota/status")).body.quota.accounts[0].fetchedAt !== undefined, "the quota refresh");
      // The scenario server is a pre-v8 CPA: each cycle lists credentials on v0 (after one v8 404).
      const listings = () => calls.filter((u) => new URL(u).pathname === "/v0/management/auth-files").length;
      assert.equal(listings(), 1, "one refresh for the whole task");
      const stored = JSON.parse(readFileSync(join(m.stateDir, "quota-state.json"), "utf8"));
      assert.equal(stored.version, 2);
      assert.ok(Array.isArray(stored.cache.default.credentials));

      // The next task ends within the minimum interval: no refresh now.
      record(Object.freeze({ sessionId: "s2", provider: "cli-proxy", model: "gpt-6.1-sol", messages: [] }), () => upstream);
      status("s2", false);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(listings(), 1);
      assert.throws(() => record(null, () => { throw new Error("next ran"); }), /next ran/, "even a malformed request reaches next()");
    } finally {
      m.dispose();
    }
    assert.ok(existsSync(join(m.stateDir, "quota-state.json")));
  });
});
