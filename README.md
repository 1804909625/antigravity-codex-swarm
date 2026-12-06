# Antigravity Codex Swarm (`codex-swarm`)

**简体中文（当前）** | [English](./README.en.md)

> 极简、纯直连的 **Google Antigravity** 多代理插件（`v2.2.0`）：直接基于 OpenAI 官方开源的 **`@openai/codex-sdk`** 驱动本机官方 Rust `codex` 二进制并发执行多代理任务（**零原生 Swarm 桥接层、零 Gemini 传话壳**），并提供 **左侧主边栏全局入口 + 右侧辅助栏双入口**、**四视图实时可视化看板（总览 / 实况流 / 子代理 / 关系图）**、**面板内多轮对话围观与 `Ctrl+Enter` 快捷追问**、**防呆的定时 + 一键主动资源回收**，以及 **单分组最新到最旧本地 Codex 模型目录** 与 **双正交策略锁**。

---

## 核心特性

### 1. 纯官方 `@openai/codex-sdk` 直连多代理引擎 + 标准 Git Worktree 隔离
- **彻底告别原生桥接与传话壳**：直接调用官方 `new Codex({ config })` / `startThread()` / `resumeThread(threadId)` / `runStreamed(prompt, { signal })` 驱动本机原生 Rust `codex` 二进制（Windows 自动直连 `codex.exe`），精确透传每个子代理的 `model`、`modelReasoningEffort`、`sandboxMode`、`workingDirectory`、`approvalPolicy: "never"` 与非默认 `service_tier`。
- **标准 Git Worktree 隔离**：
  - `workspace: "inherit"`（只读调研/审查）直接在 `cwd` 运行；
  - `workspace: "share"` / `"branch"`（需要修改文件的 Author）在 Git 仓库下自动分配独立工作树（`codex-swarm/<planShort>-<workerName>`），持久化 `worktreePath` 与 `branch` 供主对话 diff / 合并 / 清理；非 Git 目录安全回退为 `cwd`。
- **即时中止与重启自愈**：每个运行中 Worker 绑定独立 `AbortController` 支持毫秒级中止（零僵尸 `codex.exe` 残留）；服务重启时自动将磁盘遗留的 `running` 状态修正为 `interrupted`，防止界面假死；对原版 `/swarm` 保持 100% 零侵入。

### 2. 双入口 + 四视图可视化监控看板 + 面板内多轮追问
- **双入口设计（左侧主边栏 `global` + 右侧对话 `aux_pane`）**：
  - **左侧主边栏一级全局入口（`global`）**：宽屏全页展示，顶部内置 **最近 10 次任务下拉切换栏**，随时回放历史与监控任意任务；
  - **右侧辅助栏（`aux_pane`）**：在具体对话中严格按 `conversationId` 隔离，绝不跨会话串话。
- **顶部实时状态栏**：展示任务标题、右上角呼吸态 **`● Live`** 绿点（完成后转为静态）、总体完成进度条、总耗时、总 Token 消耗汇总以及运行中一键「全部停止」。
- **四视图零闪烁切换（增量 DOM 更新，支持中英双语）**：
  - **`总览（Overview）`**：顶部 `GOAL` 目标卡片 + 自适应响应式子代理进度卡片，一眼掌握全局；点击卡片直达对应子代理详情；
  - **`实况流（Feed）`**：将所有子代理的流式事件合并为统一全局时间线，配彩色 `@workerName` 标签，支持按成员筛选与「最新优先 ↓ / 时间正序 ↑」切换；
  - **`子代理（Workers）`**：展示每个子代理完整的多轮对话时间线（每轮完整 `prompt` 指令与 `response` 回复，单轮安全截断上限 12,000 字符）、改动文件列表（点击优先调用 Antigravity 官方 `com.google.antigravity/toggle-aux-pane` 在侧栏打开文件，不支持或在 `global` 视图时自动优雅降级为复制路径）、完整事件日志，以及底部的 **`Ctrl+Enter` 快捷追问输入框**（直接唤醒官方 `resumeThread()`）；
  - **`关系图（Graph）`**：纯原生 SVG 绘制的 `Coordinator → @workerName` 星型拓扑图（零第三方图库），实时以动态流光虚线/绿线/红线/灰线呈现任务状态，点击节点直接跳至详情。

