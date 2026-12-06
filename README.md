# Antigravity Codex Swarm (`codex-swarm`)

**简体中文（当前）** | [English](./README.en.md)

> 轻量、零侵入的 **Google Antigravity** 插件：在保持原版 `/swarm` 100% 不受影响的前提下，通过独立斜杠命令 **`/codex-swarm`** 与右侧辅助栏工作台，叠加 **本机 Codex CLI 单分组模型列表**、**启动审批 / 选模策略双正交开关**、**会话内实时保存审批卡** 以及 **严格按主会话隔离的子代理运行监控**。

---

## 核心特性

- **原版 `/swarm` 零侵入**：绝不监听原版 `swarm` 工具，不修改原生任务栏交互；仅在用户主动输入 `/codex-swarm` 时进入本插件编排流（`hooks.json` 仅对存在待审 Codex Swarm 计划的会话同步 `ask_question` 审批结果，对其他会话与原版 `/swarm` 100% 零影响）。
- **单分组、按版本号由新到旧排列**：自动读取 `~/.codex/models_cache.json`（复用本机 Codex CLI 登录态，零额外 API Key），按 **主版本降序 → 次版本降序 → 官方 `priority` 升序 → `slug` 升序** 排列，全部可见模型统一收纳在单一 `Codex 模型` 分组中，隐藏/专用模型收纳在底部默认折叠栏。
- **双正交开关 + 「按难度自动」推理等级（服务端硬锁定）**：
  - **启动审批**：`人工确认（默认）` / `自动放行`
  - **选模策略**：`全局统一（默认，单选）` / `Agent 自主（多选白名单候选池）`，两种模式独立持久化互不覆盖；
  - **Agent 自主白名单 + 单模型推理等级硬约束**：在 `Agent 自主` 模式下，整行点击即可多选勾选允许 Agent 选用的模型池（至少保留 1 个，支持「全选常用」）；每个**已勾选模型**均可独立选择 **`按难度自动`**（Agent 按任务难度自动匹配档位）或**固定具体推理档位**（`low`–`ultra`，服务端硬锁定）；未勾选模型保持折叠弱化只读；若主 Agent 传入白名单外模型或违背固定档位，服务端自动纠正，确保 100% 按用户配置执行；
  - **整行点击 + 统一绿色对号（`✓`）交互**：面板内所有单选项（启动审批、选模策略、全局模型单选、推理等级单选）与多选候选池均采用统一绿色高光与 `✓` 指示器（单选圆形 / 多选圆角方形一目了然）；
  - **推理等级支持 `按难度自动`（`auto`）**：无论在 `全局统一` 还是 `Agent 自主` 下，模型均可在「固定推理档位」与「按难度自动」之间自由切换；`auto` 仅作配置态，永不透传给底层 `codex exec`。
  - **手动审核优先**：用户在审批卡片里手动修改的任意行模型/推理等级始终优先生效，不被全局锁覆盖。
- **对齐 `/grill-me` 的无超时会话内审批流（最高优先级门禁）**：
  - 审核模式下主代理严格遵守审批门禁铁律：用户通过原生 `ask_question` 同意前绝不提前读源码、跑测试或执行其他技能，第一轮直接出清单并等待确认；
  - 主对话直接渲染完整可编辑子代理清单卡片，所有修改实时自动落盘（下拉/增删即时保存，文本 200ms 防抖 + 失焦保存）；
  - 通过 Antigravity 原生 `ask_question` 无限期挂起等待用户同意或取消（无超时、零伪造聊天消息、零确认废话）；
  - **代码级审批硬链接（< 0.6s 秒级翻绿）**：`hooks/sync-approval.mjs` 在点击同意/取消瞬间纯代码直写计划状态，审批卡片通过超轻量 `app_get_plan_status` 每 500ms 检测状态变更并在 0.6 秒内翻绿锁定只读，同时跳过多余的 LLM 批准回合直接启动子代理；
  - 同意、自动通过或取消后原地保持完整只读清单预览，绝不折叠丢失信息。
