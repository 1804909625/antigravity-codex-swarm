# Antigravity Codex Swarm (`codex-swarm`)

**简体中文（当前）** | [English](./README.en.md)

> 极简、纯直连的 **Google Antigravity** 多代理插件（`v2.8.0`）：直接基于 OpenAI 官方开源的 **`@openai/codex-sdk`** 驱动本机官方 Rust `codex` 二进制并发执行多代理任务（**零原生 Swarm 桥接层、零 Gemini 传话壳**）。内置 **右侧 `aux_pane` Sidecar 对话工作台（零点击自动绑定当前对话，含 `/api/rev` 短轮询实时同步、零轮询子代理状态变更自动唤醒、四视图实时看板、完整 Codex 执行时间线、配额监控与设置中心）**、**按会话独立记忆与策略覆盖**、**零超时行内审批与修订卡片（`✓ 同意并启动` / `拒绝（附修改意见）`）**、**严格 Git Worktree 隔离防误改保护**、**Codex 账户与实时配额监控**，以及 **归档优先（默认 `7d` 保留、设置页默认折叠防误点）的工作树与历史清理系统**。

---

## 核心特性

### 1. 右侧内置 Sidecar 对话工作台（`aux_pane`，零点击自动绑定）
- **零点击自动绑定当前对话（`sidecars/codex_swarm_board`）**：
  - 由插件内置 Sidecar（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`）原生承载，通过 `/preload.js` 读取 `window.sidecar.conversationId` 实现 **零点击自动绑定当前对话**，无需手动挑选会话；
  - 支持 **`window.sidecar.ui.toggleConversation`** 跨会话一键跳转与 `toggleAuxPane` 侧栏文件预览；
  - 与 MCP Server 通过共享模块 `src/data-dir.mjs` 统一解析同一份 `plugin_data/codex-swarm` 持久化数据目录，通过白名单受控的 `/api/tool` 进程内 MCP 桥接执行面板操作，并通过短连接 `/api/rev` 修订轮询实时同步状态变更（服务端同时提供受限 SSE `/api/events` 接口，以及**协调器侧零轮询**自动唤醒——Sidecar 仅在存在已布防计划时执行条件式 2s 后台扫描），经磁盘持久化停止信号（`stopRequestedAt`）实现跨进程安全中止；
  - 也可在对话中通过 `[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)` 快捷打开，点击顶部 **`⚙ 设置`** 即可集中管理 Codex 实时配额、全局默认策略 / 本会话策略覆盖与资源回收。
- **四视图零闪烁看板（暗色 / 亮色 WCAG AA `>= 4.5:1` 高对比主题 + 320px/420px 窄栏自适应 + 中英双语）**：
  - **`总览（Overview）`**：目标卡片、任务进度清单、子代理真实运行状态胶囊与团队网格，点击直达对应子代理；
  - **`实况流（Live Feed）`**：原生对话气泡流 + 紧凑原始日志双模式切换，完整还原 Codex 命令输出（单条命令输出上限 **8,000 字符**，按 UTF-8 / 码点边界安全首尾截断并显示总字节数，可展开查看 stdout/stderr）、思考过程、正文/GFM 表格（单条 `agent_message` 时间线事件上限 **12,000 字符**，单轮事件归档总负载按 UTF-8 字节受控于 **180 KiB** 预算内），并自动跟随最新消息滚动；切至单个子代理时底部提供 **`Enter` 发送 / `Shift+Enter` 换行** 的快捷追问输入框（调用 `codex_worker_send` 续接官方 `resumeThread()`）；
  - **`子代理（Workers）`**：完整多轮对话记录（每轮 `prompt` 与最终答复 `response` 上限 **40,000 字符**）、可点击改动文件列表、卡片级单人停止按钮；点击成员卡片标题栏展开多轮详情，点击「打开独立对话窗口 / 追问」按钮进入单成员实况流继续追问；
  - **`关系图（Graph）`**：原生 SVG + 10 种动态蜜蜂头像组成的有机星型拓扑，支持拖拽与一键重排，悬浮/聚焦提示框自动钳制在画布边界内不裁切。

### 2. 按会话独立记忆（`conversations/<cid>.json`）与会话级策略覆盖
- **按会话独立持久化与防降级校验**：每个对话的规划记录、记忆摘要与独立策略覆盖持久化在 `plugin_data/codex-swarm/conversations/<cid>.json`。若会话覆盖文件损坏或无法读取，规划创建/更新/审批接口将**严格报错拒单**（绝不静默回退到全局 `auto` 模式）。
- **已执行轮次过滤与记忆状态徽标**：
  - 未真正启动的 `0/N` 空草稿（如未执行的 `awaiting_approval` / `cancelled` / `revision_requested`）不会污染会话记忆与轮次下拉切换器（`#conv-plan-select`），轮次编号仅统计真正执行过的任务；
  - 每个已执行轮次自动标注 **`可续聊`（Resumable）**（存在有效 `threadId` 且工作目录/Worktree 完好）或 **`已归档`（Archived）**（会话已回收或目录已移除）。
