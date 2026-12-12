# Antigravity Codex Swarm (`codex-swarm`)

**简体中文（当前）** | [English](./README.en.md)

> **Google Antigravity** 多代理插件（`v2.8.0`）通过零依赖的 `NativeCodexClient` 直连本机原生 **Codex CLI**，默认优先使用 **Codex 桌面端**内置的 CLI，无需额外安装 Codex SDK 或第二份 CLI。
>
> 内置 **单会话常驻持久化团队（首次建团 / 增量加人双模式零超时行内审批卡）**、**右侧 `aux_pane` Sidecar 对话工作台（零点击自动绑定、`/api/rev` 实时同步、零轮询自动唤醒、四视图看板与折叠式往期/已归档成员区）**、**三层主控防脱离守卫（`PreToolUse` 硬拦截 + 常驻 `rules/codex-swarm.md` + 压缩后单次 `PreInvocation` 提醒）与角色级反噪声护栏**、**严格 Git Worktree 隔离**、**Codex 实时配额监控**，以及 **全局非破坏式定时自动归档系统（默认 `7d` 闲置冻结、历史永久保留不删除）**。

---

## 核心特性

### 1. 右侧内置 Sidecar 对话工作台（`aux_pane`，零点击自动绑定）
- **零点击自动绑定当前对话（`sidecars/codex_swarm_board`）**：
  - 由插件内置 Sidecar（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`）原生承载，通过 `/preload.js` 读取 `window.sidecar.conversationId` 实现 **零点击自动绑定当前对话**，无需手动挑选会话；
  - 支持 **`window.sidecar.ui.toggleConversation`** 跨会话一键跳转与 `toggleAuxPane` 侧栏文件预览；
  - 与 MCP Server 通过共享模块 `src/data-dir.mjs` 统一解析同一份 `plugin_data/codex-swarm` 持久化数据目录，通过白名单受控的 `/api/tool` 进程内 MCP 桥接执行面板操作，并通过短连接 `/api/rev` 修订轮询实时同步状态变更（服务端同时提供受限 SSE `/api/events` 接口，以及**协调器侧零轮询**自动唤醒——Sidecar 仅在存在已布防计划时执行条件式 2s 后台扫描），经磁盘持久化停止信号（`stopRequestedAt`）实现跨进程安全中止；
  - 也可在对话中通过 `[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)` 快捷打开，点击顶部 **`⚙ 设置`** 即可集中管理 Codex 实时配额、全局默认策略 / 本会话策略覆盖与资源回收。
- **四视图零闪烁看板（暗色 / 亮色 WCAG AA `>= 4.5:1` 高对比主题 + 320px/420px 窄栏自适应 + 中英双语）**：
  - **`总览（Overview）`**：目标卡片、任务进度清单、当前任务子代理实时状态与团队网格，底部默认折叠「往期任务与已归档子代理」并支持查看只读摘要与单人手动归档；
  - **`实况流（Live Feed）`**：原生对话气泡流 + 紧凑原始日志双模式切换，完整还原 Codex 命令输出（单条命令输出上限 **8,000 字符**，按 UTF-8 / 码点边界安全首尾截断并显示总字节数，可展开查看 stdout/stderr）、思考过程、正文/GFM 表格（单条 `agent_message` 时间线事件上限 **12,000 字符**，单轮事件归档总负载按 UTF-8 字节受控于 **180 KiB** 预算内），并自动跟随最新消息滚动；切至单个可续聊子代理时底部提供 **`Enter` 发送 / `Shift+Enter` 换行** 的同任务追问输入框（已归档子代理保持只读禁用）；
  - **`子代理（Workers）`**：当前任务成员卡片（完整多轮记录、每轮 `prompt` 与最终答复上限 **40,000 字符**、可点击改动文件列表、卡片级单人停止；点击成员卡片标题栏展开多轮详情，点击「打开独立对话窗口 / 追问」按钮进入单成员实况流），底部默认折叠往期任务与已归档成员列表；
  - **`关系图（Graph）`**：原生 SVG + 10 种动态蜜蜂头像组成的有机星型拓扑，**始终聚焦当前任务子代理**（自动隐藏往期/已归档蜜蜂），支持拖拽与一键重排。

### 2. 单会话常驻团队、按会话独立记忆（`conversations/<cid>.json`）与主控防脱离治理
- **单会话单一常驻团队（默认每轮新任务增派新子代理）**：同一会话仅建立一个持久化团队；后续新任务调用 `codex_plan_create` 自动以 **`add_workers`（团队增量加人）** 模式为本次任务追加全新子代理（默认不复用往期旧子代理，保持上下文与模型/推理等级精准匹配），`codex_worker_send` 仅用于**同一任务内**的返工或追问。
- **按会话独立持久化与防降级校验**：每个对话的规划记录、记忆摘要与独立策略覆盖持久化在 `plugin_data/codex-swarm/conversations/<cid>.json`。若会话覆盖文件损坏或无法读取，规划创建/更新/审批接口将**严格报错拒单**（绝不静默回退到全局 `auto` 模式）。
- **已执行任务过滤与记忆暴露**：
  - 未真正启动的 `0/N` 空草稿不会污染会话记忆与任务轮次切换器（`#conv-plan-select`）；
  - 协调器调用 `codex_list_models({ conversationId })` 即可获取 `effectiveSettings`、`overrideActive` 与 `conversationMemory`（往期目标、改动文件与结论摘要），用于快速衔接上下文并编写高质量交接简报，避免重复踩坑；
