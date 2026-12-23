[Back to AGENTS.md](../../AGENTS.md)

# Quota engine

- `lib/quota/`: `createQuotaController()` (fed by `controller.quotaAccounts()`: id, endpoint, owned `routes`, `pickerModels`) returns cached snapshots, refreshes stale accounts in the background, and never touches the management API without a key. Each snapshot also carries `sidebar` from the optional `deps.sidebar()` (the global `sidebarQuota` switch, read from account state by `lib/host/apply/quota-service.js`), so the page's sidebar entry learns it from its quota read.
- Management 401/403 answers count per account (`authFailures`, persisted through `deps.authStore` in `<profileDir>/.dsh-cliproxyapi/quota-state.json` via `normalizeQuotaAuthState()` in `lib/quota/auth-state.js`, never a key); they do not lock the account out, and background / refresh-all attempts continue at the timed interval until `AUTH_FAILURE_LIMIT` (3; CPA bans an address for 30 minutes after 5 bad keys), then stop. Only a success, a new or cleared key (`saveKey`) or `keyChanged(ref)` (`lib/host/apply/lifecycle.js` forwards `credentials/reference-updated`) resets the count; a manual `refresh(id)` tries once without resetting it, so another rejection stops again. Network errors neither count nor reset. Snapshots report `authFailures` / `authFailureLimit` / `authPaused`.
- Every other cycle failure (network, timeout, HTTP, invalid response) locks the account out of background refresh and refresh-all (`lockedOut`, in memory) until `saveKey`, `keyChanged(ref)` or an account-specific manual refresh.
- Failed credential quota probes are independently quarantined (`pausedCredentials`, safe model/error metadata only); background cycles and refresh-all skip their model reads, token downloads and upstream probes while healthy credentials continue.
- Account-specific refresh and `saveKey` retry paused credentials; a failure pauses them again.
- Snapshots expose `autoRefreshPaused` on accounts (the `lockedOut` state) and credentials; the key-rejection pause is reported separately as `authPaused`.
- Pauses live in the Host controller (survive page reloads, reset on plugin reload/Host restart); cycle-local maps and generation fencing prevent cancelled work from changing quarantine state. `matchCredentials()` is the single source of model → credential mapping (`modelIndex`/`modelMatch` in each snapshot account): prefixed ids only to that prefix, bare ids prefer un-prefixed credentials, family heuristics only when model lists are missing.
- Snapshots never contain keys, tokens or raw upstream bodies.

