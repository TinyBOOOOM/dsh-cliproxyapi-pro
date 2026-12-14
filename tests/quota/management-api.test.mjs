// CPA management API contract negotiation: v8 preferred, v0 fallback, automatic switching.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MANAGEMENT_APIS, MANAGEMENT_API_ORDER } from "../../lib/quota/index.js";
import { json, apiOk, harness, scenarioHandler, servedPath, credentialById } from "../helpers/quota-harness.mjs";

const paths = (h) => h.calls.map((c) => new URL(c.url).pathname);
const managementPaths = (h) => paths(h).filter((p) => p.includes("/management"));

const PLUGIN_QUOTA = {
  subscription: { plan: "pro", tierName: "OpenCode Pro" },
  groups: [{ displayName: "All models", buckets: [{ window: "5h", remainingFraction: 0.8, resetTime: "2026-10-21T09:00:00Z" }] }],
};

describe("CPA management API contracts", () => {
  it("prefers v8 and lists both route sets", () => {
    assert.deepEqual(MANAGEMENT_API_ORDER, ["v8", "v0"]);
    assert.equal(MANAGEMENT_APIS.v8.credentials, "/v8/management/credentials");
    assert.equal(MANAGEMENT_APIS.v8.apiCall, "/v8/management/requests/api-call");
    assert.equal(MANAGEMENT_APIS.v0.credentials, "/v0/management/auth-files");
    assert.equal(MANAGEMENT_APIS.v0.quotaFetch, "/v0/management/quota/fetch");
  });

  it("uses only v8 routes on a CPA that serves both contracts", async () => {
    const h = harness({ handler: scenarioHandler({ api: "both" }) });
    const snap = await h.controller.refresh("default");
    const account = snap.accounts[0];
    assert.equal(account.state, "ok");
    assert.equal(account.managementApi, "v8");
    assert.equal(account.credentials.length, 4);
    assert.equal(credentialById(account, "codex.json").quotaState, "ok");
    assert.deepEqual(credentialById(account, "codex.json").models, ["gpt-6.1-sol"]);
    const used = managementPaths(h);
    assert.equal(used.some((p) => p.startsWith("/v0/")), false, used.join(", "));
    assert.ok(used.includes("/v8/management/credentials"));
    assert.ok(used.includes("/v8/management/credentials/models"));
    assert.ok(used.includes("/v8/management/requests/api-call"));
  });

  it("works on a CPA whose v0 routes are removed", async () => {
    const h = harness({ handler: scenarioHandler({ api: "v8" }) });
    const account = (await h.controller.refresh("default")).accounts[0];
    assert.equal(account.state, "ok");
    assert.equal(account.managementApi, "v8");
    assert.equal(credentialById(account, "claude.json").quotaState, "ok");
  });

  it("falls back to v0 on a pre-v8 CPA and remembers it for the next cycle", async () => {
    const h = harness({ handler: scenarioHandler({ api: "v0" }) });
    let account = (await h.controller.refresh("default")).accounts[0];
    assert.equal(account.state, "ok");
    assert.equal(account.managementApi, "v0");
    assert.deepEqual(managementPaths(h).slice(0, 2), ["/v8/management/credentials", "/v0/management/auth-files"]);
    assert.equal(managementPaths(h).filter((p) => p.startsWith("/v8/")).length, 1, "only the listing probes v8");

    h.calls.length = 0;
    account = (await h.controller.refresh("default")).accounts[0];
    assert.equal(account.state, "ok");
    assert.equal(managementPaths(h).some((p) => p.startsWith("/v8/")), false, "the remembered contract is tried first");
  });

  it("switches to v8 by itself when an upgraded CPA drops v0", async () => {
    let api = "v0";
    const h = harness({ handler: scenarioHandler({ api: () => api }) });
    assert.equal((await h.controller.refresh("default")).accounts[0].managementApi, "v0");

    api = "v8";
    h.calls.length = 0;
    const account = (await h.controller.refresh("default")).accounts[0];
    assert.equal(account.state, "ok");
    assert.equal(account.managementApi, "v8");
    assert.deepEqual(managementPaths(h).slice(0, 2), ["/v0/management/auth-files", "/v8/management/credentials"]);
    assert.equal(managementPaths(h).slice(1).some((p) => p.startsWith("/v0/")), false);
    assert.ok(h.logs.some((m) => /uses the CPA management API v8/.test(m)));
  });

  it("switches back to v0 when the server is downgraded", async () => {
    let api = "both";
    const h = harness({ handler: scenarioHandler({ api: () => api }) });
    assert.equal((await h.controller.refresh("default")).accounts[0].managementApi, "v8");
    api = "v0";
    const account = (await h.controller.refresh("default")).accounts[0];
    assert.equal(account.state, "ok");
    assert.equal(account.managementApi, "v0");
  });

  it("never tries the other contract after a rejected key", async () => {
    const h = harness({
      handler: (url) => (new URL(url).pathname.startsWith("/v8/") ? json(401, { error: "invalid management key" }) : json(200, { files: [] })),
    });
    const account = (await h.controller.refresh("default")).accounts[0];
    assert.equal(account.state, "error");
    assert.equal(account.errorCode, "unauthorized");
    assert.equal(account.authFailures, 1);
    assert.deepEqual(managementPaths(h), ["/v8/management/credentials"], "one request per cycle against CPA's ban counter");
  });

  it("reports the missing route when neither contract answers", async () => {
    const h = harness({ handler: () => json(404, {}) });
    const account = (await h.controller.refresh("default")).accounts[0];
    assert.equal(account.state, "error");
    assert.equal(account.errorCode, "http");
    assert.equal(account.errorStatus, 404);
    assert.deepEqual(managementPaths(h), ["/v8/management/credentials", "/v0/management/auth-files"]);
    assert.equal(account.managementApi, undefined);
  });

  it("reads Meta's dca_token through the v8 credential download", async () => {
    const DCA = "dca:secret-meta-token-777";
    const h = harness({
      handler: (url, body) => {
        const p = servedPath(new URL(url).pathname, "v8");
        if (p === "/v0/management/auth-files") return json(200, { files: [{ name: "meta.json", type: "meta", auth_index: "9" }] });
        if (p === "/v0/management/auth-files/models") return json(200, { models: [{ id: "muse-code" }] });
        if (p === "/v0/management/auth-files/download") return json(200, { type: "meta", dca_token: DCA });
        if (p === "/v0/management/api-call") {
          return apiOk({ subs_tier_name: "Pro", subs_usage: { weekly: { used_percent: 50, resets_at: 1792915200 } } });
        }
        return json(404, {});
      },
    });
    const snap = await h.controller.refresh("default");
    assert.equal(snap.accounts[0].credentials[0].quotaState, "ok");
    assert.ok(paths(h).includes("/v8/management/credentials/download"));
    assert.equal(JSON.stringify(snap).includes(DCA), false);
  });

  it("reads plugin quota through /v8/management/plugins/<quota_plugin_id>/quota", async () => {
    const files = { files: [
      { name: "oc.json", type: "opencode", auth_index: "5", supports_quota: true, quota_provider: "opencode", quota_plugin_id: "z-oc/quota" },
      // v8 hides declarative quota_probe; a flag without a plugin id has no v8 route.
      { name: "decl.json", type: "custom", auth_index: "6", supports_quota: true },
    ] };
    const h = harness({
      handler: (url, body) => {
        const u = new URL(url);
        if (u.pathname.startsWith("/v0/")) return json(404, {});
        if (u.pathname === "/v8/management/credentials") return json(200, files);
        if (u.pathname === "/v8/management/credentials/models") return json(200, { models: [] });
        if (u.pathname === "/v8/management/plugins/z-oc%2Fquota/quota") {
          assert.deepEqual(body, { auth_index: "5" });
          return json(200, PLUGIN_QUOTA);
        }
        return json(404, {});
      },
    });
    const account = (await h.controller.refresh("default")).accounts[0];
    const oc = credentialById(account, "oc.json");
    assert.equal(oc.quotaState, "ok");
    assert.equal(oc.plan, "OpenCode Pro");
    assert.deepEqual(oc.windows.map((w) => [w.kind, w.remainingPercent]), [["5h", 80]]);
    assert.equal(credentialById(account, "decl.json").quotaState, "unsupported");
    assert.equal(paths(h).filter((p) => p.includes("/quota")).length, 1);
  });

  it("keeps v0's normalized quota/fetch for plugin quota on a pre-v8 CPA", async () => {
    const files = { files: [{ name: "decl.json", type: "custom", auth_index: "6", supports_quota: true, quota_probe: { url: "x" } }] };
    const h = harness({
      handler: (url, body) => {
        const u = new URL(url);
        if (u.pathname.startsWith("/v8/")) return json(404, {});
        if (u.pathname === "/v0/management/auth-files") return json(200, files);
        if (u.pathname === "/v0/management/auth-files/models") return json(200, { models: [] });
        if (u.pathname === "/v0/management/quota/fetch") {
          assert.deepEqual(body, { auth_index: "6", provider: "custom" });
          return json(200, PLUGIN_QUOTA);
        }
        return json(404, {});
      },
    });
    const account = (await h.controller.refresh("default")).accounts[0];
    assert.equal(credentialById(account, "decl.json").quotaState, "ok");
  });
});