- **三层主控防脱离与反噪声护栏（纯底层无 UI 干扰）**：
  - `hooks.json` + `hooks/sync-approval.mjs` 在 `PreToolUse` 硬拦截已激活 Codex Swarm 会话向原生 `invoke_subagent`（放行宿主独占 `browser` / `image-generator`）或原生 `swarm` 逃逸；
  - 常驻规则 `rules/codex-swarm.md` 与 `PreInvocation` 压缩后（`CHECKPOINT`）单次 `[CODEX_SWARM_SESSION_GUARD]` 提醒确保 500k 自动压缩后仍坚守协调器边界；
  - `src/codex-runner.mjs` 按角色自动注入反噪声与最小根因护栏（审计/测试角色坚持 0 缺陷 PASS 优先与 `file:line` 真实路径证据门槛）。
- **会话级策略覆盖与安全重置**：在已绑定的右侧 `aux_pane` 设置页中，可在 **`编辑全局默认`** 与 **`编辑本会话覆盖`** 间随时切换，单独覆盖当前对话的审批模式、选模策略、默认模型/推理等级或候选白名单；切至本会话覆盖标签页时提供带覆盖项数量提示的行内二次确认 **`恢复默认`**。

### 3. 首次建团 / 增量加人双模式零超时行内审批卡片
- **双模式审批与修订流**：`codex_plan_create` 自动区分 **`首次建团`（`create_team`）** 与 **`增量加人`（`add_workers`，展示常驻团队与往期成员上下文条）**，支持实时微调并自动保存：
  - **`✓ 同意并创建团队` / `✓ 同意并加入执行`**：保存全部行内编辑后调用 `codex_plan_approve({ decision: "approve", launch: true })` 在 `< 1s` 内并发启动子代理；启动后审批卡片立即定格为静态完成态（零后台轮询），主对话同步输出原生一键入口 `[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)` 打开右侧实时监控面板；
  - **`拒绝`（展开意见抽屉）**：
    - 留空直接点击 **`确认拒绝并停止任务`**：本地标记 `cancelled` 并静默终止，**零额外轮次、零 Token 浪费**；
    - 填写修改意见并点击 **`按意见修改并重新申请 ↑`**：提交 `decision: "revise"` 并自动将修改意见回传主对话重新生成修订版审批卡片；若宿主消息回传失败，卡片锁定已记录状态并显示 **`重试通知`** 按钮（仅重试通知，绝不重复审批）。
- **乐观并发保护与原子锁**：`codex_plan_update` 与 `codex_plan_approve` 共享单计划文件锁（`withPlanLock`）并校验 `expectedUpdatedAt`（冲突时返回 `PLAN_REVISION_CONFLICT`）；发起拒绝/修订时立即取消并作废在途自动保存请求，防止迟到的保存响应误将已拒绝卡片翻回待审批态。