- **跨轮次记忆自动暴露**：协调器首轮调用 `codex_list_models({ conversationId })` 即可同时获取该会话的 `effectiveSettings`、`overrideActive` 与 `conversationMemory`（历史目标、改动文件、子代理摘要与 `resumable` 状态），支持直接用 `codex_worker_send` 续跑已有子代理线程，避免重复只读探索。
- **会话级策略覆盖与安全重置**：在已绑定的右侧 `aux_pane` 设置页中，可在 **`编辑全局默认`** 与 **`编辑本会话覆盖`** 间随时切换，单独覆盖当前对话的审批模式、选模策略、默认模型/推理等级或候选白名单；切至本会话覆盖标签页时提供带覆盖项数量提示的行内二次确认 **`恢复默认`**。

### 3. 零超时行内审批与修订卡片（彻底取代 `ask_question`）
- **内置一键审批与修订流**：`codex_plan_create` 直接在对话中渲染实时自动保存的行内成员清单卡片（支持随时微调子代理名称、模型、推理等级、工作区隔离模式与任务说明），底部内置原生操作区，**完全无需 `ask_question`、无等待超时**：
  - **`✓ 同意并启动`**：自动刷新并保存全部行内编辑，调用 `codex_plan_approve({ decision: "approve", launch: true })` 在 `< 1s` 内并发启动所有 Codex Worker 并唤醒主对话；
  - **`拒绝`（展开意见抽屉）**：
    - 留空直接点击 **`确认拒绝并停止任务`**：本地标记 `cancelled` 并静默终止，**零额外轮次、零 Token 浪费**；
    - 填写修改意见并点击 **`按意见修改并重新申请 ↑`**：提交 `decision: "revise"` 并自动将修改意见回传主对话重新生成修订版审批卡片；若宿主消息回传失败，卡片锁定已记录状态并显示 **`重试通知`** 按钮（仅重试通知，绝不重复审批）。
- **乐观并发保护与原子锁**：`codex_plan_update` 与 `codex_plan_approve` 共享单计划文件锁（`withPlanLock`）并校验 `expectedUpdatedAt`（冲突时返回 `PLAN_REVISION_CONFLICT`）；发起拒绝/修订时立即取消并作废在途自动保存请求，防止迟到的保存响应误将已拒绝卡片翻回待审批态。

### 4. 纯直连 `@openai/codex-sdk` 引擎与严格 Git Worktree 隔离
- **官方直连**：直接通过 `@openai/codex-sdk` 调用本机原生 Rust `codex` 二进制（Windows 自动直连 `codex.exe`），精确透传 `model`、`modelReasoningEffort`、`sandboxMode`、`workingDirectory`、`approvalPolicy: "never"` 与非默认 `service_tier`。
- **严格 Git Worktree 隔离（绝不静默回退污染主仓）**：
  - `workspace: "inherit"`（只读调研/代码审查）直接在 `cwd` 运行；
  - `workspace: "share"` / `"branch"`（需要修改文件的 Author）在 Git 仓库中创建独立工作树（`codex-swarm/<planShort>-<workerName>`）并记录 `worktreePath` 与 `branch`；
  - **严格失败保护**：当显式请求 `share` / `branch` 隔离但 Git Worktree 创建失败时（例如 Git `safe.directory` 属主校验失败、仓库尚无初始提交、或显式传入的 `cwd` 目录不存在触发 `WORKING_DIRECTORY_MISSING`），引擎**直接拒绝执行并透传原始 Git 错误信息**，绝不静默回退到主仓库直接改文件。
