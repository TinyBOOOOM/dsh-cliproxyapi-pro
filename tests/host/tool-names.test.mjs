// Tool-name repair: matching rule, stream rewriting, per-account routes and the llm/stream listener.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { patchAccount, resolveConfig } from "../../lib/index.js";
import { accountPatchFromInput } from "../../lib/host/apply-utils.js";
import { declaredToolNames, repairedToolName, repairToolCallStream } from "../../lib/host/tool-names.js";
import { harness } from "../helpers/host-harness.mjs";
import { mountPlugin } from "../helpers/host-mount.mjs";
import { fakeServers, MEDIA_SERVERS } from "../helpers/host-catalog.mjs";

const TOOLS = ["pwsh", "write", "read", "grep", "web_fetch", "job_output", "apply_patch"];
const declared = new Set(TOOLS);

async function* chunks(list) {
  for (const chunk of list) yield chunk;
}
async function collect(iterable) {
  const out = [];
  for await (const chunk of iterable) out.push(chunk);
  return out;
}
// One Anthropic-style tool call as the adapters stream it.
const call = (index, id, name) => [
  { type: "block-start", index, blockType: "tool-call" },
  { type: "tool-call-delta", index, id, name, argumentsDelta: "{}" },
  Object.freeze({ type: "block-end", index, block: Object.freeze({ type: "tool-call", id, name, arguments: "{}" }) }),
];

describe("tool name repair", () => {
  it("repairs only an undeclared one-word alias of a declared tool", () => {
    // Names seen in session logs, each a CPA alias without its mcp__ prefix.
    for (const [name, real] of [["lawn_pwsh", "pwsh"], ["raise_write", "write"], ["clock_read", "read"], ["spoil_grep", "grep"], ["because_web_fetch", "web_fetch"], ["beauty_job_output", "job_output"]]) {
      assert.equal(repairedToolName(name, declared), real, name);
    }
    for (const name of ["pwsh", "web_fetch", "job_output", "apply_patch"]) assert.equal(repairedToolName(name, declared), undefined, `${name} is declared`);
    for (const name of [
      "smoke_ops_read_files", // the rest is not a declared tool
      "lawn_bash",
      "two_word_pwsh", // only one leading word is dropped
      "Lawn_pwsh", // the alias word is lowercase
      "_pwsh",
      "mcp__give_more__lawn_pwsh", // CPA restores prefixed names itself
      "lawnpwsh",
      "",
    ]) {
      assert.equal(repairedToolName(name, declared), undefined, name);
    }
    assert.equal(repairedToolName(undefined, declared), undefined);
    assert.deepEqual([...declaredToolNames({ tools: [{ name: "pwsh" }, { name: "" }, {}, null] })], ["pwsh"]);
    assert.equal(declaredToolNames({}).size, 0);
  });

  it("rewrites the delta and the finished block, once reported per call, and passes everything else through", async () => {
    const text = [{ type: "block-start", index: 0, blockType: "text" }, { type: "text-delta", index: 0, text: "hi" }];
    const finish = { type: "finish", reason: { kind: "tool-calls" } };
    const source = [...text, ...call(1, "c1", "lawn_pwsh"), ...call(2, "c2", "write"), ...call(3, "c3", "unknown_thing"), finish];
    const repairs = [];
    const out = await collect(repairToolCallStream(chunks(source), declared, (from, to) => repairs.push([from, to])));
    assert.equal(out.length, source.length);
    assert.equal(out[3].name, "pwsh");
    assert.equal(out[4].block.name, "pwsh");
    assert.equal(out[4].block.id, "c1");
    assert.equal(source[4].block.name, "lawn_pwsh", "frozen input chunks are copied, not mutated");
    for (const i of [0, 1, 2, 5, 6, 7, 8, 9, 10, 11]) assert.equal(out[i], source[i], `chunk ${i} passes through`);
    assert.deepEqual(repairs, [["lawn_pwsh", "pwsh"]]);
    // A failing notifier never breaks the stream.
    const again = await collect(repairToolCallStream(chunks(call(0, "c9", "raise_write")), declared, () => { throw new Error("log down"); }));
    assert.equal(again[2].block.name, "write");
  });

  it("maps only accounts that switched it on to their managed routes; off by default", () => {
    assert.equal(resolveConfig({}).repairToolNames, false);
    assert.equal(patchAccount({ id: "default", provider: "cli-proxy" }, {}).repairToolNames, false);
    assert.equal(patchAccount({ id: "default", provider: "cli-proxy" }, { repairToolNames: true }).repairToolNames, true);
    assert.equal(accountPatchFromInput({ repairToolNames: true }).repairToolNames, true);
    assert.equal(accountPatchFromInput({ repairToolNames: "yes" }).repairToolNames, undefined);
    const { controller } = harness({ accounts: [{ id: "a", provider: "cli-proxy", repairToolNames: true }, { id: "b", provider: "cli-proxy-2" }] });
    const routes = controller.repairToolNameRoutes();
    assert.deepEqual([...routes].sort(), ["cli-proxy", "cli-proxy-gemini", "cli-proxy-messages", "cli-proxy-responses"]);
  });

  it("apply() repairs the stream of a switched-on account's route only", async () => {
    const state = {
      version: 2,
      accounts: [
        { id: "a", provider: "cli-proxy", baseURL: "http://m.test", selectedModels: [], repairToolNames: true },
        { id: "b", provider: "cli-proxy-2", baseURL: "http://m.test", selectedModels: [], apiKeyEnv: "CLI_PROXY_API_KEY_2" },
      ],
    };
    const m = mountPlugin({ state, fetchImpl: fakeServers(MEDIA_SERVERS), generation: false });
    try {
      const [listener] = m.listeners["llm/stream"] ?? [];
      assert.equal(typeof listener, "function", "the llm/stream listener is registered");
      const tools = TOOLS.map((name) => ({ name, description: "", parameters: {} }));
      const run = (provider, extra = {}) => {
        const upstream = chunks(call(0, "c1", "lawn_pwsh"));
        return collect(listener(Object.freeze({ provider, model: "claude-opus-5-5", messages: [], tools, ...extra }), () => upstream));
      };
      assert.equal((await run("cli-proxy-messages"))[2].block.name, "pwsh", "a sibling route of the account is covered");
      assert.equal((await run("cli-proxy-2-messages"))[2].block.name, "lawn_pwsh", "an account with the switch off is untouched");
      assert.equal((await run("deepseek-account"))[2].block.name, "lawn_pwsh", "routes this plugin does not own are untouched");
      assert.equal((await run("cli-proxy", { tools: undefined }))[2].block.name, "lawn_pwsh", "no declared tools, nothing to repair");
      const passthrough = chunks([]);
      assert.equal(listener({ provider: "deepseek-account" }, () => passthrough), passthrough, "untouched routes get the next stream itself");
    } finally {
      m.dispose();
    }
  });
});