- Quota probes (`PROBES`, keyed by normalized provider) mirror CLIProxyAPI's management center (`src/features/quota/providers/*` in router-for-me/Cli-Proxy-API-Management-Center): codex, claude, antigravity, gemini-cli, kimi (kimi.com / kimi.ai hosts, retry the other on 401/403), xai, devin (`GetUserStatus`, account-wide daily/weekly windows without a model filter), meta.
- Antigravity: every request (summary, per-model list, `loadCodeAssist`, `retrieveUserQuota`) sends the Antigravity Hub identity `AG_UA` (`antigravity/hub/2.23.0 darwin/arm64`, the one CPA and its management center send; Cloud Code omits groups and newer models for older clients). The `retrieveUserQuotaSummary` hosts are tried in the management center's fixed order (daily, daily sandbox, production — production's Gemini group can read 100% regardless of use), never reordered by an earlier answer; each pool family (`claude-gpt`, `gemini`, `argon`) is kept from the first host that reports it, until one supplies the Gemini pool. When none does, `fetchAvailableModels` (same order) supplies the missing families, with `retrieveUserQuota` only as a last resort.
- `antigravityModelWindows()` keys models by their public id (the `modelId` field is an internal placeholder), skips internal completion models (`isInternal`, `chat_*` / `tab_*`), and pools each family (Claude/GPT, Gemini Argon, other Gemini): one shared value becomes one prefix-matched family window (so Gemini ids the list omits still match); diverging values keep exact-id windows.
- Gemini Argon: some plans (e.g. Google AI Pro) give Argon a quota of its own. An Argon group or an Argon bucket inside the Gemini group gets prefixes `["argon", "gemini-<version>-argon"]` taken from its name (only the group *name* decides a group's family; its description may list Argon among the Gemini models). The client's `credentialWindows()` lets an Argon model's own windows replace the `gemini`-prefixed pool; without them it shares that pool. Peek rows shorten Antigravity pool names to Claude/GPT, Gemini and Argon.
- Matching a credential whose model list is unknown (CPA reports none while it is disabled): an Antigravity credential serves the union of its same-prefix Antigravity siblings' lists when any exists; otherwise the family heuristics apply, where a disabled Antigravity credential never claims Claude/GPT ids from its "Claude and GPT models" group alone.
- Upstream tokens normally stay inside CPA via `$TOKEN$`; the one exception is Meta, whose endpoint needs the credential's `dca_token`: `meta` reads only that field from the credential download (`/v8/management/credentials/download`, v0 `/v0/management/auth-files/download`) for one request and must never store, log or return it.
- Any other credential with `supports_quota` goes through `pluginProbe` (CPA's normalized `pluginapi.QuotaFetchResponse`, parsed by `groupedQuotaWindows()`): on v8 `POST /v8/management/plugins/<quota_plugin_id>/quota` with `{ auth_index }`, on v0 `POST /v0/management/quota/fetch` with `{ auth_index, provider }`. v8 serves only plugin quota routes and hides declarative `quota_probe`, so on v8 a flagged credential without `quota_plugin_id` is `unsupported` (no request).

## Management API contracts (v8 / v0)

CPA v8 serves the maintained `/v8/management` contract beside the deprecated, frozen `/v0/management` one, which upstream removes (announced for 2027-01-01 08:00 Beijing time); older CPA builds serve only v0. `MANAGEMENT_APIS` in `management.js` holds both route sets — v8 and v0 list credentials and run `api-call` through the same upstream handlers, so payloads are the same apart from fields v8 adds:

| Use | v8 | v0 |
|---|---|---|
| List credentials | `GET /v8/management/credentials` | `GET /v0/management/auth-files` |
| Credential models | `GET /v8/management/credentials/models?name=` | `GET /v0/management/auth-files/models?name=` |
| Meta `dca_token` | `GET /v8/management/credentials/download?name=` | `GET /v0/management/auth-files/download?name=` |
| Upstream quota | `POST /v8/management/requests/api-call` | `POST /v0/management/api-call` |
| Plugin quota | `POST /v8/management/plugins/<quota_plugin_id>/quota` | `POST /v0/management/quota/fetch` |

- Negotiation happens only on the credential listing, the first request of every cycle (`listCredentials()`): the contract the account answered last time (`st.api`, `{ origin, version }`, in memory, reset by an endpoint change) is tried first, otherwise v8; only a missing route (`ROUTE_MISSING_STATUSES`: 404 / 405 / 410 / 501, as CPA's own TUI client falls back) tries the other contract. Every later request of the cycle uses the answering contract (`ctx.api`, read through `managementApiOf()`; contexts without one use v0 paths).
- A rejected key (401 / 403) proves the route exists and never tries the other contract, so a wrong key still costs CPA's ban counter one request per cycle. Network, timeout and 5xx failures end the cycle as before.
- An upgrade that drops v0 or a downgrade that drops v8 switches by itself on the next cycle (one extra 404); the switch is logged once (`uses the CPA management API v8`), and snapshots expose `managementApi` (`"v8"` / `"v0"`, shown as "Management API v8" in the quota tab).
- Tests: `tests/quota/management-api.test.mjs`; `scenarioHandler({ api: "v0" | "both" | "v8" })` in `tests/helpers/quota-harness.mjs` fakes each server generation.
- Never add probes that spend money (e.g. CPA's paid-xAI chat-completion health check); background refresh never retries quarantined credentials automatically.
- When CPA adds a quota provider, compare against the management center first.

## Refresh schedule

Quota follows use, not open pages. Four triggers, all skipping disabled, keyless and paused (`lockedOut` / `authPaused`) accounts except where noted:

- **After a task** (`lib/quota/turns.js`, `createTurnTracker()`, wired in `lib/host/apply/quota-service.js`): an `llm/stream` listener only calls `turns.request(options)` (session, route, model) and returns `next()` untouched — it never changes, delays or wraps the stream, and a throw in recording still reaches `next()`. `api-session/status(sessionId, false)` moves that session's usage to the owning accounts (route → account from `controller.quotaAccounts()`). An account refreshes once no other running session has used it (parent + subagents, parallel sessions), and no sooner than `QUOTA_TURN_MIN_INTERVAL_MS` (10 min) after its `lastAttemptAt` (any cycle); tasks finishing within the interval merge into one timer per account, which re-checks running sessions when it fires. Calls without `sessionId` (titles, compaction) are ignored; at most 500 open sessions are tracked. Goal rounds go idle between rounds, so the interval bounds them too. The plugin's own media `api-session/status` emissions only report idle when the agent is idle, so they end a task correctly.
- **`refreshModels(id, models)`** probes only the credentials `matchCredentials()` maps the used models to in the last snapshot (`ctx.targets`); other credentials keep their previous result with only listing fields (status, models) updated. Without a snapshot, or when a model matches nothing, it runs a full cycle. A model-scoped cycle updates `lastAttemptAt` but not `lastFullAt`.
- **Timed** (`snapshot()`, i.e. only while a page reads status): a full cycle when `now - lastFullAt ≥ autoRefreshMs() × jitter`, where `autoRefreshMs` is the global `quotaRefreshMinutes` (default 180, `0` = off, 30–1440 accepted; `QUOTA_TTL_MS` is the 3-hour default) and `jitter` is re-rolled in `1 ± QUOTA_TTL_JITTER` (10%) after each full cycle. With `0`, an account never read is still read once.
- **Manual** `refresh(id?)`: ignored while `cooldownUntil` (`lastAttemptAt + QUOTA_MANUAL_COOLDOWN_MS`, 2 min; reported on snapshot accounts) is in the future — this bounds every tab and button at once. `saveKey` is not held back. `keyChanged(ref)` clears `lastFullAt`, so the next status read refreshes.

Persistence: `quota-state.json` is `version: 2` — `accounts` (auth failure counts, as v1) plus `cache[id] = { attemptedAt, fullAt?, origin?, fetchedAt?, credentials? }`. `normalizeQuotaAuthState()` reads v1 losslessly, drops invalid entries, and restores credentials with `autoRefreshPaused: false` (pauses stay in memory). A restored snapshot makes the account `state: "ok"` with no cycle until a trigger fires. A stored `origin` different from the account's current management origin drops the snapshot and times, so the new server is read at once. Clearing the key removes the cache entry; removing the account removes both entries. Snapshots and the cache never hold keys or upstream tokens.

## Module map

`lib/quota/index.js` is the barrel (exactly the former `lib/quota.js` surface).

| Module | Owns |
|---|---|
| `constants.js` | Timing (`QUOTA_TTL_MS`, `QUOTA_TTL_JITTER`, `QUOTA_MANUAL_COOLDOWN_MS`, `QUOTA_TURN_MIN_INTERVAL_MS`), upstream endpoints, provider labels |
| `auth-state.js` | `normalizeQuotaAuthState()`: persisted `quota-state.json` v2 (auth failure counts, cached snapshots), `AUTH_FAILURE_LIMIT` |
| `turns.js` | `createTurnTracker()`: per-session route/model usage, one refresh per finished task, minimum-interval merging |
| `helpers.js` | Value normalization, quota windows, safe credential metadata |
| `management.js` | `managementOrigin()`, `managementKeyRef()`, `MANAGEMENT_APIS` (v8 / v0 route sets), `listCredentials()` contract negotiation, bounded management HTTP and model reads |
| `parsers.js` | Upstream payloads → windows and plans (`groupedQuotaWindows()`) |
| `matching.js` | `matchCredentials()` and snapshot `modelIndex` / `modelMatch` |
| `probes/oauth.js` | codex, claude |
| `probes/google.js` | antigravity, gemini-cli (Code Assist loading, fallback order) |
| `probes/billing.js` | kimi, meta, xai, devin |
| `probes/plugin.js` | `pluginProbe` → v8 `POST /v8/management/plugins/<quota_plugin_id>/quota` or v0 `POST /v0/management/quota/fetch`; `quotaPluginId()` |
| `controller.js` | `createQuotaController()`: full and model-scoped cycles, timed / manual / after-task triggers, cooldown, persisted snapshot restore, quarantine (`pausedCredentials`), generation fencing, snapshots |