### 3. 防呆的「定时回收 + 一键主动回收」系统（主页「历史与回收」功能区）
- **严防误删铁律**：
  - **严禁扫描 `~/.codex/sessions`**：仅对插件台账登记过的合法 UUID `threadId` 串行调用原生 `codex delete --force <UUID>`（单条 10s 超时、重复或已删会话幂等成功）；
  - **绝不误杀运行中任务**：自动跳过所有 `status === 'running'` 或内存中活跃的 Worker；
  - **脏 Worktree 安全保护**：删除前检查 `git -C <worktreePath> status --porcelain`，默认跳过含未提交改动的 Worktree（照常回收其 Codex 会话），清理后自动执行 `git worktree prune`；清理过期历史计划时同步维护 `conversation-index.json` 防止悬空指针。
- **三点幂等触发**：冷启动延迟 3 秒补扫 + 运行期每 15 分钟低频扫尾（`.unref()` 不阻塞退出，带内存互斥锁）+ 手动 MCP 工具 `codex_reclaim_resources` 一键立即回收。
- **主页「历史与回收」卡片**：实时显示待回收 Codex 会话数、待清理 Worktree 数、未合并脏 Worktree 警示及上次回收时间；支持开关 `自动定时回收`、切换保留时长（`1 小时 / 24 小时 / 7 天`）、勾选保护脏 Worktree，并提供 **`一键立即回收`** 按钮与（仅存在脏 Worktree 时出现的）二次确认强清警示按钮。

### 4. 单分组模型目录、双正交策略锁与秒级审批流
- **单分组最新到最旧模型列表**：直接读取 `~/.codex/models_cache.json`（复用本机 Codex 登录态，零额外 API Key），按 **主版本降序 → 次版本降序 → 官方 `priority` 升序 → `slug` 升序** 排列，隐藏/专用模型收纳在底部默认折叠栏。
- **双正交策略开关 + 单模型推理等级硬锁定**：
  - **启动审批**：`人工确认（默认）` / `自动放行`
  - **选模策略**：`全局统一（默认，单选）` / `Agent 自主（多选白名单候选池）`，两种模式独立持久化互不覆盖；
  - 无论在 `全局统一` 还是 `Agent 自主`（已勾选模型）下，均可固定具体推理等级（`low`–`ultra`，服务端硬锁定）或设为 **`按难度自动`**（`auto`，绝不透传给底层 `codex`）；审批卡片内手动微调始终优先。
- **秒级审批联动**：首轮预检仅需 1 次 `codex_list_models`，随后同步呈现任务进度条、实时自动保存的审批卡片与无限等待 `ask_question`；`hooks/sync-approval.mjs` 代码级毫秒同步审批状态，卡片 < 0.6s 原地翻绿锁定只读。

---

## 核心 MCP 工具集（`eager: true` 零 schema 延迟）

| 工具名 | 作用 |
| :--- | :--- |
| `open_codex_swarm_panel` | 打开/绑定右侧 `aux_pane` 或左侧主边栏 `global` 全局看板 |
| `codex_list_models` | 读取本地单分组 Codex 模型目录、当前设置及 `Agent 自主` 白名单/档位约束 |
| `codex_plan_create` | 创建会话隔离的子代理计划并渲染行内实时自动保存审批卡片 |
| `codex_plan_approve` | 幂等审批/取消计划；支持 `launch: true` 一步审批并启动 |
| `codex_swarm_run` | 校验审批通过后分配 Git Worktree 并并发后台启动全部 Codex Worker（< 1s 返回） |
| `codex_swarm_wait` | 内存事件驱动等待（零轮询，上限 45s），任一 Worker 结束即刻提前返回完整汇总 |
| `codex_worker_send` | 调用官方 `resumeThread(threadId)` 向指定 Worker 追发多轮指令（面板前端与主对话均可用） |
| `codex_worker_stop` | 通过 `AbortController` 立即中止单个或全部 Worker，支持 `cleanupWorktree: true` 一键清工作树 |
| `codex_worker_status` | 查询指定会话/计划的实时状态、活动、真实 `threadId`、Token、分支与改动文件 |
| `codex_reclaim_resources` | 主动回收已结束的 Codex 会话、干净 Worktree 与过期历史（支持 `forceAllFinished` / `forceDirtyWorktrees`） |

---

## 环境要求

