// quota behavior of the shipped ModuleLoader client.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { clientHarness, nodes, content, flushClient, html } from "../helpers/client-harness.mjs";
import { update, reply, button, SCHEMA, capabilities, operation, json, runTimers, quotaData } from "../helpers/client-fixtures.mjs";

// SidebarQuota's first two hooks are plain state; neutral harness seeds.
const sideHarness = () => clientHarness({ loading: false });

describe("quota client", () => {
  it("maps a selection to its own account and channel only", () => {
    const h = clientHarness();
    const claude = h.summarizeModelQuota(quotaData, "cli-proxy-messages", "claude-opus-5-5");
    assert.equal(claude.account.accountId, "default");
    assert.deepEqual(claude.entries.map((e) => e.cred.id), ["claude-b.json", "claude-a.json"], "best headroom first");
    assert.equal(claude.best, 90);
    const devin = h.summarizeModelQuota(quotaData, "cli-proxy-messages", "devin/claude-opus-5-5");
    assert.deepEqual(devin.entries.map((e) => e.cred.id), ["devin.json"], "a prefixed channel never borrows claude quota");
    assert.equal(devin.best, null);
    const codex = h.summarizeModelQuota(quotaData, "cli-proxy-responses", "gpt-6.1-sol");
    assert.equal(codex.usableCount, 0, "disabled credentials do not count as usable");
    assert.equal(codex.best, null);
    const other = h.summarizeModelQuota(quotaData, "cli-proxy-2-messages", "claude-opus-5-5");
    assert.equal(other.account.accountId, "account-2");
    assert.equal(other.entries.length, 0, "same model id on another account maps to nothing from the first");
    assert.equal(h.summarizeModelQuota(quotaData, "deepseek", "deepseek-chat"), null, "non-CPA routes show no badge");
  });

  it("filters tagged windows by model family", () => {
    const h = clientHarness();
    const ag = quotaData.accounts[0].credentials.find((c) => c.id === "ag.json");
    assert.equal(h.credentialHeadroom(ag, "claude-opus-5-5"), 55);
    assert.equal(h.credentialHeadroom(ag, "gemini-4-argon"), 50);
    assert.equal(h.credentialHeadroom(ag, "gemini-3-flash"), 10);
    assert.equal(h.credentialHeadroom(ag), 10);
    const agSplit = {
      id: "ag-split.json", provider: "antigravity", status: "active", quotaState: "ok",
      windows: [
        { id: "g1", kind: "5h", group: "Gemini Models", remainingPercent: 5, resetAt: null, modelPrefixes: ["gemini", "gemma"] },
        { id: "a1", kind: "7d", group: "Gemini Models", label: "Gemini 4 Argon Weekly Limit", remainingPercent: 80, resetAt: null, modelPrefixes: ["argon", "gemini-4-argon"] },
        { id: "c1", kind: "5h", group: "Claude and GPT models", remainingPercent: 60, resetAt: null, modelPrefixes: ["claude", "gpt"] },
      ],
    };
    assert.equal(h.credentialHeadroom(agSplit, "gemini-4-argon-high"), 80, "an Argon pool of its own replaces the Gemini pool");
    assert.equal(h.credentialHeadroom(agSplit, "gemini-3-flash"), 5, "Argon limits never cap other Gemini models");
    const agShared = { ...agSplit, windows: agSplit.windows.filter((w) => w.id !== "a1") };
    assert.equal(h.credentialHeadroom(agShared, "gemini-4-argon-high"), 5, "without an Argon pool, Argon shares the Gemini pool");
    const zh = (key) => h.zh[key] ?? key;
    assert.deepEqual(agSplit.windows.map((w) => h.windowLabel(zh, w)), [
      `Gemini · ${h.zh.qWin5h}`, `Argon · ${h.zh.qWin7d}`, `Claude/GPT · ${h.zh.qWin5h}`,
    ]);
    assert.equal(h.windowLabel(zh, { kind: "7d", group: "opus" }), `opus · ${h.zh.qWin7d}`, "other groups keep their names");
    assert.equal(h.quotaLevel(0), "empty");
    assert.equal(h.quotaLevel(12), "low");
    assert.equal(h.quotaLevel(null), "unknown");
    const stats = h.quotaStats(quotaData.accounts[0].credentials);
    assert.deepEqual({ ...stats }, { total: 5, healthy: 2, low: 1, empty: 0, issue: 1, unknown: 1 });
  });

  it("registers the composer badge beside the model selector and the quota tab", () => {
    const h = clientHarness();
    const registrations = [], disposers = [];
    const directories = new Map([["s1", { subscribe: () => () => {}, getSnapshot: () => ({ current: { provider: "cli-proxy-messages", model: "claude-opus-5-5" }, pending: null }) }]]);
    const ctx = {
      effect(fn) { const off = fn(); if (typeof off === "function") disposers.push(off); },
      locale: { register: () => () => {}, bind: () => (key) => h.zh[key] ?? key },
      slots: { inject(_n, fn) { fn(); }, register(meta, render) { registrations.push({ meta, render }); return () => {}; } },
      inject(names, fn) {
        if (names.length === 1 && names[0] === "uiConversation") return;
        assert.deepEqual([...names], ["slots", "modelDirectories"]);
        fn({ slots: ctx.slots, modelDirectories: { directoryFor: (id) => { const store = directories.get(id); if (!store) throw new Error("no scope"); return { store }; } } });
      },
    };
    h.apply(ctx);
    const badge = registrations.find((r) => r.meta.name === "conversation.input.right");
    assert.ok(badge, "badge registered in conversation.input.right");
    assert.ok(badge.meta.order >= 1000, "last entry, adjacent to the model selector");
    // DSH caches inject() per session binding: it must not resolve the
    // directory (an early miss would be cached); the component resolves lazily.
    assert.equal(badge.meta.inject("s1").directory, undefined, "inject never resolves eagerly");
    assert.equal(badge.meta.inject("s1").resolveDirectory(), directories.get("s1"));
    assert.throws(() => badge.meta.inject("missing").resolveDirectory(), /no scope/);
    assert.equal(badge.meta.inject("s1").sessionId, "s1");
    const resolver = () => directories.get("s1");
    assert.equal(badge.render({ resolveDirectory: resolver }).props.resolveDirectory, resolver);
    assert.equal(badge.render({ directory: null }).type, h.QuotaBadge);
    assert.equal(badge.render({ directory: null }).props.placement, "composer");
    const hero = registrations.find((r) => r.meta.name === "conversation.hero.options");
    assert.ok(hero, "New Session hero gets its own badge entry (the composer list needs a bound session)");
    assert.notEqual(hero.meta.id, badge.meta.id);
    assert.equal(hero.meta.inject("s1").resolveDirectory(), directories.get("s1"));
    assert.equal(hero.render({ directory: null, sessionId: "s1" }).props.placement, "hero");
    assert.equal(hero.render({ directory: null, sessionId: "s1" }).props.sessionId, "s1");
    for (const off of disposers) off();
    assert.equal(h.timers.size, 0);
  });

  it("renders the badge with the best remaining percentage and hides it for other providers", () => {
    const h = clientHarness();
    const store = { getSnapshot: () => ({ data: quotaData, loading: false, error: null, busy: null }), subscribe: () => () => {}, refresh: async () => ({ ok: true }) };
    const dir = (provider, model) => ({ subscribe: () => () => {}, getSnapshot: () => ({ current: { provider, model }, pending: null }) });
    const t = (key) => h.zh[key] ?? key;
    const tree = h.QuotaBadge({ t, directory: dir("cli-proxy-messages", "claude-opus-5-5"), store });
    assert.ok(content(tree).includes("90%"));
    assert.equal(nodes(tree, (n) => n.type === "button")[0].props["aria-expanded"], false);
    assert.equal(h.QuotaBadge({ t, directory: dir("deepseek", "deepseek-chat"), store }), null);
    assert.equal(
      h.QuotaBadge({ t, directory: dir("cli-proxy-2-messages", "claude-opus-5-5"), store }),
      null,
      "an account without a management key shows no badge"
    );
  });

  it("places the composer peek inside a transformed containing block, not on document.body", () => {
    const h = clientHarness();
    const viewport = { left: 0, top: 0, right: 1280, bottom: 800 };
    const anchor = { left: 900, top: 700, right: 960, bottom: 728, width: 60, height: 28 };
    // Containing block = viewport: hidden at 0/0 the peek's box sits at the viewport edges.
    const plain = h.placePeek({ anchor, box: { left: 0, bottom: 800 }, applied: { left: 0, bottom: 0 }, bounds: viewport });
    assert.deepEqual({ ...plain }, { left: 900, bottom: 106, width: 340, maxHeight: 440 }, "same as plain viewport placement");
    // DSH's sticky composer seat (will-change: transform) at x 200, bottom edge 780.
    const seat = h.placePeek({ anchor, box: { left: 200, bottom: 780 }, applied: { left: 0, bottom: 0 }, bounds: viewport });
    assert.deepEqual({ ...seat }, { left: 700, bottom: 86, width: 340, maxHeight: 440 }, "offsets counted from the seat");
    // A later measurement with those offsets applied is stable.
    const again = h.placePeek({ anchor, box: { left: 900, bottom: 694 }, applied: { left: 700, bottom: 86 }, bounds: viewport });
    assert.deepEqual({ ...again }, { ...seat });
    // The chat scroller clips the seat's fixed descendants: stay inside it and below its top.
    const clipped = h.placePeek({ anchor: { ...anchor, left: 1000, top: 300 }, box: { left: 200, bottom: 780 }, applied: { left: 0, bottom: 0 }, bounds: { left: 240, top: 60, right: 1100, bottom: 800 } });
    assert.equal(clipped.left + 200 + clipped.width, 1100 - 16, "right edge kept inside the scroller");
    assert.equal(clipped.maxHeight, 300 - 6 - 60 - 16, "height limited to the room above the anchor");
    // Rendering never portals: the peek stays in the badge's own tree, hidden until measured.
    const store = { getSnapshot: () => ({ data: quotaData, loading: false, error: null, busy: null }), subscribe: () => () => {}, refresh: async () => ({ ok: true }) };
    const directory = { subscribe: () => () => {}, getSnapshot: () => ({ current: { provider: "cli-proxy-messages", model: "claude-opus-5-5" }, pending: null }) };
    const t = (key) => h.zh[key] ?? key;
    nodes(h.rerender("QuotaBadge", { t, directory, store }), (n) => n.type === "button")[0].props.onClick();
    const tree = h.rerender("QuotaBadge", { t, directory, store });
    const pop = nodes(tree, (n) => n.props?.className === "dcpa-q-pop")[0];
    assert.ok(pop, "peek rendered inside the badge wrapper");
    assert.deepEqual({ ...pop.props.style }, { ...h.PEEK_HIDDEN });
    const source = readFileSync(new URL("../../lib/client.js", import.meta.url), "utf8");
    assert.ok(!/createPortal|react-dom|document\.body\.append/.test(source), "no portal, nothing appended to document.body");
  });

  it("summarizes every keyed account in the sidebar footer and opens a per-account peek", () => {
    const h = sideHarness();
    const t = (key) => h.zh[key] ?? key;
    const refreshed = [];
    const storeOf = (data) => ({ getSnapshot: () => ({ data, loading: false, error: null, busy: null }), subscribe: () => () => {}, refresh: async (id) => { refreshed.push(id); return { ok: true }; } });
    const store = storeOf(quotaData);
    const summary = h.sidebarQuotaSummary([quotaData.accounts[0]]);
    assert.deepEqual({ healthy: summary.stats.healthy, usable: summary.usable, level: summary.level, loading: summary.loading }, { healthy: 2, usable: 4, level: "ok", loading: false });

    const wide = h.rerender("SidebarQuota", { t, wide: true, store });
    assert.equal(wide.props["data-wide"], "true");
    assert.ok(content(wide).includes("CPA 额度") && content(wide).includes("2/4 充足"), "label and healthy count while wide");
    const button = nodes(wide, (n) => n.type === "button")[0];
    assert.equal(button.props["aria-label"], "CPA 额度：4 个可用凭证中 2 个充足");
    assert.equal(button.props["aria-expanded"], false);

    button.props.onClick();
    const opened = h.rerender("SidebarQuota", { t, wide: true, store });
    const pop = nodes(opened, (n) => n.props?.role === "dialog")[0];
    assert.ok(pop, "peek renders inside the footer entry");
    // Account sections are hook-free components: render them in place.
    const sections = nodes(pop, (n) => typeof n.type === "function" && n.props?.account).map((n) => n.type(n.props));
    assert.deepEqual(sections.map((s) => s.props["aria-label"]), ["BCPA"], "accounts without a management key stay out");
    assert.equal(nodes(sections[0], (n) => n.props?.className === "dcpa-q-pop-cred").length, 5);
    nodes(sections[0], (n) => n.type === "button" && n.props.className === "dcpa-q-btn")[0].props.onClick();
    assert.deepEqual(refreshed, ["default"], "refresh targets that account only");

    const rail = sideHarness().rerender("SidebarQuota", { t, wide: false, store });
    assert.equal(rail.props["data-wide"], "false");
    assert.ok(!content(rail).includes("CPA 额度"), "collapsed sidebar: bars only, name in aria-label / title");

    const noKey = structuredClone(quotaData);
    noKey.accounts[0].keyConfigured = false;
    assert.equal(sideHarness().rerender("SidebarQuota", { t, store: storeOf(noKey) }), null, "nothing without a keyed account");
    const disabled = structuredClone(quotaData);
    disabled.accounts[0].enabled = false;
    assert.equal(sideHarness().rerender("SidebarQuota", { t, store: storeOf(disabled) }), null, "disabled accounts are skipped");
    assert.equal(sideHarness().rerender("SidebarQuota", { t, store: storeOf(null) }), null, "nothing before the first snapshot");
  });

  it("re-renders a quota subscriber whose data landed between its render and its subscription", () => {
    const t = (key) => key;
    // The sidebar and the composer badge mount together: the first one's load
    // can finish before the second one subscribes, without notifying it.
    const run = (landsEarly) => {
      const h = sideHarness();
      let snap = { data: null, loading: true, error: null, busy: null };
      const store = { getSnapshot: () => snap, subscribe: () => () => {}, refresh: async () => ({ ok: true }) };
      assert.equal(h.rerender("SidebarQuota", { t, store }), null);
      if (landsEarly) snap = { data: quotaData, loading: false, error: null, busy: null };
      const before = h.writes;
      h.flushEffects();
      return { writes: h.writes - before, after: h.rerender("SidebarQuota", { t, store }) };
    };
    const early = run(true), plain = run(false);
    assert.equal(early.writes, plain.writes + 1, "exactly one extra re-render when the snapshot moved");
    assert.notEqual(early.after, null);
  });

  it("follows the global sidebar switch and stops reading quota status while it is off", () => {
    const h = sideHarness();
    const t = (key) => h.zh[key] ?? key;
    let snap = { data: { ...quotaData, sidebar: false }, loading: false, error: null, busy: null };
    const log = [];
    const store = {
      getSnapshot: () => snap,
      subscribe: () => (log.push("sub"), () => log.push("unsub")),
      load: async () => log.push("load"),
      refresh: async () => ({ ok: true }),
    };
    assert.equal(h.rerender("SidebarQuota", { t, store }), null, "switched off in the snapshot: hidden");
    h.flushEffects();
    assert.deepEqual(log, ["sub"]);
    assert.equal(h.rerender("SidebarQuota", { t, store }), null);
    h.flushEffects();
    assert.deepEqual(log, ["sub", "unsub"], "off: no subscription, so no status polling for the sidebar");
    assert.equal(h.rerender("SidebarQuota", { t, store }), null);

    // Switched on in the Quota tab of this page: shown at once, status read again.
    h.announceSidebarQuota(true);
    assert.deepEqual(log.slice(2), ["load"]);
    const shown = h.rerender("SidebarQuota", { t, store });
    assert.ok(content(shown).includes("CPA 额度"), "an in-page switch wins over the stale snapshot");
    h.flushEffects();
    assert.deepEqual(log.slice(3), ["sub"]);

    // And off again.
    h.announceSidebarQuota(false);
    assert.equal(h.rerender("SidebarQuota", { t, store }), null);
    h.flushEffects();
    assert.deepEqual(log.slice(4), ["unsub"]);
  });

  it("puts the all-account sidebar switch at the top of the CLIProxyAPI settings section", async () => {
    const posted = [];
    const status = (on) => ({ ok: true, global: { sidebarQuota: on }, accounts: [{ id: "default", config: { displayName: "BCPA" }, status: { state: "connected" } }] });
    const fetch = async (url, init) => {
      if (init?.method === "POST") {
        const body = JSON.parse(init.body);
        posted.push({ url: String(url), body });
        return { ok: true, status: 200, json: async () => status(body.sidebarQuota) };
      }
      return { ok: true, status: 200, json: async () => status(true) };
    };
    // CpaSettingsPanel hooks 0/1 are loading / busy.
    const h = clientHarness({ update: false, loading: null, fetch });
    const t = (key) => h.zh[key] ?? key;
    const heard = [];
    const listener = (on) => heard.push(on);
    h.sidebarQuotaListeners.add(listener);
    try {
      h.rerender("CpaSettingsPanel", { t });
      h.flushEffects();
      await flushClient();
      const tree = h.rerender("CpaSettingsPanel", { t });
      assert.equal(tree.children[0].type, h.SidebarQuotaSwitch, "first row of the section, above the account bar");
      assert.equal(tree.children[1].type, h.QuotaIntervalRow, "the timed quota refresh interval follows it");
      assert.equal(tree.children[2].props.className, "dcpa-acct-bar");
      const sw = nodes(tree.children[0].type(tree.children[0].props), (n) => n.props?.role === "switch")[0];
      assert.equal(sw.props["aria-label"], "在侧边栏显示额度");
      assert.equal(sw.props["aria-checked"], true);
      sw.props.onClick();
      for (let i = 0; i < 4; i++) await flushClient();
      assert.deepEqual(posted.map((p) => p.body), [{ sidebarQuota: false }], "a globals-only save: no account id, no account fields");
      assert.deepEqual(heard, [false], "the sidebar entry on this page is told at once");
      const after = h.rerender("CpaSettingsPanel", { t });
      assert.equal(after.children[0].props.on, false);
      // The peek's hide button announces too; the section follows without a reload.
      h.announceSidebarQuota(true);
      assert.equal(h.rerender("CpaSettingsPanel", { t }).children[0].props.on, true);
    } finally {
      h.sidebarQuotaListeners.delete(listener);
    }
  });

  it("hides itself from the sidebar peek through the same global switch", async () => {
    const posted = [];
    const fetch = async (_url, init) => {
      posted.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ ok: true, global: { sidebarQuota: false }, accounts: [] }) };
    };
    const h = clientHarness({ loading: false, fetch });
    const t = (key) => h.zh[key] ?? key;
    const store = { getSnapshot: () => ({ data: quotaData, loading: false, error: null, busy: null }), subscribe: () => () => {}, load: async () => {}, refresh: async () => ({ ok: true }) };
    h.flushEffects();
    nodes(h.rerender("SidebarQuota", { t, store }), (n) => n.type === "button")[0].props.onClick();
    h.flushEffects();
    const opened = h.rerender("SidebarQuota", { t, store });
    const hide = nodes(opened, (n) => n.type === "button" && n.children.includes("从侧边栏隐藏"))[0];
    assert.ok(hide, "the peek footer has a hide button");
    hide.props.onClick();
    for (let i = 0; i < 4; i++) await flushClient();
    assert.deepEqual(posted, [{ sidebarQuota: false }]);
    assert.equal(h.rerender("SidebarQuota", { t, store }), null, "hidden at once, before any new snapshot");
  });
  it("registers the sidebar footer entry", () => {
    const h = clientHarness();
    const registrations = [];
    const ctx = {
      effect(fn) { fn(); },
      locale: { register: () => () => {}, bind: () => (key) => h.zh[key] ?? key },
      slots: { inject(_n, fn) { fn(); }, register(meta, render) { registrations.push({ meta, render }); return () => {}; } },
    };
    h.apply(ctx);
    const entry = registrations.find((r) => r.meta.name === "sidebar.footer.action");
    assert.ok(entry, "sidebar.footer.action entry registered");
    assert.equal(entry.meta.id, "dsh-cliproxyapi-pro:quota-sidebar");
    assert.equal(entry.render({ wide: false }).props.wide, false);
    assert.equal(entry.render({ wide: true }).props.wide, true);
    assert.equal(entry.render().props.wide, true);
  });

  it("recovers when the session's model directory appears after the first render", () => {
    const h = clientHarness();
    const store = { getSnapshot: () => ({ data: quotaData, loading: false, error: null, busy: null }), subscribe: () => () => {}, refresh: async () => ({ ok: true }) };
    const directory = { subscribe: () => () => {}, getSnapshot: () => ({ current: { provider: "cli-proxy-messages", model: "claude-opus-5-5" }, pending: null }) };
    const t = (key) => h.zh[key] ?? key;
    let ready = false;
    const resolveDirectory = () => { if (!ready) throw new Error("ui-model-selection: session resolved no binding"); return directory; };
    assert.equal(h.QuotaBadge({ t, resolveDirectory, store, sessionId: "s1" }), null, "binding not ready: nothing rendered, nothing thrown");
    ready = true;
    assert.ok(content(h.QuotaBadge({ t, resolveDirectory, store, sessionId: "s1" })).includes("90%"), "a later render resolves the directory");
  });

  it("shows the hero badge only while no composer badge covers the same session", () => {
    const h = clientHarness();
    const store = { getSnapshot: () => ({ data: quotaData, loading: false, error: null, busy: null }), subscribe: () => () => {}, refresh: async () => ({ ok: true }) };
    const directory = { subscribe: () => () => {}, getSnapshot: () => ({ current: { provider: "cli-proxy-messages", model: "claude-opus-5-5" }, pending: null }) };
    const t = (key) => h.zh[key] ?? key;
    const presence = { ids: new Map(), add(id) { this.ids.set(id, (this.ids.get(id) ?? 0) + 1); return () => this.ids.set(id, this.ids.get(id) - 1); }, has(id) { return (this.ids.get(id) ?? 0) > 0; }, subscribe: () => () => {} };
    const hero = h.QuotaBadge({ t, directory, store, sessionId: "s1", placement: "hero", presence });
    assert.ok(content(hero).includes("90%"), "New Session hero shows the badge");
    assert.equal(hero.props["data-placement"], "hero");
    presence.add("s1");
    assert.equal(h.QuotaBadge({ t, directory, store, sessionId: "s1", placement: "hero", presence }), null, "composer badge present: hero steps aside");
    assert.ok(content(h.QuotaBadge({ t, directory, store, sessionId: "s2", placement: "hero", presence })).includes("90%"), "other sessions unaffected");
  });

  it("explains the refresh policy and account/credential pauses in both languages", () => {
    for (const language of ["zh", "en"]) {
      const h = clientHarness();
      const t = (key) => h[language][key] ?? key;
      const data = structuredClone(quotaData);
      const account = data.accounts[0];
      account.state = "error";
      account.errorCode = "network";
      account.error = "PRIVATE UPSTREAM ERROR";
      account.autoRefreshPaused = true;
      const cred = account.credentials[0];
      cred.quotaState = "error";
      cred.autoRefreshPaused = true;
      cred.error = "PRIVATE CREDENTIAL ERROR";
      const store = { getSnapshot: () => ({ data, loading: false, error: null, busy: null }) };
      const tree = h.QuotaPanel({ t, store, accountId: "default" });
      const status = nodes(tree, (n) => n.props.className === "dcpa-q-sub");
      assert.ok(status.some((n) => content(n).includes(t("qAccountPaused"))));
      assert.ok(content(tree).includes(t("qErrNetwork")), "account error stays localized");
      assert.ok(!content(tree).includes(account.error));
      assert.equal(button(tree, t("qRefresh")).props.disabled, false, "manual retry remains available");
      assert.ok(nodes(tree, (n) => n.props.text === t("qRefreshPolicy")).length > 0);
      assert.match(t("qRefreshPolicy"), language === "zh" ? /任务结束后.*10 分钟.*3 小时.*2 分钟/ : /task.*10 minutes.*3 hours.*2 minutes/);
      assert.match(t("qRefreshPolicy"), language === "zh" ? /插件内存.*插件重启.*刷新页面不会清除/ : /plugin memory.*plugin restart.*reloading the page does not clear/);
      const row = nodes(tree, (n) => n.props.cred?.id === cred.id)[0];
      const renderedRow = row.type(row.props);
      const meters = nodes(renderedRow, (n) => n.props.cred?.id === cred.id)[0];
      for (const windows of [cred.windows, []]) {
        const rendered = meters.type({ ...meters.props, windows });
        assert.ok(content(rendered).includes(t("qQuotaError")));
        assert.ok(content(rendered).includes(t("qCredentialPaused")), "pause remains visible even with cached windows");
        assert.ok(!content(rendered).includes(cred.error));
      }
      const healthy = meters.type({ ...meters.props, cred: account.credentials[1], windows: account.credentials[1].windows });
      assert.ok(!content(healthy).includes(t("qCredentialPaused")), "healthy sibling is not labeled paused");
      account.autoRefreshPaused = false;
      assert.ok(!content(h.QuotaPanel({ t, store, accountId: "default" })).includes(t("qAccountPaused")), "credential failure does not label whole account paused");
    }
  });

  it("shows the negotiated CPA management API in both languages", () => {
    for (const [language, label] of [["zh", "管理接口 v8"], ["en", "Management API v8"]]) {
      const h = clientHarness();
      const t = (key) => h[language][key] ?? key;
      const data = structuredClone(quotaData);
      const store = { getSnapshot: () => ({ data, loading: false, error: null, busy: null }) };
      const sub = () => nodes(h.QuotaPanel({ t, store, accountId: "default" }), (n) => n.props.className === "dcpa-q-sub").map(content).join(" ");
      delete data.accounts[0].managementApi;
      assert.ok(!sub().includes(label.replace("v8", "")), "unknown contract: no label");
      data.accounts[0].managementApi = "v8";
      assert.ok(sub().includes(label));
      data.accounts[0].managementApi = "v0";
      assert.ok(sub().includes(label.replace("v8", "v0")));
      assert.match(t("qRefreshPolicy"), /v8.*v0/);
    }
  });

  function pollingStore(fetch) {
    const timers = new Map();
    let id = 0;
    const store = clientHarness().createQuotaStore({
      fetch,
      setTimeout: (fn, ms) => { timers.set(++id, { fn, ms }); return id; },
      clearTimeout: (key) => timers.delete(key),
    });
    return {
      store, timers,
      delay() { assert.equal(timers.size, 1); return [...timers.values()][0].ms; },
      async poll() {
        assert.equal(timers.size, 1);
        const [key, timer] = [...timers][0];
        timers.delete(key);
        timer.fn();
        await flushClient();
      },
    };
  }

  it("backs off repeated failed status reads despite stale refreshing and resets after recovery", async () => {
    let mode = "busy";
    const busyData = { ...quotaData, refreshing: true };
    const p = pollingStore(async () => {
      if (mode === "error") throw new Error("offline");
      return new Response(JSON.stringify({ ok: true, quota: mode === "busy" ? busyData : quotaData }));
    });
    const off = p.store.subscribe(() => {});
    await flushClient();
    assert.equal(p.delay(), 4000);
    mode = "error";
    for (const expected of [60000, 120000, 240000, 300000, 300000]) {
      await p.poll();
      assert.equal(p.delay(), expected);
      assert.equal(p.store.getSnapshot().data.refreshing, true, "cached busy data is retained");
      assert.equal(p.store.getSnapshot().loading, false);
      assert.match(p.store.getSnapshot().error, /offline/);
    }
    mode = "busy";
    await p.poll();
    assert.equal(p.delay(), 4000, "successful GET restores busy polling");
    assert.equal(p.store.getSnapshot().error, null);
    mode = "error";
    await p.poll();
    assert.equal(p.delay(), 60000, "new failure sequence starts at 60 seconds");
    mode = "idle";
    await p.poll();
    assert.equal(p.delay(), 60000, "successful idle snapshot restores normal polling");
    mode = "error";
    await p.poll();
    assert.equal(p.delay(), 60000);
    await p.poll();
    assert.equal(p.delay(), 120000);
    off();
    assert.equal(p.timers.size, 0, "unsubscribe clears backoff timer");
    p.store.dispose();
  });

  it("resets backoff on successful quota mutations but not failed mutations", async () => {
    for (const action of ["refresh", "saveKey", "clearKey"]) {
      let failMutation = true;
      const p = pollingStore(async (_url, init) => {
        if (init.method !== "POST" || failMutation) throw new Error("offline");
        return new Response(JSON.stringify({ ok: true, quota: { ...quotaData, refreshing: true } }));
      });
      p.store.subscribe(() => {});
      await flushClient();
      assert.equal(p.delay(), 60000, "initial GET failure starts backoff without cached data");
      await p.poll();
      assert.equal(p.delay(), 120000);
      assert.equal((await p.store[action]("default", "test-key")).ok, false);
      assert.equal(p.delay(), 120000, "failed mutation does not reset status retry delay");
      await p.poll();
      assert.equal(p.delay(), 240000);
      failMutation = false;
      assert.equal((await p.store[action]("default", "test-key")).ok, true);
      assert.equal(p.delay(), 4000, `${action} success restores busy polling`);
      assert.equal(p.store.getSnapshot().error, null);
      await p.poll();
      assert.equal(p.delay(), 60000, "first GET failure after mutation restarts backoff");
      p.store.dispose();
      assert.equal(p.timers.size, 0);
    }
  });

  it("ignores an older failed GET after a successful mutation", async () => {
    let rejectGet;
    const p = pollingStore(async (_url, init) => {
      if (init.method !== "POST") return new Promise((_resolve, reject) => { rejectGet = reject; });
      return new Response(JSON.stringify({ ok: true, quota: { ...quotaData, refreshing: true } }));
    });
    p.store.subscribe(() => {});
    await p.store.refresh("default");
    assert.equal(p.delay(), 4000);
    rejectGet(new Error("outdated failure"));
    await flushClient();
    assert.equal(p.delay(), 4000);
    assert.equal(p.store.getSnapshot().error, null);
    assert.equal(p.store.getSnapshot().loading, false);
    p.store.dispose();
  });

  it("aborts an in-flight retry on disposal without rearming timers or notifying subscribers", async () => {
    let pending = false, finish, signal, requests = 0, notifications = 0;
    const p = pollingStore(async (_url, init) => {
      requests++;
      if (!pending) throw new Error("offline");
      signal = init.signal;
      return new Promise((resolve) => { finish = resolve; });
    });
    p.store.subscribe(() => { notifications++; });
    await flushClient();
    await p.poll();
    assert.equal(p.delay(), 120000);
    pending = true;
    await p.poll();
    assert.equal(p.timers.size, 0, "request is pending");
    const snapshot = p.store.getSnapshot(), before = notifications;
    p.store.dispose();
    assert.equal(signal.aborted, true);
    finish(new Response(JSON.stringify({ ok: true, quota: { ...quotaData, refreshing: true } })));
    await flushClient();
    assert.equal(notifications, before);
    assert.equal(p.store.getSnapshot(), snapshot, "late response does not publish after disposal");
    assert.equal(p.timers.size, 0);
    p.store.subscribe(() => { notifications++; });
    await p.store.load();
    await p.store.refresh("default");
    assert.equal(requests, 3, "disposed store cannot start new requests");
    assert.equal(notifications, before);
  });

  it("explains rejected management keys with the count and when checks stopped", () => {
    const h = clientHarness();
    for (const language of ["zh", "en"]) {
      const t = (key) => h[language][key] ?? key;
      const plain = h.quotaErrorText(t, { errorCode: "unauthorized", errorStatus: 401 });
      assert.equal(plain, h[language].qErrUnauthorized);
      const retrying = h.quotaErrorText(t, { errorCode: "unauthorized", errorStatus: 401, authFailures: 2, authFailureLimit: 3, authPaused: false });
      assert.ok(retrying.includes(h[language].qAuthRetrying.replaceAll("{n}", "2").replaceAll("{max}", "3")));
      const paused = h.quotaErrorText(t, { errorCode: "forbidden", errorStatus: 403, authFailures: 3, authFailureLimit: 3, authPaused: true });
      assert.ok(paused.startsWith(h[language].qErrForbidden));
      assert.ok(paused.includes(h[language].qAuthPaused.replaceAll("{n}", "3")));
      assert.equal(h.quotaErrorText(t, { errorCode: "network", authFailures: 2 }), h[language].qErrNetwork, "only key rejections carry the count");
    }
  });

  it("polls only while subscribed and disposes cleanly", async () => {
    const timers = new Map(); let id = 0; const calls = [];
    const h = clientHarness();
    const store = h.createQuotaStore({
      fetch: async (url, init) => { calls.push([url, init?.method ?? "GET", init?.body]); return new Response(JSON.stringify({ ok: true, quota: quotaData })); },
      setTimeout: (fn, ms) => { timers.set(++id, { fn, ms }); return id; },
      clearTimeout: (k) => timers.delete(k),
    });
    const off = store.subscribe(() => {});
    await flushClient(); await flushClient();
    assert.equal(calls[0][0], "api/dsh-cliproxyapi/quota/status");
    assert.equal(store.getSnapshot().data.accounts.length, 2);
    assert.equal(timers.size, 1, "next poll scheduled");
    const saved = await store.saveKey("default", "mgmt-secret");
    assert.equal(saved.ok, true);
    assert.equal(calls.at(-1)[0], "api/dsh-cliproxyapi/quota/save");
    assert.deepEqual(JSON.parse(calls.at(-1)[2]), { accountId: "default", managementKey: "mgmt-secret" });
    off();
    assert.equal(timers.size, 0, "no polling without subscribers");
    store.dispose();
  });

  it("offers the timed refresh interval as an all-account choice", () => {
    for (const language of ["zh", "en"]) {
      const h = clientHarness();
      const t = (key) => h[language][key] ?? key;
      const chosen = [];
      const row = h.QuotaIntervalRow({ t, value: 180, busy: false, onChange: (n) => chosen.push(n) });
      const select = nodes(row, (n) => n.type === "select")[0];
      assert.equal(select.props.value, "180");
      const labels = nodes(select, (n) => n.type === "option").map((o) => [o.props.value, content(o)]);
      assert.deepEqual(labels.map(([v]) => v), ["60", "180", "360", "720", "1440", "0"]);
      assert.equal(labels[1][1], h[language].qIntervalHours.replace("{n}", "3"));
      assert.equal(labels[5][1], h[language].qIntervalOff);
      select.props.onChange({ target: { value: "0" } });
      assert.deepEqual(chosen, [0]);
      const custom = nodes(h.QuotaIntervalRow({ t, value: 45, busy: true, onChange() {} }), (n) => n.type === "select")[0];
      assert.equal(custom.props.disabled, true);
      assert.equal(content(nodes(custom, (n) => n.type === "option")[0]), h[language].qIntervalMinutes.replace("{n}", "45"), "a hand-set value stays selectable");
      assert.equal(h.QuotaIntervalRow({ t, value: undefined, busy: false, onChange() {} }).children[1].children[0].props.value, "180");
    }
  });

  it("holds the refresh buttons back while the host's manual cooldown runs", async () => {
    const h = sideHarness();
    const t = (key) => h.zh[key] ?? key;
    assert.equal(h.quotaCooldownLeft({ cooldownUntil: new Date(Date.now() + 60_000).toISOString() }) > 0, true);
    assert.equal(h.quotaCooldownLeft({ cooldownUntil: new Date(Date.now() - 1).toISOString() }), 0);
    assert.equal(h.quotaCooldownLeft({}), 0);
    const data = structuredClone(quotaData);
    const store = { getSnapshot: () => ({ data, loading: false, error: null, busy: null }), subscribe: () => () => {}, load: async () => {}, refresh: async () => ({ ok: true }) };
    data.accounts[0].cooldownUntil = new Date(Date.now() + 60_000).toISOString();
    let refresh = button(h.QuotaPanel({ t, store, accountId: "default" }), t("qRefresh"));
    assert.equal(refresh.props.disabled, true);
    assert.equal(refresh.props.title, h.zh.qCooldownHint);
    h.flushEffects();
    nodes(h.rerender("SidebarQuota", { t, store }), (n) => n.type === "button")[0].props.onClick();
    h.flushEffects();
    const peek = h.rerender("SidebarQuota", { t, store });
    const entry = nodes(peek, (n) => typeof n.type === "function" && n.props?.account?.accountId === "default")[0];
    const sideButtons = nodes(entry.type(entry.props), (n) => n.type === "button" && n.children.includes(t("qRefresh")));
    assert.equal(sideButtons[0].props.disabled, true, "the sidebar peek follows the same cooldown");
    delete data.accounts[0].cooldownUntil;
    refresh = button(h.QuotaPanel({ t, store, accountId: "default" }), t("qRefresh"));
    assert.equal(refresh.props.disabled, false);
    assert.equal(refresh.props.title, undefined);

    // The store re-renders its subscribers when the cooldown ends.
    const timers = new Map(); let id = 0;
    const cooling = structuredClone(quotaData);
    cooling.accounts[0].cooldownUntil = new Date(Date.now() + 1000).toISOString();
    const live = h.createQuotaStore({
      fetch: async () => new Response(JSON.stringify({ ok: true, quota: cooling })),
      setTimeout: (fn, ms) => { timers.set(++id, { fn, ms }); return id; },
      clearTimeout: (k) => timers.delete(k),
    });
    let renders = 0;
    live.subscribe(() => renders++);
    await flushClient(); await flushClient();
    const delays = [...timers.values()].map((x) => x.ms).sort((a, b) => a - b);
    assert.equal(delays.length, 2, "the next poll and the cooldown wake");
    assert.ok(delays[0] > 0 && delays[0] <= 1050);
    const before = renders;
    const [wakeKey, wakeTimer] = [...timers].find(([, x]) => x.ms === delays[0]);
    timers.delete(wakeKey);
    wakeTimer.fn();
    assert.equal(renders, before + 1);
    live.dispose();
    assert.equal(timers.size, 0);
  });
});
