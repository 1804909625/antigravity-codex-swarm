# Antigravity Codex Swarm (`codex-swarm`)

[简体中文](./README.md) | **English (Current)**

> A minimal, direct-connect **Google Antigravity** multi-agent plugin (`v2.2.0`) powered directly by OpenAI's official open-source **`@openai/codex-sdk`** (driving the native Rust `codex` binary with **zero native Swarm bridge and zero Gemini relay shell**). Features **dual entrypoints (left sidebar global view + conversation side pane)**, a **4-view real-time visual monitoring Kanban (`Overview` / `Live Feed` / `Workers` / `Graph`)**, **in-panel multi-turn conversation inspection & `Ctrl+Enter` follow-up composer**, **foolproof scheduled + one-click resource reclamation**, a **single-group newest-first local Codex model catalog**, and **orthogonal policy locks**.

---

## Highlights

### 1. Direct `@openai/codex-sdk` Engine + Standard Git Worktree Isolation
- **Zero Native Swarm Bridge / Zero Relay Shell**: Calls official `new Codex({ config })`, `startThread()`, `resumeThread(threadId)`, and `runStreamed(prompt, { signal })` directly against the platform-native `codex` binary (`codex.exe` on Windows), forwarding each worker's approved `model`, `modelReasoningEffort`, `sandboxMode`, `workingDirectory`, `approvalPolicy: "never"`, and non-default `service_tier`.
- **Standard Git Worktree Isolation**:
  - `workspace: "inherit"` (read-only research/review) runs directly in `cwd`;
  - `workspace: "share"` / `"branch"` (file-editing authors) automatically allocates isolated Git worktrees (`codex-swarm/<planShort>-<workerName>`) and persists `worktreePath` & `branch` for clean diff/merge/cleanup; non-Git folders fall back safely to `cwd`.
- **Instant Cancellation & Restart Recovery**: Per-worker `AbortController` terminates active runs in milliseconds with zero zombie `codex.exe` processes; server restarts automatically recover stale `running` states to `interrupted`; built-in `/swarm` remains 100% untouched.

### 2. Dual Entrypoints + 4-View Visual Kanban Dashboard + In-Panel Follow-Ups
- **Left Sidebar Global Entrypoint (`global`) + Side Pane (`aux_pane`)**:
  - **Left Sidebar (`global`)**: Full-width responsive dashboard with a top **10-run mission switcher** to inspect live or recent runs from anywhere;
  - **Conversation Side Pane (`aux_pane`)**: Strictly isolated per `conversationId`, never leaking another conversation's state.
