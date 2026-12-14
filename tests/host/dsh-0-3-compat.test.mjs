// DSH 0.3 surface compatibility: prompt-context admission, subagent roots, HTTP admission, emit errors.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SANITIZE_REPLACEMENT,
  SANITIZED_CONTEXT_SUFFIX,
  assemblyProvider,
  contextDetacher,
  sanitizeAssembly,
  sanitizedContextName,
} from "../../lib/host/prompt-sanitize.js";
import { admitRequest } from "../../lib/host/http-gate.js";
import { mountPlugin } from "../helpers/host-mount.mjs";
import { mediaConsentFixture } from "../helpers/host-consent.mjs";

const PHRASE_CONTEXTS = () => [
  { name: "working-directory:current", text: 'Current working directory: "D:\\\\DeepSeek Harness\\\\w".', interpolate: false },
  { name: "app:harness-source", text: "Current DeepSeek Harness implementation checkout: \"x\".", interpolate: false },
  { name: "plain", text: "nothing to change" },
];

/** A 0.3-style systemPrompt whose refreshContext restores the required registrations. */
const fakeSystemPrompt = (required = ["working-directory:current"]) => ({
  calls: 0,
  refreshContext(assembly, _context) {
    this.calls += 1;
    const accepted = assembly.contexts.map((entry) => entry.name);
    return { ...assembly, contexts: [...assembly.contexts, ...required.filter((name) => !accepted.includes(name)).map((name) => ({ name, text: "raw" }))] };
  },
});