- **多实例租约自愈与跨进程即时中止**：每个运行中 Worker 维护 `AbortController` 与磁盘租约心跳；`codex_swarm_wait` 检测到已退出进程的过期租约时自动安全收敛为 `interrupted`；从右侧 Sidecar 面板发起停止时可跨进程精准触发持有方中止。

### 5. 归档优先与防误点资源清理系统（默认 `7d` 保留 + 默认折叠高级抽屉 + 脏树保护）
- **归档优先保留时长**：支持 **`1 小时` / `4 小时` / `24 小时` / `7 天（默认）`**（`1h / 4h / 24h / 168h`），设置页底部默认折叠在 **`高级 · 历史归档与工作树清理`** 抽屉内（仅在存在未合并脏工作树时于标题栏提醒，防止误点清空），配合冷启动 3 秒补扫 + 每 15 分钟低频巡检。
- **严防误删铁律**：
  - **严禁扫描 `~/.codex/sessions`**：仅对台账登记的合法 UUID `threadId` 串行执行原生 `codex delete --force <UUID>`；
  - **回收/续跑互斥锁**：删除任何会话、Worktree 或历史计划前均获取每 Worker 租约文件锁并重读磁盘状态，确保绝不误删正在运行、停止中或刚被续跑唤醒的任务；
  - **过期未启动空草稿清理**：自动清理超过 TTL 的 `0/N` 未启动历史草稿，同时保护最近 15 分钟内刚创建的待审批草稿及 `protectPlanId`；
  - **脏 Worktree 安全保护与参数互斥校验**：默认跳过含未提交改动或未合并提交的 Worktree（`reclaimSkipDirtyWorktrees: true`）；支持专项强清脏树（`dirtyWorktreesOnly: true`，面板内需二次确认），并明确拒绝冲突的 `dirtyWorktreesOnly: true` + `forceAllFinished: true` 组合（返回 `CONFLICTING_RECLAIM_FLAGS`）。

---

## 核心 MCP 工具集（9 个核心工具 `eager: true` 零 schema 延迟）

| 工具名 | 作用 |
| :--- | :--- |
| `codex_list_models` | 读取本地最新到最旧 Codex 模型目录、会话有效策略（`effectiveSettings`）及跨轮次 `conversationMemory` |
| `codex_plan_create` | 创建会话隔离的子代理计划并渲染零超时行内审批与修订卡片 |
| `codex_plan_approve` | 原子锁定并校验 `expectedUpdatedAt` 审批/修订/取消计划；支持 `launch: true` 一步启动 |
| `codex_swarm_run` | 校验审批门禁、严格分配 Git Worktree 并并发启动全部 Codex Worker（`< 1s` 返回） |
| `codex_swarm_wait` | 混合等待（上限 45s）：同进程本地 Worker 采用事件驱动（`EventEmitter`）完成即刻唤醒；跨进程 Worker 采用 250ms 轻量短轮询监控磁盘状态与死进程过期租约恢复 |
| `codex_worker_send` | 调用官方 `resumeThread(threadId)` 向可续聊 Worker 追发多轮指令（面板与主对话均可用） |
| `codex_worker_stop` | 通过 `AbortController` 与跨进程 `stopRequestedAt` 信号立即中止单个或全部 Worker，支持 `cleanupWorktree: true` |
| `codex_worker_status` | 查询指定会话/计划的实时状态、活动、真实 `threadId`、Token、分支与改动文件 |
| `codex_reclaim_resources` | 主动回收已结束的 Codex 会话、干净 Worktree、过期未启动草稿，或按 `dirtyWorktreesOnly: true` 专项强清脏树 |

> 另提供 `codex_get_settings` / `codex_set_settings`（支持 `scope: "global" | "conversation"` 及 `resetConversationOverrides: true`）、`codex_plan_update`（行内编辑实时保存）以及面板内部只读刷新工具（`app_get_dashboard_state` / `app_get_plan_status` / `app_refresh_codex_status`）。

---

## 环境要求

- **Google Antigravity**（支持 Plugins、MCP Apps 与 Plugin Sidecars）
- **Node.js** `>= 20`（推荐 `v22+` / `v24+`）
- **OpenAI Codex CLI** 已登录（`codex login`，本机存在 `~/.codex/models_cache.json` 与有效凭据）

