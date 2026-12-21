# DSH-Kimi-Subagent

[English](README.en.md) | 中文

![Kimi 子代理面板](docs/screenshots/kimi-panel.png)

<img src="docs/screenshots/kimi-settings.png" width="700" alt="Kimi 子代理设置">

> 截图中的会话标题、提示词和对话内容已做模糊处理，以便隐藏隐私信息。

> English: DeepSeek Harness plugin that delegates tasks to Kimi Code over the official Agent Client Protocol (ACP): subagent tools, session and quota queries, run observability, and keepalive.

DeepSeek Harness 的 **Kimi Code subagent provider**（包名 `@local/dsh-subagent-kimi`；DSH 调用 Kimi 作为子代理），
走 Kimi 官方 **ACP（Agent Client Protocol）** 服务端 `kimi acp`。

```
DSH agent-loop
  └─ tool subagent_kimi
       └─ provider.start()
            ├─ spawn: kimi.exe acp                    （ACP over stdio, NDJSON）
            ├─ initialize  { protocolVersion:1, clientCapabilities.fs }
            ├─ session/new { cwd, mcpServers }
            ├─ set_config_option: model / thinking / mode（按需）
            ├─ session/prompt
            ├─ 消费 session/update: agent_message_chunk / tool_call / usage_update ...
            ├─ 反向应答: fs/read_text_file, fs/write_text_file,
            │            session/request_permission（可回环为 DSH 审批卡片）
            └─ stopReason → 共享 subagent 结果（失败时附安全诊断）
```

## 安装

需要兼容的 DeepSeek Harness（`engines.dsh: ^0.3.0-rc.2`）、已安装并登录的 Kimi Code CLI。

```powershell
git clone https://github.com/jacky-rui/DSH-Kimi-Subagent.git
cd DSH-Kimi-Subagent
npm pack
# 然后在 DSH 里：
#   plugin_manager install_bundle  target=file:<仓库目录>/local-dsh-subagent-kimi-0.17.13.tgz
```

装完后工具面板会多出四个工具：`subagent_kimi`（委派）、`kimi_sessions`（会话目录）、
`kimi_quota`（账号额度）与 `kimi_mcp`（MCP 目录），由插件在 `tools` 服务就绪后自己注册
（不再插入 `tool-subagent-kimi` 行）。

## 对话页与设置页（v0.17）

插件带一个 Web Client 半边，界面语言跟随 DSH 的 locale（中文环境默认全中文）：

| 入口 | 内容 |
|---|---|
| **设置 → Kimi 子代理** | 默认模型、思考强度、权限档（`mode`）、授权策略（`permissionMode`）、审批超时、工具活动上报、fs 回环；**模型/思考/权限档列表来自 Kimi `session/new` 的 `configOptions`**（`GET /kimi-api/models`，失败回退内置列表）；不再有全局“会话记忆”控件 |
| 会话页头 **Kimi 子代理** 按钮 | 打开对话页（运行中数量以品牌色显示；无边框/无底色、无图标，样式与旁边的「N 个子智能体」触发器一致） |
| 左侧栏 **Kimi 子代理** 图标 | 同一个对话页的全屏入口 |

**对话页是两栏对话布局**：

- 顶部是标题栏（`← 返回对话`、标题、刷新、管理）；
- 标题栏下方是**会话窗格**：3 列 × 2 行，最多同时显示 6 个 Kimi 会话，超过 6 个可
  上下滚动；每个窗格显示会话标题、最近提示词摘要、模型/思考档、状态、耗时与运行次数；
  窗格右上角的标签页按状态筛选（全部 / 进行中 / 已完成 / 失败·停止，带计数）。
- 会话窗格下方是对话区：**左侧**用户消息 + 输入框，**右侧**选中消息对应的 Kimi
  工具过程、结果、错误/诊断、模型/权限/用量；
- 左右两栏之间的竖条可**按住左右拖动**调整宽度，双击恢复默认比例；
- 输入框可以直接**继续既有 Kimi 会话**（`POST /kimi-api/prompt`），新一轮会进入同一
  台账与同一个 Kimi 会话；输入框右下角可切换本条消息的**授权策略**
  （询问 / 允许 / 拒绝，默认沿用该会话最近一次运行的策略），随 `permissionMode`
  字段提交；授权询问挂到当前 live root agent，因此 `ask` 仍能弹 DSH 审批卡片；
