// Turn tracker: one quota refresh per finished task, merged within the minimum interval.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTurnTracker, QUOTA_TURN_MIN_INTERVAL_MS } from "../../lib/quota/index.js";

function tracker(options = {}) {
  const clock = { now: 1_000_000_000 };
  const refreshes = [];
  const timers = new Map();
  let nextTimer = 1;
  const last = new Map(Object.entries(options.last ?? {}));
  const t = createTurnTracker({
    routeOwners: () => new Map([["cli-proxy", "a"], ["cli-proxy-messages", "a"], ["cli-proxy-2", "b"]]),
    refresh: options.refresh ?? (async (id, models) => {
      refreshes.push([id, [...models].sort()]);
      last.set(id, clock.now);
    }),
    lastAttemptAt: (id) => last.get(id),
    now: () => clock.now,
    setTimeout: (fn, ms) => (timers.set(nextTimer, { fn, at: clock.now + ms }), nextTimer++),
    clearTimeout: (id) => timers.delete(id),
  });
  const advance = (ms) => {
    clock.now += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.at <= clock.now) {
        timers.delete(id);
        timer.fn();
      }
    }
  };
  const call = (sessionId, provider, model) => t.request(Object.freeze({ sessionId, provider, model, messages: [] }));
  return { t, clock, refreshes, timers, last, advance, call };
}

describe("quota turn tracker", () => {
  it("refreshes once when a task ends, not per model call", () => {
    const k = tracker();
    for (let i = 0; i < 20; i++) k.call("s1", "cli-proxy-messages", "claude-opus-5-5");
    k.call("s1", "cli-proxy", "gpt-6.1-sol");
    k.t.status("s1", true);
    assert.equal(k.refreshes.length, 0, "nothing while the task runs");
    k.t.status("s1", false);
    assert.deepEqual(k.refreshes, [["a", ["claude-opus-5-5", "gpt-6.1-sol"]]]);
    k.t.status("s1", false);
    assert.equal(k.refreshes.length, 1, "an idle session without new calls refreshes nothing");
  });

  it("ignores routes no account owns, calls without a session and unknown sessions", () => {
    const k = tracker();
    k.call("s1", "deepseek-account", "deepseek-v4");
    k.call(undefined, "cli-proxy", "gpt-6.1-sol");
    k.t.request(null);
    k.t.status("s1", false);
    k.t.status("nobody", false);
    assert.deepEqual(k.refreshes, []);
  });

  it("waits for every running session that used the account (subagents, parallel sessions)", () => {
    const k = tracker();
    k.call("parent", "cli-proxy", "gpt-6.1-sol");
    k.call("child", "cli-proxy-messages", "claude-opus-5-5");
    k.call("other", "cli-proxy-2", "kimi-k3");
    k.t.status("child", false);
    k.t.status("other", false);
    assert.deepEqual(k.refreshes, [["b", ["kimi-k3"]]], "account a is still in use by the parent");
    k.t.status("parent", false);
    assert.deepEqual(k.refreshes[1], ["a", ["claude-opus-5-5", "gpt-6.1-sol"]]);
    assert.equal(k.refreshes.length, 2);
  });

  it("merges tasks ending within the minimum interval into one later refresh", () => {
    const k = tracker();
    k.call("s1", "cli-proxy", "gpt-6.1-sol");
    k.t.status("s1", false);
    assert.equal(k.refreshes.length, 1);
    // Quick questions and goal rounds finish one after another.
    for (const [i, model] of ["gpt-6.1-sol", "claude-opus-5-5", "gpt-6.1-sol"].entries()) {
      k.advance(60 * 1000);
      k.call(`q${i}`, "cli-proxy", model);
      k.t.status(`q${i}`, false);
    }
    assert.equal(k.refreshes.length, 1, "held back by the minimum interval");
    assert.equal(k.timers.size, 1, "one timer per account");
    k.advance(QUOTA_TURN_MIN_INTERVAL_MS - 3 * 60 * 1000 - 1);
    assert.equal(k.refreshes.length, 1);
    k.advance(1);
    assert.deepEqual(k.refreshes[1], ["a", ["claude-opus-5-5", "gpt-6.1-sol"]]);
  });

  it("counts the interval from any earlier refresh and re-checks running sessions when the timer fires", () => {
    const k = tracker({ last: { a: 1_000_000_000 - 60 * 1000 } });
    k.call("s1", "cli-proxy", "gpt-6.1-sol");
    k.t.status("s1", false);
    assert.equal(k.refreshes.length, 0, "a manual or timed refresh a minute ago also counts");
    k.call("s2", "cli-proxy", "gpt-6.1-sol");
    k.advance(QUOTA_TURN_MIN_INTERVAL_MS);
    assert.equal(k.refreshes.length, 0, "s2 still runs on the account");
    k.t.status("s2", false);
    assert.deepEqual(k.refreshes, [["a", ["gpt-6.1-sol"]]]);
  });

  it("never throws into the model call or the status event, and stops on dispose", () => {
    const k = tracker({ refresh: () => { throw new Error("boom"); } });
    k.call("s1", "cli-proxy", "gpt-6.1-sol");
    assert.doesNotThrow(() => k.t.status("s1", false));
    const later = tracker({ last: { a: 1_000_000_000 } });
    later.call("s1", "cli-proxy", "gpt-6.1-sol");
    later.t.status("s1", false);
    assert.equal(later.timers.size, 1);
    later.t.dispose();
    assert.equal(later.timers.size, 0);
    later.call("s2", "cli-proxy", "gpt-6.1-sol");
    later.t.status("s2", false);
    later.advance(QUOTA_TURN_MIN_INTERVAL_MS * 2);
    assert.deepEqual(later.refreshes, []);
  });
});