---

## 安装、升级同步与验证

### 首次安装

**Windows (PowerShell 5.1+):**
```powershell
git clone https://github.com/1804909625/antigravity-codex-swarm.git "$env:USERPROFILE\.gemini\config\plugins\codex-swarm"
Set-Location "$env:USERPROFILE\.gemini\config\plugins\codex-swarm"
npm.cmd install --omit=dev
```

**macOS / Linux:**
```bash
git clone https://github.com/1804909625/antigravity-codex-swarm.git ~/.gemini/config/plugins/codex-swarm
cd ~/.gemini/config/plugins/codex-swarm
npm install --omit=dev
```

### 本地开发构建、原子同步升级与校验

仓库已包含预构建单文件 UI（`ui/app.html`、`ui/approval-card.html`）。如果你需要从源码开发、修改或升级同步（包括 `ui-src/`、`src/`、`sidecars/`），请务必使用**独立的本地开发克隆目录**（例如 `D:\dev\antigravity-codex-swarm` 或 `~/dev/antigravity-codex-swarm`，不要直接与已安装插件目录重叠或互相嵌套），然后通过内置的原子分阶段同步脚本 `scripts/sync-plugin.mjs` 完成同步：

- `scripts/sync-plugin.mjs` 会先在系统临时目录 `os.tmpdir()`（刻意独立于 `~/.gemini/config/plugins/` 之外，避免触发宿主插件监听误发现）完成复制、100% SHA-256 校验以及所有 `.mjs` / `.js` 文件的 `node --check` 语法检查；**任意检查失败都不会触碰目标安装目录**；
- 同步完成后会基于 `.codex-swarm-manifest.json` 自动清理已移除的旧托管文件与空子目录，并始终保留目标目录中的 `node_modules/`、跳过 `.git/`。

**Windows (PowerShell 5.1+):**
```powershell
# 在独立开发克隆目录执行（不要在 ~/.gemini/config/plugins/codex-swarm 内直接同步自身）
# 1. 重新打包单文件 UI（需要已安装 devDependencies）
npm.cmd run build:ui
if ($LASTEXITCODE -ne 0) { throw "build:ui failed" }

# 2. 预演查看变更（可选）
node scripts/sync-plugin.mjs --dry-run

# 3. 原子分阶段同步到 Antigravity 已安装插件目录并自动执行 SHA-256 与语法校验
node scripts/sync-plugin.mjs
if ($LASTEXITCODE -ne 0) { throw "sync-plugin failed" }

# 4. 核对已安装版本号（应均为 2.8.0）
$dst = "$env:USERPROFILE\.gemini\config\plugins\codex-swarm"
(Get-Content (Join-Path $dst 'plugin.json')  -Raw | ConvertFrom-Json).version
(Get-Content (Join-Path $dst 'package.json') -Raw | ConvertFrom-Json).version
```

**macOS / Linux:**
```bash
# 在独立开发克隆目录执行
npm run build:ui
node scripts/sync-plugin.mjs --target ~/.gemini/config/plugins/codex-swarm
```

> **重载生效**：首次安装或升级同步（特别是更新了 MCP Server 或 `sidecars/codex_swarm_board`）后，请在 Antigravity 中执行 **Reload Window** 或重启 Antigravity，使新版本插件、Sidecar 与 MCP 工具立即生效。

---

## 日常使用

1. **在右侧面板的「⚙ 设置」中配置全局默认策略与监控配额**：
   - 从 Antigravity 右侧辅助栏打开 **`Codex Swarm`**，点击顶栏配额胶囊或 **`⚙ 设置`** 查看 Codex 账号套餐、5h/7d 与模型专属剩余配额；
   - 在 **`编辑全局默认`** 与 **`编辑本会话覆盖`** 间按需切换，调整 **启动审批**（`人工确认 / 自动放行`）、**选模策略**（`统一模型 / Agent 自主`）、模型与单模型推理等级、中英文界面（`EN / ZH`），需要时可展开底部 **`高级 · 历史归档与工作树清理`** 调整保留期（`1h / 4h / 24h / 7d（默认）`）。
