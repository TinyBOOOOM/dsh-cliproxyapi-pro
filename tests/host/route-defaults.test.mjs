// Route fields the plugin adds only when a managed route lacks them.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, CpaRuntime } from "../../lib/index.js";
import { REQUEST_IMAGE_MAX_DIMENSION } from "../../lib/host/routes.js";
import { fakeCpa, fakeServers, MEDIA_SERVERS } from "../helpers/host-catalog.mjs";
import { mountPlugin } from "../helpers/host-mount.mjs";

describe("managed route defaults", () => {
  const catalog = [
    { slug: "claude-opus-5-5", owned_by: "anthropic", input_modalities: ["text", "image"] },
    { slug: "gpt-oss-120b-medium", owned_by: "antigravity" },
  ];
  const setup = (providers, routeDefaults) => {
    const calls = [];
    const runtime = new CpaRuntime({
      settings: {
        mutate: async (ns, ops) => {
          calls.push({ ns, ops });
          for (const op of ops) {
            if (ns !== "llm-pi-ai") continue;
            if (op.op === "set") providers[op.path[1]] = op.value;
            else delete providers[op.path[1]];
          }
        },
      },
      config: () =>
        resolveConfig({ provider: "cli-proxy", baseURL: "http://127.0.0.1:8317", selectedModels: catalog.map((m) => m.slug) }),
      resolveApiKey: async () => "sk-test",
      readExistingPiAiRoute: (key) => providers[key],
      readDefaultModel: () => undefined,
      ...(routeDefaults === undefined ? {} : { routeDefaults }),
      fetch: fakeCpa(catalog),
    });
    return { runtime, calls };
  };

  it("caps image size on every managed route, then writes nothing more", async () => {
    const providers = {};
    const { runtime, calls } = setup(providers, () => ({ requestImageMaxDimension: REQUEST_IMAGE_MAX_DIMENSION }));
    await runtime.refresh();
    assert.equal(runtime.status().state, "connected", runtime.status().error);
    assert.deepEqual(Object.keys(providers).sort(), ["cli-proxy", "cli-proxy-messages"]);
    for (const route of Object.values(providers)) assert.equal(route.requestImageMaxDimension, 2000);

    calls.length = 0;
    await runtime.refresh();
    assert.equal(calls.length, 0, "an unchanged sync performs zero writes");
  });

  it("keeps a value the user set and adds the cap to an existing route without one", async () => {
    const providers = {
      "cli-proxy": { api: "openai-completions", baseURL: "http://127.0.0.1:8317/v1", models: [], requestImageMaxDimension: 8000 },
      "cli-proxy-messages": { api: "anthropic-messages", baseURL: "http://127.0.0.1:8317", models: [], retryPolicy: { mode: "normal", maxRetries: 2 } },
    };
    const { runtime } = setup(providers, () => ({ requestImageMaxDimension: REQUEST_IMAGE_MAX_DIMENSION }));
    await runtime.refresh();
    assert.equal(providers["cli-proxy"].requestImageMaxDimension, 8000, "a user value wins");
    assert.equal(providers["cli-proxy-messages"].requestImageMaxDimension, 2000);
    assert.deepEqual(providers["cli-proxy-messages"].retryPolicy, { mode: "normal", maxRetries: 2 });
  });

  it("adds nothing when the host schema has no such field", async () => {
    const providers = {};
    const { runtime } = setup(providers, () => ({}));
    await runtime.refresh();
    for (const route of Object.values(providers)) assert.equal("requestImageMaxDimension" in route, false);
    const bare = {};
    await setup(bare, undefined).runtime.refresh();
    for (const route of Object.values(bare)) assert.equal("requestImageMaxDimension" in route, false);
  });

  it("apply() sends the cap only when the live pi-ai schema declares the field", async () => {
    const state = { version: 2, accounts: [{ id: "default", baseURL: "http://m.test", selectedModels: [] }] };
    const schemaWith = { properties: { providers: { additionalProperties: { properties: { requestImageMaxDimension: { type: "integer" } } } } } };
    for (const [piAiSchema, expected] of [[schemaWith, 2000], [{ properties: {} }, undefined], [undefined, undefined]]) {
      const m = mountPlugin({ state, fetchImpl: fakeServers(MEDIA_SERVERS), generation: false, piAiSchema });
      try {
        await m.call("POST", "/api/dsh-cliproxyapi/refresh", {});
        const routes = Object.values(m.providers);
        assert.ok(routes.length > 0, "the account synced routes");
        for (const route of routes) assert.equal(route.requestImageMaxDimension, expected);
      } finally {
        m.dispose();
      }
    }
  });
});
