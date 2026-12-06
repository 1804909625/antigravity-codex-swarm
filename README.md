# Antigravity Codex Swarm (`codex-swarm`)

> A lightweight, zero-intrusion **Google Antigravity** plugin that layers **local Codex CLI model groups**, **pre-spawn subagent approval / auto-selection modes**, and **Codex proxy workers** directly on top of Antigravity's native Swarm — while leaving the built-in `/swarm` command 100% untouched.

---

## Highlights / 核心特性

- **原版 `/swarm` 零侵入**：不挂载任何针对原版 `swarm` 工具的 Hook，不劫持原版 `/swarm`；通过独立斜杠命令 **`/codex-swarm`**（`disable-model-invocation: true`）显式进入插件编排流程。
- **直接复用本机 Codex CLI 登录态与全模型分组**：自动读取 `~/.codex/models_cache.json`（无需额外配置 API Key），按代际自动分组展示全部模型及各自支持的推理等级（`low` / `medium` / `high` / `xhigh` / `max` / `ultra`）与速度档位，支持与 Antigravity 原生模型混编。
- **双模式子代理创建**：
  1. **审核模式（默认，`confirm`）**：先生成待创建子代理清单（名称、模型来源、模型名、推理等级、工作区隔离策略），**自动在主对话流弹出内嵌式二次确认卡 + 在右侧辅助栏弹出毛玻璃模态确认框**，用户修改并点击「同意并创建」前由服务端硬门禁阻止创建。
  2. **自动模式（`auto`）**：面板顶栏一键切换或单次执行 `/codex-swarm --auto <任务>`，按角色与复杂度动态匹配本机合法模型与推理等级直接并发创建。
- **底层完全复用 Antigravity 原生 `swarm`**：完整保留原生 Swarm 的 Board 消息板、Members、Graph、`@mention` 协作与 `workspace: "share"` 独立工作副本；Codex 子代理通过无 shell 启动的轻量 CLI 桥接器 `bin/codex-worker.mjs` 调用本机 `codex exec --json` 与多轮 `codex exec resume`（支持中途热切模型与推理等级）。
- **右侧辅助栏专属工作台（Smoked Obsidian / Daylight Crystal 双主题）**：仅锚定在 `Overview → Plugins → Codex Swarm` 右侧辅助栏，与主对话并排同屏运行；采用定点增量 DOM 更新与空闲零轮询，点选模型下方的推理等级按钮即刻生效。

---

## Prerequisites / 环境要求

- **Google Antigravity**（Desktop App / CLI，支持 Plugins & MCP Apps）
- **Node.js** `>= 20`（推荐 `v22+` / `v24+`）
- **OpenAI Codex CLI** 已安装并完成登录（`codex login`，本机存在 `~/.codex/models_cache.json`）

---

## Installation / 安装方式

### 1. 克隆到 Antigravity 全局插件目录并安装依赖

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

> 仓库已包含预构建好的单文件 UI 产物（`ui/app.html`、`ui/approval-card.html`），因此仅安装生产依赖即可直接运行。如自行修改 `ui-src/`，运行 `npm install && npm run build:ui` 即可重新打包。

安装完成后无需重启 Antigravity，在 **Customizations → Plugins** 中即可看到 **Codex Swarm**，在对话右侧 **`Overview → Plugins → Codex Swarm`** 中打开侧边栏面板。

---

## Usage / 日常使用

1. **打开右侧面板配置默认模型与模式**
   - 在对话右侧 **`Overview → Plugins → Codex Swarm`** 打开面板；
   - 顶栏 `[审核 | 自动]` 一键切换默认子代理创建模式；
   - 在 **Codex 分组** 中直接点击任意模型下的推理等级（`low` / `medium` / `high` / `xhigh` / `max` / `ultra`）立即设为默认；点击 **本次使用** 可在不改全局默认的前提下将指定模型附着到下一条消息。
2. **默认审核模式发起多代理任务**
   ```text
   /codex-swarm 重构认证模块并补充测试，后端用 gpt-6.2-astra xhigh，其余按默认
   ```
   系统会立即在主对话与右侧栏弹出二次确认窗口，确认或调整模型/推理等级后点 **【同意并创建】**。
3. **自动选型创建模式**
   ```text
   /codex-swarm --auto 并行修复 parser 与 formatter 的边界 bug 并安排异构模型交叉审查
   ```

---

## Project Structure / 项目结构

```text
antigravity-codex-swarm/
├── plugin.json                  # Antigravity 插件清单
├── mcp_config.json              # stdio MCP Server 注册配置
├── skills/codex-swarm/SKILL.md  # /codex-swarm 独立命令规范（与原版 /swarm 隔离）
├── bin/codex-worker.mjs         # 给原生 Swarm 壳节点调用的 Codex CLI 桥接器
├── src/
│   ├── models.mjs               # ~/.codex/models_cache.json 解析、分组与参数校验
│   ├── router.mjs               # 模式 2 动态选型路由与 Swarm 命名校验
│   ├── store.mjs                # 持久化配置、审批门禁与子代理状态
│   ├── codex-exec.mjs           # 跨平台无 shell 启动 codex exec / resume 与 JSONL 解析
│   └── server.mjs               # MCP Server 与双 MCP App 资源注册
├── ui-src/                      # 侧边栏与行内审批弹窗源码
├── ui/                          # 单文件自包含 HTML 产物（符合默认严格 CSP）
└── scripts/build-ui.mjs         # esbuild 单文件打包脚本
```

---

## License

[MIT](./LICENSE)