describe("DSH 0.3 compatibility", () => {
  it("renames changed optional contexts so refreshContext keeps them, never required or unchanged ones", () => {
    const assembly = Object.freeze({
      sections: [{ name: "harness:identity", order: -1000, text: "You are an AI agent powered by DeepSeek Harness." }],
      contexts: PHRASE_CONTEXTS(),
      variables: {},
    });
    const detach = contextDetacher(fakeSystemPrompt(), {});
    const out = sanitizeAssembly(assembly, undefined, { detachContext: detach });
    assert.deepEqual(out.contexts.map((c) => c.name), [
      "working-directory:current",
      `app:harness-source${SANITIZED_CONTEXT_SUFFIX}`,
      "plain",
    ]);
    assert.equal(out.contexts[1].text, `Current ${DEFAULT_SANITIZE_REPLACEMENT} implementation checkout: "x".`);
    assert.equal(out.contexts[1].interpolate, false, "other context fields survive the rename");
    assert.equal(out.contexts[2], assembly.contexts[2], "unchanged contexts keep identity");
    assert.equal(out.sections[0].name, "harness:identity", "sections are never renamed");
    assert.equal(sanitizedContextName(`a${SANITIZED_CONTEXT_SUFFIX}`), `a${SANITIZED_CONTEXT_SUFFIX}`, "renaming is idempotent");
    // Older Hosts (no options) keep the in-place rewrite.
    assert.deepEqual(sanitizeAssembly(assembly).contexts.map((c) => c.name), ["working-directory:current", "app:harness-source", "plain"]);
  });

  it("keeps every context name without refreshContext or when the probe fails", () => {
    assert.equal(contextDetacher(undefined, {}), undefined);
    assert.equal(contextDetacher({}, {}), undefined);
    assert.equal(contextDetacher({ refreshContext: () => { throw new Error("boom"); } }, {}), undefined);
    const out = sanitizeAssembly({ sections: [], contexts: PHRASE_CONTEXTS(), variables: {} }, "X", { detachContext: () => { throw new Error("bad"); } });
    assert.equal(out.contexts[1].name, "app:harness-source");
    assert.equal(out.contexts[1].text, 'Current X implementation checkout: "x".');
  });

  it("finds the step provider from modelSelection, else the agent options", () => {
    assert.equal(assemblyProvider({ modelSelection: { provider: "cli-proxy" }, agent: { options: { provider: "other" } } }), "cli-proxy");
    assert.equal(assemblyProvider({ agent: { options: { provider: "cli-proxy-gemini" } } }), "cli-proxy-gemini");
    assert.equal(assemblyProvider({ modelSelection: { provider: "" } }), undefined);
    assert.equal(assemblyProvider(undefined), undefined);
  });

  it("the mounted waterfall sanitizes for a sanitized route and detaches contexts on a 0.3 Host", async () => {
    const systemPrompt = fakeSystemPrompt();
    const m = mountPlugin({
      state: { version: 2, accounts: [{ id: "default", provider: "cli-proxy", baseURL: "http://m.test" }] },
      fetchImpl: async () => new Response("{}", { status: 503 }),
      extraServices: { systemPrompt },
    });
    try {
      const [listener] = m.listeners["system-prompt/assemble"];
      const assembly = { sections: [{ name: "harness:identity", order: -1000, text: "powered by DeepSeek Harness." }], contexts: PHRASE_CONTEXTS(), variables: {} };
      const viaOptions = await listener(assembly, { agent: { options: { provider: "cli-proxy" } } }, () => Promise.resolve(assembly));
      assert.equal(viaOptions.sections[0].text, `powered by ${DEFAULT_SANITIZE_REPLACEMENT}.`);
      assert.equal(viaOptions.contexts[1].name, `app:harness-source${SANITIZED_CONTEXT_SUFFIX}`);
      assert.equal(viaOptions.contexts[0].name, "working-directory:current");
      assert.equal(systemPrompt.calls, 1);
      // A route of no sanitizing account passes through untouched and probes nothing.
      const other = await listener(assembly, { modelSelection: { provider: "deepseek" } }, () => Promise.resolve(assembly));
      assert.equal(other, assembly);
      assert.equal(systemPrompt.calls, 1);
    } finally {
      m.dispose();
    }
  });

  it("asks the subagent tree root from ctx.subagents.rootOf when the registry has no isOwnedBy", async () => {
    const f = await mediaConsentFixture();
    try {
      delete f.services.agents.isOwnedBy;
      f.services.subagents = { rootOf: (agent) => (agent === f.child ? f.root : agent) };
      const pending = f.call();
      const entry = await f.question(0);
      assert.equal(entry.request.agent, f.root, "the live root owns the native question");
      entry.select("Allow / 允许");
      const out = await pending;
      assert.equal(out.status, "done");
      assert.equal((await f.session()).agent.used, 4, "the root session is charged");
      assert.equal((await f.session(f.child.id)).agent.used, 0);
    } finally {
      f.m.dispose();
    }
  });

  it("an unresolvable delegated caller stays itself, so consent fails closed", async () => {
    const f = await mediaConsentFixture();
    try {
      delete f.services.agents.isOwnedBy;
      f.services.subagents = { rootOf: () => { throw new Error("UNAUTHORIZED"); } };
      const pending = f.call();
      const entry = await f.question(0);
      assert.equal(entry.request.agent, f.child);
      entry.reject();
      await assert.rejects(pending, /could not be shown/);
      assert.deepEqual(f.posts, [], "no paid request without consent");
    } finally {
      f.m.dispose();
    }
  });

  it("defers the POST host allowlist to connection.admit when the Host no longer publishes trustedHosts", () => {
    const respond = () => {
      const res = { writeHead: (code) => (res.code = code), end: () => {} };
      return res;
    };
    const req = { method: "POST", headers: { host: "remote.test:3080", origin: "https://remote.test:3080" } };
    const modern = { get: (name) => (name === "connection" ? { admit: () => ({ rejection: 401 }), allowsRemoteAuthorities: true } : undefined) };
    assert.equal(admitRequest(modern, req, respond(), "POST"), true);
    const legacy = { get: (name) => (name === "connection" ? { trustedHosts: [] } : undefined) };
    const res = respond();
    assert.equal(admitRequest(legacy, req, res, "POST"), false, "an old Host's published allowlist still applies");
    assert.equal(res.code, 403);
    const none = respond();
    assert.equal(admitRequest({ get: () => undefined }, req, none, "POST"), false, "no connection service: loopback only");
    // Cross-site and Origin checks still apply on a 0.3 Host.
    const cross = respond();
    assert.equal(admitRequest(modern, { method: "POST", headers: { host: "remote.test:3080", origin: "https://evil.test" } }, cross, "POST"), false);
    assert.equal(cross.code, 403);
  });
});
