// Account header actions of the shipped ModuleLoader client.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { clientHarness, nodes, content } from "../helpers/client-harness.mjs";

describe("account header", () => {
  const account = (status = {}) => ({
    id: "default",
    config: { baseURL: "http://127.0.0.1:8317", displayName: "BCPA", enabled: true },
    credential: { configured: true, ref: "CLI_PROXY_API_KEY" },
    status: { state: "ok", modelCount: 0, models: [], allModels: [], ...status },
  });

  // Hook slot 0 is the active tab, slot 1 the ⋯ menu state.
  const render = ({ busy = null, status, menuOpen = false } = {}, language = "zh") => {
    const h = clientHarness({ update: "connection", loading: menuOpen });
    const refreshed = [];
    const dictionary = h[language];
    const tree = h.rerender("AccountPanel", {
      t: (key) => dictionary[key] ?? key,
      account: account(status),
      global: {},
      rev: 0,
      busy,
      notice: null,
      actions: { refresh: async (id) => void refreshed.push(id), patch: async () => {}, remove() {}, save: async () => {}, test: async () => {}, adopt() {} },
      onDirtyChange() {},
    });
    return { h, tree, refreshed, dictionary };
  };
  const byText = (tree, text) => nodes(tree, (n) => n.type === "button" && content(n).includes(text));

  it("shows Probe & Refresh directly in the header, outside the ⋯ menu, in both languages", () => {
    for (const language of ["zh", "en"]) {
      const { tree, refreshed, dictionary } = render({}, language);
      const [refresh] = byText(tree, dictionary.refreshBtn);
      assert.ok(refresh, "the refresh button is visible without opening a menu");
      assert.equal(nodes(tree, (n) => n.props.role === "menu").length, 0, "the menu is closed");
      refresh.props.onClick();
      assert.deepEqual(refreshed, ["default"], "it refreshes this account");
    }
  });

  it("keeps only Delete Account in the ⋯ menu", () => {
    const { tree, dictionary } = render({ menuOpen: true });
    const [menu] = nodes(tree, (n) => n.props.role === "menu");
    assert.ok(menu, "the menu opens");
    assert.deepEqual(nodes(menu, (n) => n.props.role === "menuitem").map(content), [dictionary.removeAccountBtn]);
  });

  it("offers Probe again beside an account error and labels the running probe", () => {
    const { tree, refreshed, dictionary } = render({ status: { state: "error", error: "connection refused" } });
    assert.ok(content(tree).includes("connection refused"));
    const [retry] = byText(tree, dictionary.retryProbeBtn);
    assert.ok(retry, "the error offers a retry");
    retry.props.onClick();
    assert.deepEqual(refreshed, ["default"]);

    const busy = render({ busy: "refresh", status: { state: "error", error: "connection refused" } });
    const probing = byText(busy.tree, busy.dictionary.refreshingBtn);
    assert.equal(probing.length, 2, "both buttons show the probing label");
    assert.ok(probing.every((b) => b.props.disabled === true), "and are disabled while probing");
  });
});