- **Google Antigravity**（支持 Plugins & MCP Apps）
- **Node.js** `>= 20`（推荐 `v22+` / `v24+`）
- **OpenAI Codex CLI** 已登录（`codex login`，本机存在 `~/.codex/models_cache.json` 与有效凭据）

---

## 安装方式

**Windows (PowerShell):**
```powershell
git clone https://github.com/1804909625/antigravity-codex-swarm.git "$env:USERPROFILE\.gemini\config\plugins\codex-swarm"
Set-Location "$env:USERPROFILE\.gemini\config\plugins\codex-swarm"
npm install --omit=dev
```

**macOS / Linux:**
```bash
git clone https://github.com/1804909625/antigravity-codex-swarm.git ~/.gemini/config/plugins/codex-swarm
cd ~/.gemini/config/plugins/codex-swarm
npm install --omit=dev
```

> 仓库已内含预构建的单文件 UI 产物（`ui/app.html`、`ui/approval-card.html`），安装生产依赖（含 `@openai/codex-sdk`）即可使用；如需二次开发前端，执行 `npm install && npm run build:ui` 重新打包。

安装后无需重启 Antigravity，可直接从 **左侧主边栏 `Codex Swarm`** 或右侧 **`Overview → Plugins → Codex Swarm`** 打开面板。

---

## 日常使用

1. **主页配置策略、模型与资源回收**：
   - 顶部切换 **启动审批**（`人工确认 / 自动放行`）与 **选模策略**（`全局统一 / Agent 自主`），右上角 `EN / ZH` 随时原地切换中英文界面；
   - 在 **Codex 模型** 列表中点击整行即可单选默认模型或勾选候选池，选中/已勾选模型下方可直接切换 **`按难度自动`** 或固定具体推理等级；
   - 在下方 **历史与回收** 卡片中配置定时回收保留时长（`1 小时 / 24 小时 / 7 天`），或随时点击 **一键立即回收** 释放已结束的 Codex 会话与干净 Worktree。
2. **人工确认模式（默认）**：
   ```text
   /codex-swarm 重构认证模块并补充测试
   ```
   主对话渲染实时自动保存的审批卡片并弹出确认选项；同意后通过 `@openai/codex-sdk` 并发启动子代理，并在四视图看板中实时监控或直接在详情页追问。
3. **自动放行模式**：
   ```text
   /codex-swarm --auto 并行修复 parser 和 formatter 的边界 bug 并交叉审查
   ```

---

## 项目结构

```text
antigravity-codex-swarm/
├── plugin.json                  # Antigravity 插件清单
├── mcp_config.json              # stdio MCP Server 注册配置（10 个核心工具 eager 加载）
├── hooks.json                   # ask_question 审批结果代码级硬链接 Hook（零监听 swarm）
├── hooks/sync-approval.mjs      # < 30ms 审批状态同步脚本（自动放行无关会话与自定义文本）
├── skills/codex-swarm/SKILL.md  # /codex-swarm 纯直连编排规范
├── src/
│   ├── models.mjs               # models_cache.json 版本号降序单分组解析与校验
│   ├── router.mjs               # global_fixed / agent_auto 白名单、推理等级锁与回收默认策略
│   ├── store.mjs                # 持久化配置（旧字段静默兼容）、台账、回收状态与重启恢复
│   ├── codex-runner.mjs         # 基于 @openai/codex-sdk 的直连执行器 + Git Worktree + 多轮留存
│   ├── reclaimer.mjs            # 防呆定时 + 一键主动资源回收器（codex delete --force + 脏树保护）
│   └── server.mjs               # MCP Server、直连工具集、双入口与双 MCP App 资源注册
├── ui-src/
│   ├── i18n.js                  # zh-CN / en 双语词典
│   ├── tokens.css               # Smoked Obsidian / Daylight Crystal 光学样式
│   ├── shared.js                # 共享单分组模型选择与纯 Codex 审批行组件
│   ├── app.js                   # 双入口增量 DOM 工作台（四视图看板、SVG 关系图、追问与回收）
│   └── approval-card.js         # 会话内实时保存与只读保留审批卡片
├── ui/                          # 单文件自包含 HTML 产物（符合严格 CSP）
└── scripts/build-ui.mjs         # esbuild 单文件打包脚本
```

---

## License

[MIT](./LICENSE)
