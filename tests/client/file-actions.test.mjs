// file-actions behavior of the shipped ModuleLoader client.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { clientHarness, nodes, content, flushClient, html } from "../helpers/client-harness.mjs";
import { update, reply, button, SCHEMA, capabilities, operation, json, runTimers, quotaData } from "../helpers/client-fixtures.mjs";

describe("image row file actions", () => {
  const harnessCtx = (live, get) => {
    const ctx = {
      effect(fn) { return fn(); },
      locale: { register: () => () => {}, bind: () => (key) => key },
      slots: { inject: (_name, fn) => fn(), register: (meta, render) => (live.push({ meta, render }), () => {}) },
      inject(_names, fn) { fn({ slots: ctx.slots, modelDirectories: { directoryFor: () => ({ store: null }) } }); },
      get,
    };
    return ctx;
  };
  const rowActions = (live) =>
    live.find((e) => e.meta.name === "conversation.chat.commandview").render({ node: { name: "cpa-image" }, sessionId: "s-1" }).props.fileActions;

  it("reach DSH 0.2.3+'s remote.desktopFiles service, ask the desktop once and pass reveal / application requests", async () => {
    const h = clientHarness();
    const live = [];
    const calls = [];
    let mounted = false;
    const desktopFiles = {
      canOpen() { calls.push(["can", this === desktopFiles]); return Promise.resolve({ ok: true, value: true }); },
      applications: async (request) => (calls.push(["apps", request]), { ok: true, value: [{ id: "x.exe", name: "X", default: true }, { bad: 1 }] }),
      open: async (request) => (calls.push(["open", request]), { ok: true, value: { opened: true } }),
    };
    // 0.3.0 still mounts remote.session, without the old file methods.
    const session = { selectModel: async () => ({ ok: true }) };
    h.apply(harnessCtx(live, (name) => (name === "remote.desktopFiles" && mounted ? desktopFiles : name === "remote.session" ? session : undefined)));
    const actions = rowActions(live);
    assert.equal(await actions.available(), false, "not mounted yet");
    mounted = true;
    assert.equal(await actions.available(), true);
    assert.equal(await actions.available(), true);
    assert.deepEqual(calls, [["can", true]], "asked once, as a method of the namespace");
    assert.deepEqual(JSON.parse(JSON.stringify(await actions.applications("D:\\a.png"))), [{ id: "x.exe", name: "X", default: true }]);
    assert.equal(await actions.open("D:\\a.png", "reveal"), true);
    await actions.open("D:\\a.png", "open", "x.exe");
    await actions.open("D:\\a.png", "open");
    assert.deepEqual(JSON.parse(JSON.stringify(calls.slice(1))), [
      ["apps", { path: "D:\\a.png" }],
      ["open", { path: "D:\\a.png", action: "reveal" }],
      ["open", { path: "D:\\a.png", application: "x.exe" }],
      ["open", { path: "D:\\a.png" }],
    ]);
  });

  it("prefer remote.desktopFiles over the old session methods and fail closed on refusals", async () => {
    const h = clientHarness();
    const live = [];
    const old = [];
    const session = {
      canOpenWorkspacePath: async () => (old.push("can"), { ok: true, value: true }),
      workspacePathApplications: async () => (old.push("apps"), { ok: true, value: [] }),
      openWorkspacePath: async () => (old.push("open"), { ok: true, value: { opened: true } }),
    };
    const desktopFiles = {
      canOpen: async () => ({ ok: true, value: false }),
      applications: async () => ({ ok: false, error: { code: "gateway/bad-request" } }),
      open: async () => { throw new Error("unreachable"); },
    };
    h.apply(harnessCtx(live, (name) => (name === "remote.desktopFiles" ? desktopFiles : name === "remote.session" ? session : undefined)));
    const actions = rowActions(live);
    assert.equal(await actions.available(), false);
    assert.equal(await actions.applications("D:\\a.png"), null);
    assert.equal(await actions.open("D:\\a.png", "reveal"), false);
    assert.deepEqual(old, [], "old session methods unused while desktopFiles exists");
  });

  it("fall back to DSH < 0.2.3's remote.session methods, ask the desktop once and pass reveal / application requests", async () => {
    const h = clientHarness();
    const live = [];
    const calls = [];
    let mounted = false;
    const session = {
      canOpenWorkspacePath: async () => (calls.push("can"), { ok: true, value: true }),
      workspacePathApplications: async (request) => (calls.push(["apps", request]), { ok: true, value: [{ id: "x.exe", name: "X", default: true }, { bad: 1 }] }),
      openWorkspacePath: async (request) => (calls.push(["open", request]), { ok: true, value: { opened: true } }),
    };
    h.apply(harnessCtx(live, (name) => (name === "remote.session" && mounted ? session : undefined)));
    const actions = rowActions(live);
    assert.equal(await actions.available(), false, "not mounted yet");
    mounted = true;
    assert.equal(await actions.available(), true);
    assert.equal(await actions.available(), true);
    assert.deepEqual(calls, ["can"], "asked once");
    assert.deepEqual(JSON.parse(JSON.stringify(await actions.applications("D:\\a.png"))), [{ id: "x.exe", name: "X", default: true }]);
    assert.equal(await actions.open("D:\\a.png", "reveal"), true);
    await actions.open("D:\\a.png", "open", "x.exe");
    await actions.open("D:\\a.png", "open");
    assert.deepEqual(JSON.parse(JSON.stringify(calls.slice(2))), [
      ["open", { path: "D:\\a.png", action: "reveal" }],
      ["open", { path: "D:\\a.png", application: "x.exe" }],
      ["open", { path: "D:\\a.png" }],
    ]);
  });
});
