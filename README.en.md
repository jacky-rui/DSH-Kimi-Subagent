# DSH-Kimi-Subagent

English | [中文](README.md)

![Kimi subagent panel](docs/screenshots/kimi-panel.png)

<img src="docs/screenshots/kimi-settings.png" width="700" alt="Kimi subagent settings">

> Session titles, prompts and conversations in the screenshots have been blurred for privacy.

> DeepSeek Harness plugin that delegates tasks to Kimi Code over the official Agent Client Protocol (ACP): subagent tools, session and quota queries, run observability, and keepalive.

The **Kimi Code subagent provider** for DeepSeek Harness (package name `@local/dsh-subagent-kimi`; DSH calls Kimi as a subagent),
built on Kimi's official **ACP (Agent Client Protocol)** server `kimi acp`.

```
DSH agent-loop
  └─ tool subagent_kimi
       └─ provider.start()
            ├─ spawn: kimi.exe acp                    (ACP over stdio, NDJSON)
            ├─ initialize  { protocolVersion:1, clientCapabilities.fs }
            ├─ session/new { cwd, mcpServers }
            ├─ set_config_option: model / thinking / mode (as needed)
            ├─ session/prompt
            ├─ consume session/update: agent_message_chunk / tool_call / usage_update ...
            ├─ reverse responses: fs/read_text_file, fs/write_text_file,
            │            session/request_permission (can loop back to DSH approval cards)
            └─ stopReason → shared subagent result (with a safe diagnostic on failure)
```

## Installation

Requires a compatible DeepSeek Harness (`engines.dsh: ^0.3.0-rc.2`) and an installed, logged-in Kimi Code CLI.

```powershell
git clone https://github.com/jacky-rui/DSH-Kimi-Subagent.git
cd DSH-Kimi-Subagent
npm pack
# Then in DSH:
#   plugin_manager install_bundle  target=file:<repo directory>/local-dsh-subagent-kimi-0.17.13.tgz
```

After installation, the tools panel gains four more tools: `subagent_kimi` (delegation), `kimi_sessions` (session directory),
`kimi_quota` (account quota), and `kimi_mcp` (MCP catalog); the plugin registers them itself once the `tools` service is ready
(it no longer inserts a `tool-subagent-kimi` row).

## Chat page and settings page (v0.17)

The plugin ships a Web Client half; the UI language follows DSH's locale (the Chinese environment defaults to all Chinese):

| Entry | Content |
|---|---|
| **Settings → Kimi subagent** | Default model, thinking effort, permission mode (`mode`), approval policy (`permissionMode`), approval timeout, tool activity reporting, fs loopback; **the model/thinking/permission-mode lists come from Kimi `session/new`'s `configOptions`** (`GET /kimi-api/models`, falling back to a built-in list on failure); the global "session memory" control is gone |
| **Kimi subagent** button in the conversation header | Opens the chat page (the running count is shown in the brand color; no border/background, no icon, styled like the adjacent "N subagents" trigger) |
| **Kimi subagent** icon in the left sidebar | Full-screen entry to the same chat page |

**The chat page is a two-column conversation layout**:

- At the top is the title bar (`← Back to conversation`, title, refresh, manage);
- Below the title bar is the **session pane**: 3 columns × 2 rows, showing up to 6 Kimi sessions at once, with vertical scrolling beyond 6; each pane shows the session title, a summary of the most recent prompt, the model/thinking level, status, elapsed time, and run count; tabs in the top-right corner of the pane filter by status (All / Running / Completed / Failed·stopped, with counts).
- Below the session pane is the conversation area: **on the left**, user messages + the input box; **on the right**, the Kimi tool process, results, errors/diagnostics, and model/permission/usage for the selected message;
- The vertical bar between the two columns can be **held and dragged left/right** to resize; double-click restores the default ratio;
- The input box can directly **continue an existing Kimi session** (`POST /kimi-api/prompt`); the new round joins the same run ledger and the same Kimi session; the bottom-right corner of the input box can switch the **approval policy** for this message (Ask / Allow / Reject, defaulting to the policy of the session's most recent run), submitted in the `permissionMode` field; the approval question is attached to the current live root agent, so `ask` can still pop a DSH approval card;
- The UI no longer shows `session_xxx` numbers; sessions are distinguished by title/summary.

**Run progress (v0.11)**:

- The right column shows, in event order: **todo list** (from Kimi `plan`, with pending/in_progress/completed), **thinking process**, **tool cards**, and **intermediate/final output text**; while running, details are fetched every 600ms so text and thinking appear incrementally;
- The 5-hour / 7-day rings at the top are clickable and open a **draggable quota capsule**: shows used/remaining, reset time, countdown, status, and Extra Usage; close in the top-right corner;
- While running, the right column header has a **Stop** button: it first sends the ACP `session/cancel`, and force-kills the ACP process if there is no response within 1.5 seconds;
- At the top of the main trajectory, Kimi's internal `agent-*` subagents are listed; clicking one embeds a records panel in the right column showing its thinking/body/tools, and the left border can be dragged to resize; clicking a tool of the parent or subagent also shows details in the same panel instead of a floating drawer; the panel title row truncates on a single line, and body/results support basic Markdown;
- **Clicking a tool card** opens the right-side details drawer: command, path, input arguments, output, edit diff, location; close with Esc or by clicking the overlay;
- The ledger saves `events` and the latest `plan` for each run; the list endpoint `GET /kimi-api/runs` returns only summaries, while details are served by `GET /kimi-api/run/:id`, avoiding repeatedly transferring the large event stream while polling;
- The old "Diagnostics" block that duplicated tool information has been removed from the right column; real failures still show `Error`.

**Manage** (two-step confirmation; the second click executes):

| Operation | Effect |
|---|---|
| Clear finished records | Delete `completed / error / aborted / max-tokens` records; if that empties the ledger, delete the on-disk file directly |
| Clear all records (delete file) | Delete all ledger records and delete `runs.json` |
| Delete this session (Kimi local history) | Call ACP `session/delete` to delete the Kimi local session, then delete all ledger records for that session |

**Session keepalive (v0.17)**:

Keepalive is **per Kimi session**, not a global fixed policy; to the right of "Manage" in the top bar there is only a single "Session keep-alive" entry with a status light, and it no longer occupies a session pane. Status light: green means at least one session is being kept alive, gray means all are off, red means the most recent heartbeat failed.

Click the entry to open a floating menu:

- **Total time**: `15 minutes / 30 minutes / 1 hour / 2 hours / 4 hours / 8 hours`, default **1 hour**;
- **Interval**: `1 / 5 / 10 / 15 / 20 minutes`, default **10 minutes**; only options shorter than the total time are listed;
- **Target sessions**: the currently selected Kimi session is checked by default, and you can also check any number of other sessions, or select all / clear;
  sessions already kept alive show "warm" and can be stopped individually by clicking;
- **Apply / update keepalive**: start or update the window for each checked session; **Stop all**: stop all currently active
  sessions. On request failure the menu stays open and shows the error for the specific session.
- The menu is a global session selector (the ledger scope of `/kimi-api/runs`), not limited to the current DSH session, so
  multiple other Kimi sessions can be targeted; the session pane itself is still filtered by the current DSH session.
- The window is counted from the **last real activity**; heartbeats are sent only while idle, and real user/subagent runs reset the window.
- Heartbeats always use `permissionMode: reject`, prompt Kimi to reply only `OK` without calling tools, and reuse the session's
  model, thinking level, and MCP selection so the cache prefix stays consistent.
- Heartbeats are **not written to the run ledger**, so the message list is not flooded with "received"; the menu shows the keepalive count, the next ping, and each
  session's heartbeat count.
- It wraps up automatically after 3 consecutive failures, when not logged in, when the session does not exist, or when the user stops it; deleting a Kimi session also deletes its keepalive
  state. Stopped/expired/failed states are kept only within the current Host process to avoid long-term accumulation.
- Only active state is persisted to `keepalive.json` (same directory as `runs.json`). After a DSH restart, keepalive continues if still within the
  window; if the window has passed, it is not resumed (the panel shows it as off).
- While a normal run is executing, the session is occupied; keepalive performs only a deferred check and does not take over the session; after the run ends, the window is recalculated from the real activity.

> This is a Host-side implementation; it does not require installing the `cache-keeper` skill in Kimi and does not depend on Kimi's cron.
> It borrows the "idle heartbeat + auto-retire" idea of [kimi-cache-keeper](https://github.com/RooKichenn/kimi-cache-keeper), but puts scheduling inside the DSH plugin to avoid the
> silent breakage ("deleted but not recreated") of Kimi sessions after an interruption; the default heartbeat is also more conservative than its 20 minutes to suit a fluctuating cache window.

Data comes from the same-origin ledger routes (Host ledger, **persisted to disk by default**):

```
GET    /kimi-api/runs              → { ok, runs: [...], keepalive: [...], now } (summaries, no events)
GET    /kimi-api/run/:id           → { ok, run, subagents } (full events/plan/tools + subagent summaries)
GET    /kimi-api/run/:id/agents/:agentId → { ok, agent } (subagent events/tools/prompt)
DELETE /kimi-api/runs              → clean up finished records (delete the file if emptied)
DELETE /kimi-api/runs?scope=all    → clear all records and delete the file
POST   /kimi-api/prompt            → { sessionId, prompt, cwd?, permissionMode? } → { runId, sessionId }
POST   /kimi-api/keepalive         → { action: "start"|"stop", sessionId?|sessionIds[], durationMs?, intervalMs?, cwd? }
GET    /kimi-api/keepalive         → { ok, keepalive: [...] } (for diagnostics)
DELETE /kimi-api/sessions/:id      → delete the Kimi local session + that session's ledger records + keepalive state
GET    /kimi-api/models            → { ok, options, choices, cachedAt } (Kimi configOptions)
GET    /kimi-api/status            → { settingsServed, runsFile, promptApi, sessionsApi, keepaliveApi, ... }
```

Default file: `%DSH_HOME%\kimi-subagent\runs.json` (`~/.dsh/kimi-subagent/runs.json` when `DSH_HOME` is not set).
Writes use atomic `tmp + rename` replacement; the file is persisted immediately when a run ends, and debounced by 300ms during a run.
History is loaded after a process restart; runs that had not finished before the restart are marked `aborted` / `interrupted`,
with "Host restarted before this Kimi run finished." written in the diagnostics.

> **Why not DSH's built-in subagent dropdown?** External providers have no local Session in `dsh-subagent`, and the built-in subagent directory pins external rows as non-expandable leaves
> (`dsh-client-ui-subagent`: "External rows are always leaves"), so third-party plugins cannot extend that row. This panel uses the same ledger to add history and status, with entries in the page header (right next to the built-in subagent trigger)
> and in the left sidebar.

The settings page writes to the profile's `subagent-kimi` config row; these fields are declared as `.volatile()` in Config, so saving **does not restart the provider** and takes effect directly on the next delegation.

> After the client module is replaced it usually hot-applies with the plugin; if the Kimi entry does not appear in the page header/sidebar, refresh the page
> (restarting DSH if necessary) to load the new Client bundle.

### `/compact` (v0.17.6)

When the panel input is `/compact` (optionally with custom compaction instructions), the Host no longer ends the ACP process immediately after
`session/prompt` returns "Context compaction started"; instead it waits for Kimi to emit
`Compaction completed.` before settling, so background compaction is not cut short by `full_compaction.cancel`.

- Only when the first text block starts with `/compact` does it enter the wait; `/compact` text inside ordinary tasks is unaffected;
- Completion, cancellation, blocking, and failure are all recognized from Kimi's streaming text;
- Cancel/block/failure/10-minute timeout are recorded as error, not faked as completed;
- The panel's "Stop" button can still cancel the round while waiting.

### Swarm subagent control (v0.17.10)

Kimi's AgentSwarm may split a research task into 8–10 parallel subagents, quickly burning through the 5-hour quota.
`subagent_kimi` adds two optional parameters:

```js
subagent_kimi({
  description: '资料收集',
  prompt: '...',
  swarm: 'off',       // auto | off | on
  maxSubagents: 2,    // 1..128
})
```

Semantics:

- `swarm: 'off'`: explicitly forbid AgentSwarm / Agent / parallel background subagents in the prompt, and force
  `KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY` to `1`;
- `swarm: 'on'`: allow and encourage Kimi to use AgentSwarm; whether it actually enters swarm mode is still decided by Kimi's
  swarm mode (ACP does not provide a switch);
- `swarm: 'auto'`: no extra encouragement; leave it to Kimi;
- `maxSubagents`: sets the maximum number of subagents. When supplied, it also:
  - sets Kimi's **hard concurrency limit** via `KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY`;
  - declares the total budget "at most N subagents for this task" in the prompt;
- Defaults: `swarmMode: auto`, `swarmMaxConcurrency: 2`;
- These controls apply only to ordinary tasks; `/compact` and keepalive heartbeats do not inject swarm instructions;
- The config items can be changed in the profile:

```yaml
swarmMode: auto          # auto | off | on
swarmMaxConcurrency: 2   # 1..128
```

> `KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY` is an official variable of Kimi Code 0.18+, controlling concurrency in the initial ramp-up phase of
> AgentSwarm; the total subagent count is also constrained by the prompt budget.

## Configuration

All of the following fields are **volatile**: they can be changed on the settings page and are re-read on every `start()`. The remaining fields
(`providerName` / `executable` / `persistRuns` / `runsFile` / `mcpCatalog` / `mcpServers` / `startupTimeoutMs` / `disposeGraceMs` / `env`) require a profile change that triggers a provider reload.

Add `config` to the `subagent-kimi` row in the profile's `cordis.patch.yml`:

```yaml
- id: subagent-kimi
  name: '@local/dsh-subagent-kimi'
  config:
    model: kimi-code/k3            # optional; defaults to Kimi's own default_model
    thinking: max                  # low | high | max
    mode: default                  # plan | default | auto | yolo (defaults to plan, read-only safe)
    permissionMode: ask            # reject | allow | ask (defaults to reject)
    permissionTimeoutMs: 180000    # ceiling for waiting on ask; timeout is treated as reject; 0 = no timeout
    swarmMode: auto                # auto | off | on (defaults to auto)
    swarmMaxConcurrency: 2         # AgentSwarm hard concurrency limit, 1..128 (defaults to 2)
    # Session memory is no longer decided by configuration: the model picks it per call via subagent_kimi's session parameter
    clientFs: true                 # route Kimi's reads/writes back to the DSH side (sandbox boundary)
    reportToolActivity: false      # when true, attach a tool/context summary to the completion notice
    persistRuns: true              # persist the run ledger (default true; also decides whether keepalive.json is persisted)
    runsFile: 'D:/data/kimi-runs.json'  # optional; defaults to %DSH_HOME%\kimi-subagent\runs.json
    keepaliveDurationMs: 3600000   # default keepalive window for the entry; 1 hour
    keepaliveIntervalMs: 600000    # idle heartbeat interval; 10 minutes
    keepaliveTimeoutMs: 120000     # per-heartbeat wait ceiling
    startupTimeoutMs: 30000
    disposeGraceMs: 3000
```

### Permission policy (`permissionMode`)

| Value | Behavior | Use case |
|---|---|---|
| `reject` (default) | Kimi's permission requests are always answered with `cancelled`, without interrupting the user | Unattended, read-only tasks |
| `allow` | Automatically choose `allow_once`; cancel if there is no allow option | Controlled batch processing, automation other than `mode: yolo` |
| `ask` | Ask with a **DSH user question card**: "Approve once / Approve for this session / Reject", mapped back to ACP `optionId` | Interactive cowork (recommended with `mode: default`) |

Boundaries of `ask`:

- Only the **root agent of a DSH session** can receive a human answer; if Kimi is invoked by a deeper subagent, the service rejects with
  `DELEGATED_CALLER`, and the plugin fails closed as `cancelled`;
- If the user never answers → cancelled when `permissionTimeoutMs` expires;
- If the run is cancelled → pending permission requests immediately return `cancelled` (per ACP's cancellation convention);
- "Approve for this session" is remembered only **within the current run**; it is not written to disk and is not reused across runs.

The in-package `cordis.patch.yml` registers just one row:

| row | Purpose |
|---|---|
| `subagent-kimi` | The provider itself (provider name `kimi`); tools are registered by the plugin itself |

## Session selection (the model decides per call, v0.11)

Kimi's ACP server supports `session/list`, `session/resume`, `session/load`,
`session/fork`, `session/close`, and `session/delete`. This plugin exposes them as two model tools:

| Tool | Purpose |
|---|---|
| `kimi_sessions(scope?, cwd?, session?, limit?)` | Read-only: list Kimi sessions (id / cwd / title / last activity / work summary for each delegation); `session=<id>` shows single-session details; `scope` defaults to `mine`, listing only sessions created/adopted by this plugin, while `all` includes external sessions |
| `kimi_quota(refresh?)` | Read-only: reads the 5-hour / 7-day window `usedRatio`, `resetAt`, plus monthly quota / Extra Usage from the local `kimi web` server's `GET /api/v1/oauth/usage`; results are cached for 30 seconds |
| `kimi_mcp(session?)` | Read-only: lists MCP servers available in `mcpCatalog`; pass `session` to show that session's current selection |
| `subagent_kimi(..., session=?, mcpServers=?)` | `session` omitted or `new` → create new; `latest` → the most recent session for that cwd; any other string → that session id. `mcpServers` is an array of names returned by `kimi_mcp`; if omitted, the last selection for that session is reused |

Typical flow: the model first calls `kimi_sessions` to see "what each session has done", picks a suitable id,
then passes it to `subagent_kimi`; for an independent task, simply omit `session`.
Before delegating a long task it can call `kimi_quota`: when the account's 5-hour / 7-day window utilization exceeds 80–90%,
the model should warn about the risk or switch to a smaller task; the quota-exhaustion judgment is based on the returned `Assessment`.
`kimi_quota` can only report account utilization; it cannot predict how much quota a single task will consume.

Specialized MCP tools are selected per Kimi session: the model first calls `kimi_mcp` to get the catalog, then passes
`mcpServers: ["dxfcad"]` to `subagent_kimi`; subsequent calls to the same session can omit that parameter to
reuse the last selection. This way dxfcad only enters the Kimi session for CAD tasks and does not pollute ordinary tasks.

Behavior details:

- **Attribution**: the ledger records `origin: provider|external` for each run (new → provider; checked against history on resume),
  and sessions present in Kimi's list but absent from the ledger count as external. By default `scope=mine` hides external sessions and reports their count;
  lists with `scope=all` mark external sessions with `origin: external`, which is also shown in the details;
- `session/resume` **does not replay history** (cleaner than `session/load`, which replays
  `user_message_chunk`); after resume, `model` / `thinking` / `mode` are still re-applied;
- Within the same provider process, sessions that are running are marked as occupied: `latest` skips them,
  and an explicitly specified id that is occupied fails immediately; concurrent delegations do not step on each other's sessions;
- The completion notice's diagnostic block **always** includes `Kimi session: <id> (new|resumed)`, so the model can continue in
  the next round without guessing the id;
- When a session id is specified and `cwd` is omitted, it automatically returns to the directory where that session was created; an explicitly different `cwd` is an error;
- Sessions are persisted by Kimi itself (`~/.kimi-code`) and **survive across processes/restarts**; before the child process exits there is
  an EOF grace period, to avoid immediate termination on Windows leaving the session file without its tmp rename and causing the next resume to fail;
- This is **memory reuse on the Kimi side**, not DSH's `prepareContinuable`: the parent agent still cannot use
  `send_message` to follow up on a finished delegation (see "Known limitations").

Pure-function tests for session selection, attribution, and catalog/detail logic are in `test/unit.mjs`; full end-to-end testing requires a local Kimi Code login, see "Testing" below.

## Differences from the Codex provider

| | codex | kimi (this package) |
|---|---|---|
| Protocol | Codex app-server | ACP 1 |
| Change model at runtime | ❌ | ✅ `set_config_option(model)` (provider-level configuration) |
| Permission modes | 3, fixed at startup | ✅ 4, switchable at runtime |
| Permission request → human | ❌ always auto-rejected | ✅ `permissionMode: ask` → DSH approval card |
| Cancellation | turn/interrupt | ✅ `session/cancel` notification (settled as `aborted`) |
| File read/write ownership | inside the provider | ✅ can loop back to DSH (`clientFs`) |
| MCP | indirect | ✅ native protocol `mcpServers` |
| Not-logged-in hint | generic failure | ✅ `-32000 auth_required` → hint to log in via `kimi` first |

## Secure defaults

- Default `mode: plan` (Kimi only does read-only planning and does not execute tools);
- Default `permissionMode: reject`: Kimi's permission requests are always answered with `cancelled`,
  so subagents do not bypass DSH approvals;
- To allow writes, explicitly set `mode: default` and change `permissionMode` to `ask` (recommended)
  or `allow`.

## Testing

```powershell
npm test                                # pure-function unit tests (no running Kimi required)
# Requires the local Kimi Code CLI to be logged in; verifies the full ACP chain:
node --import ./test/hooks.mjs ./test/run-local.mjs "只回复两个字：你好"
# Specify mode/cancellation:
$env:KIMI_MODE="yolo"; node --import ./test/hooks.mjs ./test/run-local.mjs "读一下 probe.txt"
$env:KIMI_CANCEL_MS="2500"; node --import ./test/hooks.mjs ./test/run-local.mjs "写篇散文"
```

`test/unit.mjs` runs outside the DSH host using the stubs from `test/hooks.mjs`; `test/hooks.mjs` redirects
`@deepseek-ai/dsh-subagent`, `dsh-brand`, and `schemastery` to
`test/stubs/`, so the ACP chain itself can be verified without the host. The stub semantics for
`settleRunResult` / `subprocessRunHandle` are aligned with the shared package (results never reject,
cancellation settles as `aborted`, `dispose` is idempotent). `test/run-local.mjs` verifies the full
chain with a real `kimi acp` process; temporary directories use `test/scratch/` (already ignored by `.gitignore`).

## Known limitations

- **One-shot execution (DSH semantics)**: external providers (ACP / Codex / Claude Code / DSH SDK) are defined in
  `@deepseek-ai/dsh-subagent` as "no local child Session, accept no follow-up
  input", so this package **cannot** implement `prepareContinuable` follow-up conversations; `send_message` follow-ups are unavailable.
  (Basis: `dsh-subagent` README "Known Limitations" and the manager's `startExternal`.)
  However, Kimi-side sessions can be reused across calls by the model via the `session` parameter, see the previous section.
- **Per-call model selection is unavailable**: `dsh-tool-subagent`'s `modelSelection` requires
  `capabilities.agentOptions`, and on every explicit model choice it calls `ctx.llm.resolveCallConfig`
  to validate the route; Kimi models are not DSH LLM routes, and when the session lacks
  `subagent/model-selection-policy` only the parent agent's own route can be selected, so the tool schema
  does not expose a `model` field. Currently only the provider instance's fixed `config.model` can be used.
- **Permission requests only reach the "user question" layer**: `ctx.approval.request` requires the request to happen within the
  *parent agent's open turn*, whereas Kimi's permission requests happen in an asynchronous subprocess, so `ctx.userQuestions.ask` is used
  to present the approval card; it does not write `approval/asked|decided` audit events.
- No terminal capability is provided (Kimi uses its own Bash/Read tools; its disk writes are not constrained by DSH sandbox tools,
  but `cwd` is still validated by DSH as an enterable directory).
- The `fs/*` loopback uses Node file APIs directly and does not execute under DSH file sandbox policy; for strong isolation,
  the DSH file policy should also be tightened to the minimum.
- **The run ledger is persisted, but it is not a full transcript**: by default it writes to
  `%DSH_HOME%\kimi-subagent\runs.json` (100-entry cap, 100k-character per-entry text cap),
  recording the delegation facts observed by this plugin (prompt/reply/tools/usage), not Kimi's own full session log;
  a persistence failure only writes to the Host log and does not block the run. `persistRuns: false` falls back to memory only.
- **The built-in subagent dropdown is not extensible**: DSH's `dsh-client-ui-subagent` pins external rows as
  leaves and provides no Slot for third-party plugins; Kimi's run status and history are presented by this plugin's own page-header button /
  sidebar panel.
- **Settings page fields need to be volatile**: DSH's settings only project `.volatile()` fields; when adding a new configurable item,
  if you forget the marker, the settings page will not show that field.
- **UI language follows the DSH locale**: the Chinese environment shows Chinese; when the locale service is missing it falls back to
  `<html lang>` / `navigator.language`, then to Chinese.

## License

[MIT](./LICENSE)