- **严格按主会话隔离**：每个主会话拥有独立的最新 Swarm 绑定映射，不同会话之间绝不串话；未运行过 `/codex-swarm` 的新会话打开右侧面板时子代理页保持干净空态，同一会话再次创建时自动替换为当次子代理。
- **独立「Swarm 通信壳模型（原生）」双联动下拉卡片 + `?` 毛玻璃说明**：自动聚合账号实时同步的原生模型及推理档位（内置官方默认目录兜底），支持原生模型 + 推理等级联动选择、选中即保存（默认 `Gemini 4 Hydrogen` + `Low`，单档模型自动显示 `Default` 并禁用），启动时由服务端精准解析真实模型标识或平滑兜底跟随主对话模型。
- **原生中英双语（`zh-CN` / `en`）+ 定点增量 DOM 更新**：顶栏 `中 / EN` 一键原地切换全界面语言，零 F5 整屏重绘、零空闲轮询。

---

## 环境要求

- **Google Antigravity**（支持 Plugins & MCP Apps）
- **Node.js** `>= 20`（推荐 `v22+` / `v24+`）
- **OpenAI Codex CLI** 已安装并登录（`codex login`，本机存在 `~/.codex/models_cache.json`）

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

> 仓库已内含预构建的单文件 UI 产物（`ui/app.html`、`ui/approval-card.html`），安装生产依赖即可使用；如需二次开发前端，执行 `npm install && npm run build:ui` 重新打包。

安装后无需重启 Antigravity，在右侧 **`Overview → Plugins → Codex Swarm`** 打开面板即可配置与查看。

---

## 日常使用

1. **右侧面板配置策略与默认模型**：
   - 顶部切换 **启动审批**（`人工确认 / 自动放行`）与 **选模策略**（`全局统一 / Agent 自主`），右上角 `EN / ZH` 随时切换界面语言；
   - 在 **Codex 模型** 列表中直接点击整行即可单选默认模型（`全局统一` 圆形绿 `✓`）或多选勾选候选模型池（`Agent 自主` 圆角方形绿 `✓`）；选中/已勾选的模型下方均可直接点选 **`按难度自动`** 或固定具体推理档位；
   - 在底部独立的 **Swarm 通信壳模型（原生）** 卡片中通过「原生模型 + 推理等级」双联动下拉框选择原生传话壳（默认 `Gemini 4 Hydrogen` + `Low`，选中即保存，悬浮 `?` 查看原理说明）。
2. **手动审核模式（默认）**：
   ```text
   /codex-swarm 重构认证模块并补充测试
   ```
   主对话会渲染实时自动保存的审批清单卡片并弹出原生确认选项；确认后静默启动底层原生 `swarm` 并自动绑定右侧子代理监控页。
3. **自动审核模式**：
   ```text
   /codex-swarm --auto 并行修复 parser 和 formatter 的边界 bug 并交叉审查
   ```

---

## 项目结构

```text
antigravity-codex-swarm/
├── plugin.json                  # Antigravity 插件清单
├── mcp_config.json              # stdio MCP Server 注册配置（核心工具 eager 加载）
├── hooks.json                   # ask_question 审批结果代码级硬链接 Hook（零监听 swarm）
├── hooks/sync-approval.mjs      # < 30ms 审批状态同步脚本（自动放行无关会话与自定义文本）
├── skills/codex-swarm/SKILL.md  # /codex-swarm 独立命令编排规范
├── bin/codex-worker.mjs         # 给原生 Swarm 壳节点调用的 Codex CLI 桥接器
├── src/
│   ├── models.mjs               # models_cache.json 版本号降序单分组解析与校验
│   ├── router.mjs               # global_fixed / agent_auto 硬锁与自动选型路由
│   ├── store.mjs                # 持久化配置、审批门禁与按会话隔离索引
│   ├── codex-exec.mjs           # 跨平台无 shell 启动 codex exec / resume 与 JSONL 解析
│   └── server.mjs               # MCP Server 与双 MCP App 资源注册
├── ui-src/
│   ├── i18n.js                  # zh-CN / en 可扩展双语词典
│   ├── tokens.css               # Smoked Obsidian / Daylight Crystal 光学样式
│   ├── shared.js                # 共享单分组模型选择与审批行组件
│   ├── app.js                   # 右侧 aux_pane 增量 DOM 工作台
│   └── approval-card.js         # 会话内实时保存与只读保留审批卡片
├── ui/                          # 单文件自包含 HTML 产物（符合严格 CSP）
└── scripts/build-ui.mjs         # esbuild 单文件打包脚本
```

---

## License

[MIT](./LICENSE)