### 4. 直连原生 Codex CLI 与严格 Git Worktree 隔离
- **CLI 选择**默认始终优先使用 Codex 桌面端内置的 CLI。Windows Store 自动更新导致安装路径变化时，插件会自动刷新路径缓存，后续调用切换到新版本。未安装桌面端时，插件自动回退到系统 `PATH` 中的 `codex`。
- **设置页的 Codex 状态卡**显示生效的 CLI 版本和来源（Codex 桌面端、环境变量覆盖或系统 PATH）。悬停在版本标签上可查看可执行文件路径。若 CLI 版本落后于本地模型目录版本，状态卡会列出两个版本，并提示更新或重启 Codex 桌面端，以免部分新模型不可用。
- **`NativeCodexClient`** 直接运行本机 `codex`（Windows 上为 `codex.exe`），透传每个成员的 `model`、`modelReasoningEffort`、`sandboxMode`、`workingDirectory`、`approvalPolicy: "never"` 与非默认 `service_tier`。
- **严格 Git Worktree 隔离（绝不静默回退污染主仓）**：
  - `workspace: "inherit"`（只读调研/代码审查）直接在 `cwd` 运行；
  - `workspace: "share"` / `"branch"`（需要修改文件的 Author）在 Git 仓库中创建独立工作树（`codex-swarm/<planShort>-<workerName>`）并记录 `worktreePath` 与 `branch`；
  - **严格失败保护**：当显式请求 `share` / `branch` 隔离但 Git Worktree 创建失败时（例如 Git `safe.directory` 属主校验失败、仓库尚无初始提交、或显式传入的 `cwd` 目录不存在触发 `WORKING_DIRECTORY_MISSING`），引擎**直接拒绝执行并透传原始 Git 错误信息**，绝不静默回退到主仓库直接改文件。
- **多实例租约自愈与跨进程即时中止**：每个运行中 Worker 维护 `AbortController` 与磁盘租约心跳；`codex_swarm_wait` 检测到已退出进程的过期租约时自动安全收敛为 `interrupted`；从右侧 Sidecar 面板发起停止时可跨进程精准触发持有方中止。

### 5. 全局非破坏式定时自动归档系统（默认 `7d` 闲置冻结 + 永久保留历史 + 脏树保护）
- **定时自动归档（不删除真实历史）**：设置页底部默认折叠 **`定时自动归档`** 卡片（全局生效，支持 **`1h` / `4h` / `24h` / `7 天（默认）`** 闲置归档时长，配合冷启动补扫 + 每 15 分钟巡检）。到期或手动归档（含单子代理 `app_archive_worker`）仅释放本插件登记的 Codex 会话与干净/已合并 Worktree、裁剪冗余命令输出并标记为冻结归档态（`archivedAt` / `memoryState: "archived"`），**永久保留所有已执行任务与子代理历史摘要，绝不删除**。
- **严防误删铁律**：
  - **严禁扫描 `~/.codex/sessions`**：仅对台账登记的合法 UUID `threadId` 串行执行原生 `codex delete --force <UUID>`；
  - **归档/续跑互斥锁**：归档任何会话或 Worktree 前均获取每 Worker 租约文件锁并重读磁盘状态，确保绝不触碰运行中、停止中或刚被续跑唤醒的任务；同时 `claimWorkerLease` 严格拦截对已归档子代理的误续聊；
  - **过期未启动 0-worker 空草稿收敛**：自动收敛超过 TTL 且无任何执行记录的废弃空草稿，同时保护最近 15 分钟内待审批草稿与当前活跃任务；
  - **脏 Worktree 安全保护与参数互斥校验**：默认跳过含未提交改动或未合并提交的 Worktree（`reclaimSkipDirtyWorktrees: true`）；仅在明确二次确认后通过 `dirtyWorktreesOnly: true` + `confirmedDirtyTargets` 清理指定未合并工作树，并拒绝冲突的 `dirtyWorktreesOnly: true` + `forceAllFinished: true` 组合（返回 `CONFLICTING_RECLAIM_FLAGS`）。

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