- 界面不再展示 `session_xxx` 序号，会话通过标题/摘要区分。

**运行过程（v0.11）**：

- 右栏按事件顺序展示：**todo 列表**（来自 Kimi `plan`，含 pending/in_progress/completed）、
  **思考过程**、**工具卡片**、**中间/最终输出文字**；运行中每 600ms 拉一次详情，文字与
  思考增量出现；
- 顶部 5 小时 / 7 天圆环可点击打开**可拖动额度胶囊**：显示已用/剩余、截止时间、倒计时、状态和 Extra Usage；右上角关闭；
- 运行中右栏头部有 **停止** 按钮：先发 ACP `session/cancel`，1.5 秒无响应则强制结束 ACP 进程；
- 主轨迹顶部列出 Kimi 内部 `agent-*` 子代理；点击后右栏嵌入记录面板显示其思考/正文/工具，
  左边框可拖动调宽；点击父代理或子代理的工具，也在同一面板显示详情，不再使用浮层抽屉；
  面板标题行单行省略，正文/结果支持基础 Markdown；
- **点击工具卡片**打开右侧详情抽屉：命令、路径、输入参数、输出、编辑 diff、位置；
  按 Esc 或点遮罩关闭；
- 台账为每次 run 保存 `events` 与最新 `plan`；列表接口 `GET /kimi-api/runs` 只返回摘要，
  详情由 `GET /kimi-api/run/:id` 提供，避免轮询把大事件流反复传输；
- 原先与工具信息重复的“诊断”区块已从右栏移除；真实失败仍显示 `Error`。

**管理**（两步确认，第二次点击才执行）：

| 操作 | 效果 |
|---|---|
| 清理已结束记录 | 删除 `completed / error / aborted / max-tokens` 记录；若删空则直接删除落盘文件 |
| 清空全部记录（删除落盘文件） | 删除全部台账记录并删除 `runs.json` |
| 删除当前会话（Kimi 本地历史） | 调 ACP `session/delete` 删除 Kimi 本地会话，再删除该会话的全部台账记录 |

**会话保活（v0.17）**：

保活是**按 Kimi 会话生效**的，不是全局固定策略；顶栏「管理」右侧只有一个带状态灯的
「会话保活」入口，不再占用会话窗格。状态灯：绿色表示至少一个会话保活中，灰色表示
全部关闭，红色表示最近一次心跳失败。

点击入口打开悬浮菜单：

- **总时间**：`15 分钟 / 30 分钟 / 1 小时 / 2 小时 / 4 小时 / 8 小时`，默认 **1 小时**；
- **间隔**：`1 / 5 / 10 / 15 / 20 分钟`，默认 **10 分钟**；只列出小于总时间的选项；
- **作用会话**：默认勾选当前选中的 Kimi 会话，也可以勾选其他任意多个会话，或全选/清空；
  已保活的会话显示“保活中”，点击即可单独停止；
- **开启 / 更新保活**：对勾选的会话逐个开启或更新窗口；**停止全部**：停掉当前所有 active
  会话。请求失败时会保留菜单并显示具体会话的错误。
- 菜单是全局会话选择器（`/kimi-api/runs` 的台账范围），不局限当前 DSH 会话，因此可以
  指定其他多个 Kimi 会话；会话窗格本身仍按当前 DSH 会话过滤。
- 窗口从**最后一次真实活动**算起；只在空闲时发心跳，真实用户/子代理运行会重置窗口。
- 心跳固定使用 `permissionMode: reject`，提示 Kimi 只回复 `OK`，不调用工具；复用该会话的
  模型、思考档和 MCP 选择，因此缓存前缀保持一致。
- 心跳**不写入 run 台账**，消息列表不会被“收到”刷屏；菜单显示保活数量、下一跳和每个
  会话的心跳次数。
- 连续失败 3 次、未登录、会话不存在或用户停止时自动收尾；删除 Kimi 会话会一并删除保活
  状态。停止/到期/失败状态只保留在当前 Host 进程内，避免长期累积。
- 只持久化 active 状态到 `keepalive.json`（与 `runs.json` 同目录）。DSH 重启后若仍在窗口
  内会继续；窗口已过则不再恢复（面板显示未开启）。
- 正在执行普通 run 时会话被占用，保活只做延迟检查，不抢会话；运行结束由真实活动重新
  计算窗口。