2. **在对话中直接调用 `/codex-swarm`（人工确认模式，默认）**：
   ```text
   /codex-swarm 重构认证模块并补充集成测试
   ```
   主对话会立即渲染实时自动保存的行内成员审批卡片：直接微调模型/推理等级/隔离模式/任务简报，点击 **`✓ 同意并启动`** 一键并发启动，或点击 **`拒绝`** 填写修改意见让协调器重新调整方案。
3. **在右侧 Sidecar 面板零点击监控、追问与设置会话级覆盖**：
   - 打开右侧辅助栏 **`Codex Swarm`**，面板会自动绑定当前对话：在 `总览 / 实况流 / 子代理 / 关系图` 中实时查看执行进度，在历史已执行轮次间自由切换（查看 **`可续聊` / `已归档`** 状态），点击子代理进入单成员 `实况流` 底部直接按 `Enter` 追问（`Shift+Enter` 换行），或在 `设置` 中为当前对话单独配置会话级策略覆盖。
4. **自动放行模式**：
   ```text
   /codex-swarm --auto 并行修复 parser 和 formatter 的边界 bug 并交叉审查
   ```

---

## 项目结构

```text
antigravity-codex-swarm/
├── plugin.json                            # Antigravity 插件清单（v2.8.0）
├── mcp_config.json                        # stdio MCP Server 注册配置（9 个核心工具 eager 加载）
├── hooks.json                             # SessionStart / PreInvocation / PostToolUse 轻量活跃会话跟踪 Hook
├── hooks/sync-approval.mjs                # 记录 last-active-conversation.json 及全量反向流式审批同步
├── sidecars/codex_swarm_board/
│   ├── sidecar.json                       # 右侧 aux_pane 内置 Sidecar 清单（SIDECAR_UI_ENTRYPOINT_AUX_PANE）
│   └── main.mjs                           # Sidecar HTTP 服务、/api/rev 修订同步、自动唤醒、受限 SSE /api/events 与 /api/tool 桥接
├── skills/codex-swarm/SKILL.md            # /codex-swarm 协调器直连与行内审批规范
├── src/
│   ├── data-dir.mjs                       # MCP / Sidecar / Hook 共享 plugin_data 目录唯一解析模块
│   ├── models.mjs                         # models_cache.json 最新到最旧单分组解析与容错校验
│   ├── router.mjs                         # global_fixed / agent_auto 白名单、推理等级锁与默认 7d 归档策略
│   ├── store.mjs                          # PID 感知锁与心跳续期、故障关闭持久化、独立记忆/覆盖与计划/Worker 锁
│   ├── codex-runner.mjs                   # @openai/codex-sdk 直连执行器、严格 Git Worktree、UTF-8 归档预算与跨进程中止
│   ├── codex-status.mjs                   # 本机 Codex 账号、5h/7d 与 extraLimits 配额状态服务
│   ├── reclaimer.mjs                      # 防呆资源清理器（锁内重算 TTL、默认 7d 归档保留、过期空草稿/0-worker 收敛与脏树保护）
│   └── server.mjs                         # MCP Server、工具集与行内审批卡片 MCP App 资源注册
├── ui-src/
│   ├── i18n.js                            # zh-CN / en 100% 对齐双语词典
│   ├── tokens.css                         # Dala 暗色/亮色 WCAG AA 样式与 320px/420px 窄栏响应式布局
│   ├── bee-avatars.js                     # 10 种动态蜜蜂头像与蜂王标志 SVG
│   ├── feed-utils.js                      # 对话轮次聚合、实况活动清洗与紧凑日志构造
│   ├── shared.js                          # 共享模型选择与行内审批成员编辑器
│   ├── app.js                             # 右侧 Sidecar 增量 DOM 工作台（零点击自动绑定 + /api/rev 同步 + 四视图 + 设置中心）
│   └── approval-card.js                   # 零超时行内审批/修订卡片（expectedUpdatedAt 保护 + 重试通知）
├── ui/                                    # esbuild 预构建单文件自包含 HTML 产物（严格 CSP 兼容）
├── scripts/
│   ├── build-ui.mjs                       # esbuild 单文件打包脚本
│   └── sync-plugin.mjs                    # 同卷原子暂存同步、SHA-256/语法预检与托管清单清理脚本
└── tests/                                 # 后端并发/隔离/Sidecar 与真 Chrome 视觉/对比度/溢出 E2E 回归套件
```

---

## License

[MIT](./LICENSE)