- **Live Status Header**: Mission title, breathing **`● Live`** indicator (static when settled), animated overall progress bar, total elapsed time, aggregated token usage, and one-click `Stop All`.
- **4 Flicker-Free Incremental Sub-Views (`zh-CN` / `en`)**:
  - **`Overview`**: Prominent `GOAL` card + responsive worker progress cards with live one-line activity, changed-file counts, and single-click `Stop`; click any card to jump directly into its detail view;
  - **`Live Feed`**: Unified global timeline merging `recentEvents` from all workers with color-coded `@workerName` pills, member filtering, and `Newest ↓ / Oldest ↑` sorting;
  - **`Workers`**: Multi-turn conversation timeline displaying full per-turn `prompt` and `response` (safely truncated at 12,000 chars/turn), clickable changed files (attempts Antigravity's official `com.google.antigravity/toggle-aux-pane` `fileView` and gracefully falls back to copying the path), full event log, and an inline **`Ctrl+Enter` follow-up composer** calling `codex_worker_send` (`resumeThread`);
  - **`Graph`**: Pure native SVG star-topology diagram (`Coordinator → @workers`, zero heavy graph libraries) with animated dashed edges for running workers, green/red/gray status styling, and click-to-inspect navigation.

### 3. Foolproof Scheduled + One-Click Resource Reclaimer (`History & Cleanup`)
- **Ironclad Safety Guarantees**:
  - **Never scans `~/.codex/sessions`**: Only calls native `codex delete --force <UUID>` serially on valid UUID `threadId` values registered in the plugin ledger (10s timeout, idempotent on missing/already-deleted sessions);
  - **Never kills active workers**: Strictly skips any worker with `status === 'running'` or active in the runner;
  - **Dirty Worktree Protection**: Checks `git -C <worktreePath> status --porcelain` before deleting any worktree — skips worktrees with uncommitted changes by default (while still reclaiming their Codex session), runs `git worktree prune` on touched repos, and keeps `conversation-index.json` free of dangling pointers when pruning old plan history.
- **3-Point Idempotent Triggering**: Cold-start 3s delayed catch-up + 15-minute `.unref()` periodic sweep (mutex-protected) + on-demand `codex_reclaim_resources` tool.
- **Home Page "History & Cleanup" Card**: Displays live counts of reclaimable Codex sessions, clean worktrees, uncommitted dirty worktrees, and last run timestamp; offers `Auto-Reclaim` toggle, `1h / 24h / 7d` retention TTL selector, dirty-worktree protection checkbox, **`Reclaim Now`** button, and a two-step confirmation force-clean warning button shown only when `dirtyWorktrees > 0`.

### 4. Single-Group Model Catalog, Orthogonal Policy Locks & Sub-Second Approval Sync
- **Single Unified Group, Newest-to-Oldest**: Reads `~/.codex/models_cache.json` directly (reuses existing Codex CLI login, zero extra API keys), sorted by **major DESC → minor DESC → official `priority` ASC → `slug` ASC** with specialized/hidden models collapsed cleanly at the bottom.
- **Two Orthogonal Switches + Per-Model Effort Locks**:
  - **Approval**: `Confirm` (default) / `Auto-Run`
  - **Model Mode**: `Global Lock` (default, single-select) / `Agent Auto` (multi-select whitelist candidate pool), persisted independently;
  - Both `Global Lock` and checked models in `Agent Auto` support locking a concrete reasoning level (`low`–`ultra`) or selecting **`Auto Effort`** (`auto`, always resolved before execution). Manual edits in the inline approval card always win.
- **Instant Hook-Synced Approval**: Single-call Turn 1 preflight (`codex_list_models` only), synchronized progress checklist + live-saving roster card + infinite-wait `ask_question`, with `hooks/sync-approval.mjs` flipping card status read-only in < 0.6s.

---

## Core MCP Toolset (`eager: true`)

| Tool | Purpose |
| :--- | :--- |
| `open_codex_swarm_panel` | Open/bind the right-side `aux_pane` or left-sidebar `global` dashboard |
| `codex_list_models` | Read local newest-first Codex catalog, settings, and `Agent Auto` whitelist/effort locks |
| `codex_plan_create` | Create a conversation-scoped plan and render the live-saving inline approval card |
| `codex_plan_approve` | Idempotently approve/cancel a plan; supports one-step `launch: true` |
| `codex_swarm_run` | Enforce approval gate, allocate Git worktrees, and launch all Codex workers concurrently (< 1s) |
| `codex_swarm_wait` | Event-driven wait (`EventEmitter`, zero polling, max 45s) waking immediately when any worker settles |
| `codex_worker_send` | Resume a worker's `threadId` via `codex.resumeThread()` (callable from both model & panel UI) |
| `codex_worker_stop` | Immediately abort one or all workers via `AbortController`, with optional `cleanupWorktree: true` |
| `codex_worker_status` | Query live status, activity, `threadId`, token usage, worktree branch, and changed files |
| `codex_reclaim_resources` | Reclaim finished Codex sessions, clean worktrees, and expired plans (`forceAllFinished` / `forceDirtyWorktrees`) |

---

## Prerequisites

- **Google Antigravity** (with Plugins & MCP Apps support)
- **Node.js** `>= 20` (`v22+` / `v24+` recommended)
- **OpenAI Codex CLI** authenticated (`codex login`, populating `~/.codex/models_cache.json`)

---

## Installation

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

> Prebuilt single-file MCP App bundles (`ui/app.html`, `ui/approval-card.html`) are included in the repository so production dependencies (including `@openai/codex-sdk`) are sufficient. To rebuild after editing `ui-src/`, run `npm install && npm run build:ui`.

No Antigravity restart is required. Open **`Codex Swarm`** from the **left sidebar** or **`Overview → Plugins → Codex Swarm`** in the right auxiliary pane.

---

## Usage

1. **Configure Policies, Models & Cleanup on the Home Tab**:
   - Toggle **Approval** (`Confirm | Auto-Run`), **Model Mode** (`Global Lock | Agent Auto`), and language (`EN / ZH`) in place;
   - Click any row in **Codex Models** to set the global default or toggle allowed models in `Agent Auto`, and pick **`Auto Effort`** or a locked concrete effort;
   - Configure retention TTL (`1h / 24h / 7d`) or click **`Reclaim Now`** in the **History & Cleanup** card to clean finished sessions and unused worktrees.
2. **Confirm Mode (Default)**:
   ```text
   /codex-swarm Refactor auth middleware and add integration tests
   ```
   Review or tweak the live-saving inline roster card, confirm via the native prompt, and monitor live progress across `Overview`, `Live Feed`, `Workers` (with inline follow-ups), and `Graph`.
3. **Auto-Run Mode**:
   ```text
   /codex-swarm --auto Fix edge cases in parser and formatter with cross-model verification
   ```

---

## Project Structure

```text
antigravity-codex-swarm/
├── plugin.json                  # Antigravity plugin manifest
├── mcp_config.json              # stdio MCP server configuration (10 eager core tools)
├── hooks.json                   # ask_question approval sync hook (never hooks swarm)
├── hooks/sync-approval.mjs      # < 30ms code-level plan status sync (no-op on unrelated sessions)
├── skills/codex-swarm/SKILL.md  # Direct-connect /codex-swarm coordinator workflow
├── src/
│   ├── models.mjs               # Newest-first version sorting & single-group catalog loader
│   ├── router.mjs               # Global lock, agent_auto whitelist, effort locks & reclaim defaults
│   ├── store.mjs                # Settings (legacy-safe), worker ledger, reclaim status & restart recovery
│   ├── codex-runner.mjs         # Official @openai/codex-sdk runner + Git worktree + multi-turn capture
│   ├── reclaimer.mjs            # Foolproof scheduled + one-click resource reclaimer (codex delete --force)
│   └── server.mjs               # MCP server, direct-control tools, dual entrypoints & MCP App resources
├── ui-src/
│   ├── i18n.js                  # zh-CN / en localization dictionaries
│   ├── tokens.css               # Smoked Obsidian / Daylight Crystal optical theme tokens
│   ├── shared.js                # Single-group model picker & pure Codex roster editor helpers
│   ├── app.js                   # Dual-entrypoint workbench (4-view Kanban, SVG Graph, follow-up & cleanup)
│   └── approval-card.js         # Live-saving inline roster card with read-only retention
├── ui/                          # Self-contained single-file HTML bundles (strict CSP safe)
└── scripts/build-ui.mjs         # esbuild single-file HTML bundler
```

---

## License

[MIT](./LICENSE)