> 这是 Host 侧实现，不要求在 Kimi 里安装 `cache-keeper` skill，也不依赖 Kimi 的 cron。
> 参考了 [kimi-cache-keeper](https://github.com/RooKichenn/kimi-cache-keeper) 的“空闲
> 心跳 + 自动退休”思路，但把调度放在 DSH 插件内，避免 Kimi 会话中断后“已删未建”的
> 静默断链；默认心跳也比其 20 分钟更保守，以适配波动的缓存窗口。

数据来源是同源台账路由（Host 台账，**默认落盘**）：

```
GET    /kimi-api/runs              → { ok, runs: [...], keepalive: [...], now }（摘要，不含 events）
GET    /kimi-api/run/:id           → { ok, run, subagents }（完整 events/plan/tools + 子代理摘要）
GET    /kimi-api/run/:id/agents/:agentId → { ok, agent }（子代理 events/tools/prompt）
DELETE /kimi-api/runs              → 清掉已结束记录（空则删文件）
DELETE /kimi-api/runs?scope=all    → 清空全部记录并删文件
POST   /kimi-api/prompt            → { sessionId, prompt, cwd?, permissionMode? } → { runId, sessionId }
POST   /kimi-api/keepalive         → { action: "start"|"stop", sessionId?|sessionIds[], durationMs?, intervalMs?, cwd? }
GET    /kimi-api/keepalive         → { ok, keepalive: [...] }（诊断用）
DELETE /kimi-api/sessions/:id      → 删除 Kimi 本地会话 + 该会话台账记录 + 保活状态
GET    /kimi-api/models            → { ok, options, choices, cachedAt }（Kimi configOptions）
GET    /kimi-api/status            → { settingsServed, runsFile, promptApi, sessionsApi, keepaliveApi, ... }
```

默认文件：`%DSH_HOME%\kimi-subagent\runs.json`（没有 `DSH_HOME` 时 `~/.dsh/kimi-subagent/runs.json`）。
写入走 `tmp + rename` 原子替换；运行结束立即落盘、运行中 300ms 防抖。
进程重启后加载历史；重启前未结束的运行会标记为 `aborted` / `interrupted`，
诊断里写明「Host restarted before this Kimi run finished.」。

> **为什么不是 DSH 自带的子智能体下拉？** 外部 provider 在 `dsh-subagent` 里没有
> 本地 Session，自带的子智能体目录把 external 行固定为不可展开的叶子（
> `dsh-client-ui-subagent`：「External rows are always leaves」），第三方插件无法扩展
> 那一行。本面板用同一份台账补上历史与状态，入口放在页头（紧邻自带子智能体触发器）
> 和左侧栏。

设置页写入的是 profile 的 `subagent-kimi` 配置行；这些字段在 Config 里声明为
`.volatile()`，因此保存后**不会重启 provider**，下一次委派直接生效。

> 客户端模块替换后通常随插件热应用；若页头/侧栏没有出现 Kimi 入口，刷新页面
> （必要时重启 DSH）以加载新的 Client bundle。

### `/compact`（v0.17.6）

面板输入 `/compact`（可带自定义压缩指令）时，Host 不再在 `session/prompt` 返回
“Context compaction started” 后立刻结束 ACP 进程，而是等待 Kimi 发出
`Compaction completed.` 后再结算；因此后台压缩不会被 `full_compaction.cancel` 腰斩。

- 只有首个文本块以 `/compact` 开头才进入等待，普通任务里的 `/compact` 文本不受影响；
- 完成、取消、阻塞、失败都从 Kimi 的流式文字识别；
- 取消/阻塞/失败/10 分钟超时会记为 error，而不是伪造成 completed；
- 等待期间仍可点面板“停止”取消本轮。

### Swarm 子代理控制（v0.17.10）

Kimi 的 AgentSwarm 可能把一个研究任务拆成 8–10 个并行子代理，快速消耗 5 小时额度。
`subagent_kimi` 新增两个可选参数：

```js
subagent_kimi({
  description: '资料收集',
  prompt: '...',
  swarm: 'off',       // auto | off | on
  maxSubagents: 2,    // 1..128
})
```

语义：

- `swarm: 'off'`：在提示词中明确禁止 AgentSwarm / Agent / 并行后台子代理，并把
  `KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY` 强制设为 `1`；
- `swarm: 'on'`：允许并鼓励 Kimi 使用 AgentSwarm；是否真正进入 swarm 仍由 Kimi 的
  swarm 模式决定（ACP 不提供开关）；
- `swarm: 'auto'`：不额外鼓励，交给 Kimi 判断；
- `maxSubagents`：设置子代理最大数量。传入时同时：
  - 通过 `KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY` 设置 Kimi 的**硬并发上限**；
  - 在提示词中声明“本次任务最多 N 个子代理”的总预算；
- 默认值：`swarmMode: auto`，`swarmMaxConcurrency: 2`；
- 这些控制只作用于普通任务；`/compact` 和保活心跳不会插入 swarm 指令；
- 配置项可在 profile 中改：

```yaml
swarmMode: auto          # auto | off | on
swarmMaxConcurrency: 2   # 1..128
```

> `KIMI_CODE_AGENT_SWARM_MAX_CONCURRENCY` 是 Kimi Code 0.18+ 的官方变量，控制
> AgentSwarm 初始提升阶段的并发数；总子代理数还会由提示词预算约束。

## 配置

下列字段都是 **volatile**：设置页可改，且每次 `start()` 重新读取。其余字段
（`providerName` / `executable` / `persistRuns` / `runsFile` / `mcpCatalog` /
`mcpServers` / `startupTimeoutMs` / `disposeGraceMs` / `env`）需要改 profile 并触发
provider 重载。

在 profile 的 `cordis.patch.yml` 给 `subagent-kimi` 行加 `config`：

```yaml
- id: subagent-kimi
  name: '@local/dsh-subagent-kimi'
  config:
    model: kimi-code/k3            # 可选；缺省用 Kimi 自己的 default_model
    thinking: max                  # low | high | max
    mode: default                  # plan | default | auto | yolo（默认 plan，只读安全）
    permissionMode: ask            # reject | allow | ask（默认 reject）
    permissionTimeoutMs: 180000    # ask 的等待上限；超时按拒绝处理；0 = 不超时
    swarmMode: auto                # auto | off | on（默认 auto）
    swarmMaxConcurrency: 2         # AgentSwarm 硬并发上限，1..128（默认 2）
    # 会话记忆不再由配置决定：由模型在 subagent_kimi 的 session 参数里逐次选择
    clientFs: true                 # 让 Kimi 的读写回到 DSH 侧执行（沙箱边界）
    reportToolActivity: false      # true 时在完成通知里附工具/上下文摘要
    persistRuns: true              # 运行台账落盘（默认 true；同时决定 keepalive.json 是否落盘）
    runsFile: 'D:/data/kimi-runs.json'  # 可选；缺省 %DSH_HOME%\kimi-subagent\runs.json
    keepaliveDurationMs: 3600000   # 入口默认保活窗口；1 小时
    keepaliveIntervalMs: 600000    # 空闲心跳间隔；10 分钟
    keepaliveTimeoutMs: 120000     # 单次心跳等待上限
    startupTimeoutMs: 30000
    disposeGraceMs: 3000
```

### 权限策略（`permissionMode`）

| 值 | 行为 | 适用 |
|---|---|---|
| `reject`（默认） | Kimi 的授权询问一律回 `cancelled`，不打断用户 | 无人值守、只读任务 |
| `allow` | 自动选 `allow_once`；没有 allow 选项则取消 | 受控批处理、`mode: yolo` 之外的自动化 |
| `ask` | 用 **DSH 用户提问卡片** 询问「Approve once / Approve for this session / Reject」，映射回 ACP `optionId` | 交互式 cowork（推荐配合 `mode: default`） |

`ask` 的边界：

- 只有 **DSH 会话的根 agent** 能收到人工答复；若 Kimi 被更深层子代理调用，服务会
  以 `DELEGATED_CALLER` 拒绝，插件 fail closed 为 `cancelled`；
- 用户始终不答 → `permissionTimeoutMs` 到点后取消；
- 运行被取消 → 挂起的授权请求立即回 `cancelled`（符合 ACP 的取消约定）；
- 「Approve for this session」只在**本次 run 内**记住，不写盘、不跨 run 复用。

`cordis.patch.yml`（包内）只注册一行：

| row | 作用 |
|---|---|
| `subagent-kimi` | provider 本体（provider 名 `kimi`）；工具由插件自己注册 |

## 会话选择（模型逐次决定，v0.11）

Kimi 的 ACP 服务端支持 `session/list`、`session/resume`、`session/load`、
`session/fork`、`session/close`、`session/delete`。本插件把它们做成两条模型工具：

| 工具 | 作用 |
|---|---|
| `kimi_sessions(scope?, cwd?, session?, limit?)` | 只读：列出 Kimi 会话（id / cwd / 标题 / 最近活动 / 每次委派的工作概述）；`session=<id>` 看单会话详情；`scope` 默认 `mine`，只列本插件创建/接管的会话，`all` 才包含外部会话 |
| `kimi_quota(refresh?)` | 只读：从 `kimi web` 本地 server 的 `GET /api/v1/oauth/usage` 读取 5 小时 / 7 天窗口的 `usedRatio`、`resetAt`，以及月额度 / Extra Usage；结果缓存 30 秒 |
| `kimi_mcp(session?)` | 只读：列出 `mcpCatalog` 中可选的 MCP server；传 `session` 显示该会话当前选择 |
| `subagent_kimi(..., session=?, mcpServers=?)` | `session` 省略或 `new` → 新建；`latest` → 该 cwd 最近会话；其他字符串 → 指定会话 id。`mcpServers` 是 `kimi_mcp` 返回的名字数组，省略则复用该 session 上次选择 |

典型流程：模型先调 `kimi_sessions` 看“每个会话做过什么”，选一个合适的 id，
再把它传给 `subagent_kimi`；如果只是独立任务，直接省略 `session`。
委派长任务前可先调 `kimi_quota`：账号的 5 小时 / 7 天窗口利用率超过 80–90%
时，模型应提示风险或改用更小的任务；额度耗尽的判断以返回的 `Assessment` 为准。
`kimi_quota` 只能给出账号利用率，不能预测单次任务会消耗多少额度。

专业 MCP 工具按 Kimi session 选择：模型先调 `kimi_mcp` 获取目录，再在
`subagent_kimi` 传 `mcpServers: ["dxfcad"]`；同一 session 后续调用省略该参数即可
沿用上次选择。这样 dxfcad 只会进入 CAD 任务的 Kimi 会话，不会污染普通任务。

行为细节：

- **归属**：台账为每次 run 记录 `origin: provider|external`（新建→provider；恢复时查历史），
  Kimi 列表里有、台账没有的会话算 external。默认 `scope=mine` 隐藏 external 并提示数量；
  `scope=all` 的列表会给 external 会话标 `origin: external`，详情里也会显示；
- `session/resume` **不回放历史**（比 `session/load` 干净，后者会回放
  `user_message_chunk`）；恢复后仍会重新应用 `model` / `thinking` / `mode`；
- 同一 provider 进程内，正在运行的会话会被标记占用：`latest` 会跳过它们，
  指定 id 命中占用则直接报错；并发委派不会互相踩会话；
- 完成通知的诊断块**总是**带 `Kimi session: <id> (new|resumed)`，模型可以据此在
  下一轮继续，不必猜 id；
- 指定会话 id 且省略 `cwd` 时，自动回到该会话创建时的目录；显式给了不同 `cwd` 则报错；
- 会话由 Kimi 自己落盘（`~/.kimi-code`），**跨进程/重启仍可恢复**；子进程退出前
  先 EOF 宽限，避免 Windows 上立即终止导致会话文件没有从 tmp 改名、下次 resume 失败；
- 这是 **Kimi 侧的记忆复用**，不是 DSH 的 `prepareContinuable`：父代理仍不能
  `send_message` 追问某一次已结束的委派（见「已知限制」）。

会话选择、归属对照和目录/详情逻辑的纯函数测试见 `test/unit.mjs`；完整真机联调需要本地 Kimi Code 登录，见下方「测试」。

## 与 Codex provider 的差异

| | codex | kimi（本包） |
|---|---|---|
| 协议 | Codex app-server | ACP 1 |
| 运行时换模型 | ❌ | ✅ `set_config_option(model)`（provider 级配置） |
| 权限档 | 3 档启动时定 | ✅ 4 档，可运行时切 |
| 权限询问 → 人工 | ❌ 一律自动拒绝 | ✅ `permissionMode: ask` → DSH 审批卡片 |
| 取消 | turn/interrupt | ✅ `session/cancel` notification（结算为 `aborted`） |
| 文件读写归属 | provider 内部 | ✅ 可回环到 DSH（`clientFs`） |
| MCP | 间接 | ✅ 协议原生 `mcpServers` |
| 未登录提示 | 通用失败 | ✅ `-32000 auth_required` → 提示先运行 `kimi` 登录 |

## 安全默认

- 默认 `mode: plan`（Kimi 只做只读规划，不执行工具）；
- 默认 `permissionMode: reject`：Kimi 的授权询问一律回 `cancelled`，
  不会因为子代理而绕过 DSH 的审批；
- 要放开写操作时，显式设 `mode: default`，并把 `permissionMode` 改成 `ask`（推荐）
  或 `allow`。

## 测试

```powershell
npm test                                # 纯函数单元测试（不需要 Kimi 运行）
# 需要本机 Kimi Code CLI 已登录，验证完整 ACP 链路：
node --import ./test/hooks.mjs ./test/run-local.mjs "只回复两个字：你好"
# 指定模式/取消：
$env:KIMI_MODE="yolo"; node --import ./test/hooks.mjs ./test/run-local.mjs "读一下 probe.txt"
$env:KIMI_CANCEL_MS="2500"; node --import ./test/hooks.mjs ./test/run-local.mjs "写篇散文"
```

`test/unit.mjs` 使用 `test/hooks.mjs` 的 stubs 脱离 DSH 宿主运行；`test/hooks.mjs` 把
`@deepseek-ai/dsh-subagent`、`dsh-brand`、`schemastery` 重定向到
`test/stubs/`，因此可以脱离宿主验证 ACP 链路本身。stub 的
`settleRunResult` / `subprocessRunHandle` 语义已与共享包对齐（结果永不 reject、
取消结算 `aborted`、`dispose` 幂等）。`test/run-local.mjs` 用真实 `kimi acp` 进程验证完整
链路；临时目录使用 `test/scratch/`（已被 `.gitignore` 忽略）。

## 已知限制

- **一次性执行（DSH 语义）**：外部 provider（ACP / Codex / Claude Code / DSH SDK）在
  `@deepseek-ai/dsh-subagent` 中定义为「no local child Session，accept no follow-up
  input」，因此本包**无法**实现 `prepareContinuable` 续聊；`send_message` 追问不可用。
  （依据：`dsh-subagent` README「Known Limitations」与 manager 的 `startExternal`。）
  但 Kimi 侧会话可以由模型通过 `session` 参数跨调用复用，见上一节。
- **按次选模型不可用**：`dsh-tool-subagent` 的 `modelSelection` 要求
  `capabilities.agentOptions`，并在每次显式选型时调用 `ctx.llm.resolveCallConfig`
  校验 route；Kimi 模型不是 DSH 的 LLM 路由，且会话缺少
  `subagent/model-selection-policy` 时只能选父代理自己的路由，因此工具 schema
  不开放 `model` 字段。当前只能按 provider 实例固定 `config.model`。
- **权限询问只到「用户提问」层**：`ctx.approval.request` 要求请求发生在
  *父代理打开中的 turn* 内，而 Kimi 的授权询问发生在异步子进程里，因此改用
  `ctx.userQuestions.ask` 呈现审批卡片；它不写入 `approval/asked|decided` 审计事件。
- 未提供终端能力（Kimi 用自带 Bash/Read 工具；其写盘范围不受 DSH 沙箱工具约束，
  但 `cwd` 仍由 DSH 侧校验为可进入目录）。
- `fs/*` 回环直接使用 Node 文件 API，不在 DSH 文件沙箱策略内执行；需要强隔离时
  应同时把 DSH 文件策略调到最小。
- **运行台账已落盘，但不是完整 transcript**：默认写
  `%DSH_HOME%\kimi-subagent\runs.json`（100 条上限、单条文本 100k 字符上限），
  记录的是本插件观察到的委派事实（提示词/答复/工具/用量），不是 Kimi 自己的完整会话日志；
  落盘失败只写 Host 日志，不阻断运行。`persistRuns: false` 可退回纯内存。
- **自带子智能体下拉不可扩展**：DSH 的 `dsh-client-ui-subagent` 把 external 行固定为
  叶子，没有给第三方插件的 Slot；Kimi 的运行状态与历史由本插件自己的页头按钮 /
  侧栏面板呈现。
- **设置页字段需要 volatile**：DSH 的 settings 只投影 `.volatile()` 字段；新增可配置项
  时若忘了标记，设置页不会出现该字段。
- **界面语言跟随 DSH locale**：中文环境显示中文；locale 服务缺失时退回
  `<html lang>` / `navigator.language`，再退回中文。

## 许可证

[MIT](./LICENSE)