> 另提供 `codex_get_settings` / `codex_set_settings`（支持 `scope: "global" | "conversation"` 及 `resetConversationOverrides: true`）、`codex_plan_update`（行内编辑实时保存）以及面板内部工具（`app_get_dashboard_state` / `app_get_plan_status` / `app_refresh_codex_status` / `app_archive_worker`）。

---

## 环境要求

- **Google Antigravity**（支持 Plugins、MCP Apps 与 Plugin Sidecars）
- **Node.js** `>= 20`（推荐 `v22+` / `v24+`）
- 已登录 **Codex 桌面端**，或已在系统 `PATH` 中安装 **Codex CLI** 并执行 `codex login`。本机应有有效凭据和 `~/.codex/models_cache.json`。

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
   - 在 **`编辑全局默认`** 与 **`编辑本会话覆盖`** 间按需切换，调整 **启动审批**（`人工确认 / 自动放行`）、**选模策略**（`统一模型 / Agent 自主`）、模型与单模型推理等级、中英文界面（`EN / ZH`），需要时可展开底部 **`定时自动归档`** 调整闲置归档时长（`1h / 4h / 24h / 7d（默认）`）。
2. **在对话中直接调用 `/codex-swarm`（人工确认模式，默认）**：
   ```text
   /codex-swarm 重构认证模块并补充集成测试
   ```
   主对话会立即渲染实时自动保存的行内成员审批卡片（首次建团或向当前常驻团队增量加人）：直接微调模型/推理等级/隔离模式/任务简报，点击 **`✓ 同意并创建团队`** / **`✓ 同意并加入执行`** 一键并发启动，或点击 **`拒绝`** 填写修改意见让协调器重新调整方案。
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
├── hooks.json                             # SessionStart / PreToolUse / PreInvocation / PostToolUse 会话守卫与同步 Hook
├── hooks/sync-approval.mjs                # 活跃会话跟踪、PreToolUse 防脱离硬拦截、压缩后单次提醒与审批同步
├── rules/codex-swarm.md                   # 常驻主控边界规则（500k 压缩后仍有效，仅作用于已激活团队会话）
├── sidecars/codex_swarm_board/
│   ├── sidecar.json                       # 右侧 aux_pane 内置 Sidecar 清单（SIDECAR_UI_ENTRYPOINT_AUX_PANE）
│   └── main.mjs                           # Sidecar HTTP 服务、/api/rev 修订同步、自动唤醒、受限 SSE /api/events 与 /api/tool 桥接
├── skills/codex-swarm/SKILL.md            # /codex-swarm 协调器直连与行内审批规范
├── src/
│   ├── data-dir.mjs                       # MCP / Sidecar / Hook 共享 plugin_data 目录唯一解析模块
│   ├── models.mjs                         # models_cache.json 最新到最旧单分组解析与容错校验
│   ├── router.mjs                         # global_fixed / agent_auto 白名单、推理等级锁与默认 7d 归档策略
│   ├── store.mjs                          # PID 感知锁与心跳续期、故障关闭持久化、独立记忆/覆盖与计划/Worker 锁
│   ├── codex-binary.mjs                   # 优先定位桌面端 CLI，自动刷新路径缓存并支持系统 PATH 回退
│   ├── codex-exec-client.mjs              # 零依赖 NativeCodexClient，直连本机 Codex CLI
│   ├── codex-runner.mjs                   # 成员执行、严格 Git Worktree、UTF-8 归档预算与跨进程中止
│   ├── codex-status.mjs                   # CLI 来源与版本滞后告警、Codex 账号、5h/7d 与 extraLimits 配额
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
│   └── sync-plugin.mjs                    # 基于 os.tmpdir() 的原子暂存同步、SHA-256/语法预检与托管清单清理脚本
└── tests/                                 # 后端并发/隔离/Sidecar 与真 Chrome 视觉/对比度/溢出 E2E 回归套件
```

---

## License

[MIT](./LICENSE)
