# Antigravity Codex Swarm (`codex-swarm`)

[简体中文](./README.md) | **English (Current)**

> A minimal, direct-connect **Google Antigravity** multi-agent plugin (`v2.6.1`) powered directly by OpenAI's official open-source **`@openai/codex-sdk`** (driving the platform-native Rust `codex` binary with **zero native Swarm bridge and zero Gemini relay shell**). Features a **dual-surface architecture (left-sidebar `global` Global Console MCP App + right-side `aux_pane` Conversation Workbench powered by a built-in plugin Sidecar with zero-click auto-binding)**, **per-conversation independent memory and policy overrides**, a **zero-timeout inline approval & revision card (`✓ Approve & Launch` / `Reject (with revision notes)`)**, **strict fail-closed Git worktree isolation**, **live Codex account & quota monitoring**, and a **foolproof scheduled + one-click resource reclaimer (`4h` default TTL)**.

---

## Highlights

### 1. Dual-Surface Architecture: Left-Sidebar Global Console + Right-Side Sidecar Workbench
- **Left-Sidebar Global Console (`global`, MCP App)**:
  - Exposed as a top-level left-sidebar entrypoint via `open_codex_swarm_panel`. Displays the **Codex Device & Live Quota Status Card** (account plan/email, primary `5h` / `7d` windows, plus model-specific `extraLimits` low/exhausted alerts), the **Cross-Session Active & Recent Plans Overview** (in-place expandable per-plan worker accordion, two-step inline confirmation for Emergency Stop, and read-only 4-view Detail drill-down), and the **Global Default Policy, Model Pool & Resource Reclaim Center**.
- **Right-Side Conversation Workbench (`aux_pane`, built-in plugin Sidecar `sidecars/codex_swarm_board`)**:
  - Hosted natively via Antigravity's Sidecar runtime (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`), reading `window.sidecar.conversationId` from `/preload.js` for **zero-click automatic conversation binding**;
  - Supports **`window.sidecar.ui.toggleConversation`** for one-click cross-conversation navigation and `toggleAuxPane` for side-pane file inspection;
  - Shares the exact same `plugin_data/codex-swarm` data directory as the MCP server, dispatches allowlisted UI actions through an in-process MCP bridge at `/api/tool`, and coordinates cross-process worker stops via persisted `stopRequestedAt` signals;
  - Also accessible directly via `[Open Codex Swarm](sidecar://codex-swarm/codex_swarm_board/?auto_open=false)`.
- **4 Flicker-Free Sub-Views (WCAG AA `>= 4.5:1` Dark & Light Themes + 320px/420px Narrow-Pane Layout + `zh-CN` / `en`)**:
  - **`Overview`**: Mission goal card, collapsible checklist, real worker status badges, and responsive team grid with click-to-inspect navigation;
  - **`Live Feed`**: Native conversation bubble timeline + compact raw log mode with worker filters, collapsible thought/tool drawers, and full keyboard accessibility;
  - **`Workers`**: Complete multi-turn conversation history (`prompt` & `response` per turn, safely capped at 12,000 chars/turn), clickable changed-file pills, and an inline **`Ctrl+Enter` follow-up composer** calling `codex_worker_send` (`resumeThread()`);
  - **`Graph`**: Pure native SVG organic star constellation with 10 animated honeybee species avatars, drag & relayout controls, and viewport-clamped hover/focus tooltips.

### 2. Per-Conversation Independent Memory (`conversations/<cid>.json`) & Policy Overrides
- **Strict Per-Conversation Isolation & Fail-Closed Settings**: Each conversation's execution history, memory summary, and policy overrides are persisted independently in `plugin_data/codex-swarm/conversations/<cid>.json`. If a conversation settings record is corrupt or unreadable, plan creation/update/approval **fails closed with a retryable error** rather than silently falling back to global `auto` approval.
- **Executed-Turn Filtering & Memory Badges**:
  - Unlaunched empty `0/N` drafts (`awaiting_approval` / `cancelled` / `revision_requested` with zero worker execution records) are excluded from conversation turn history, `memorySummary`, and the turn switcher (`#conv-plan-select`), so turn numbering reflects only genuinely executed turns;
  - Executed turns display clear **`Resumable`** (valid `threadId` with intact working directory/worktree) or **`Archived`** (session reclaimed or directory removed) badges.
- **Cross-Turn Memory Exposure**: A single preflight call to `codex_list_models({ conversationId })` returns the conversation's `effectiveSettings`, `overrideActive` state, and `conversationMemory` (prior goals, changed files, worker summaries, and `resumable` thread IDs), letting the coordinator directly resume an existing worker thread via `codex_worker_send` instead of repeating read-only exploration.
- **Per-Conversation Policy Overrides & Safe Reset**: In the bound `aux_pane` Settings screen, toggle between **`Edit Global Defaults`** and **`Edit Session Overrides`** to customize approval mode, model selection mode, default model/effort, or whitelist/effort locks solely for that conversation, with a two-step inline confirmation for **`Reset Overrides`** showing the exact override count.

### 3. Zero-Timeout Inline Approval & Revision Card (Replaces `ask_question`)
- **Built-In Approve & Revision Controls**: `codex_plan_create` renders a live-saving inline roster card (editable worker names, models, reasoning efforts, workspace modes, and task briefs) with built-in action controls — **no `ask_question` prompts and zero waiting timeout**:
  - **`✓ Approve & Launch`**: Flushes pending inline edits, calls `codex_plan_approve({ decision: "approve", launch: true })` to launch all Codex workers in `< 1s`, and wakes the coordinator;
  - **`Reject` (inline feedback drawer)**:
    - Leave blank and click **`Confirm Reject & Stop`**: Marks the plan `cancelled` locally with **zero extra turns and zero wasted tokens**;
    - Enter feedback and click **`Request Revision ↑`**: Persists `decision: "revise"` and notifies the coordinator to generate a revised roster card; if host message delivery fails, the decision stays safely locked and displays an explicit **`Retry Notify`** button (retrying delivery only without re-submitting approval).
- **Optimistic Concurrency & Plan File Locking**: Both `codex_plan_update` and `codex_plan_approve` are serialized under a per-plan file lock (`withPlanLock`) with optimistic `expectedUpdatedAt` checks (`PLAN_REVISION_CONFLICT`), and initiating reject/revise immediately invalidates any in-flight draft autosave so stale saves can never reopen a settled card.

### 4. Direct `@openai/codex-sdk` Engine & Strict Git Worktree Isolation
- **Official Direct Execution**: Drives the platform-native Rust `codex` binary (`codex.exe` on Windows) directly via `@openai/codex-sdk`, forwarding each worker's `model`, `modelReasoningEffort`, `sandboxMode`, `workingDirectory`, `approvalPolicy: "never"`, and non-default `service_tier`.
- **Fail-Closed Git Worktree Isolation**:
  - `workspace: "inherit"` (read-only research/review) runs directly in `cwd`;
  - `workspace: "share"` / `"branch"` (file-editing authors) creates dedicated Git worktrees (`codex-swarm/<planShort>-<workerName>`) and persists `worktreePath` and `branch`;
  - **Never Silently Mutates the Main Repo**: If explicit `share`/`branch` worktree creation fails (for example due to Git `safe.directory` dubious ownership checks, an unborn repository with no commits, or a missing explicit `cwd` throwing `WORKING_DIRECTORY_MISSING`), the runner **refuses to run instead of silently falling back to the main working tree** and surfaces the exact Git stderr message.
- **Multi-Instance Leases & Cross-Process Stop**: Per-worker `AbortController` + disk heartbeat leases allow `codex_swarm_wait` to recover expired dead-PID leases cleanly to `interrupted`, while cross-process `stopRequestedAt` signals let Global Console or Sidecar stops cleanly abort workers owned by another process.

### 5. Foolproof Resource Reclaimer (`4h` Default TTL + Stale Draft Cleanup + Dirty-Tree Safety)
- **Retention TTL Options**: **`1h` / `4h` (default) / `24h` / `7d`** (`1 / 4 / 24 / 168` hours), triggered via 3s cold-start catch-up, 15-minute `.unref()` periodic sweep, and on-demand manual reclamation.
- **Ironclad Safety Guarantees**:
  - **Never scans `~/.codex/sessions`**: Serially executes native `codex delete --force <UUID>` only on valid ledger-registered UUIDs;
  - **Reclaim-vs-Resume Mutex**: Acquires per-worker lease locks and re-reads fresh disk state before deleting any Codex session, worktree, or plan file so active or concurrently resumed workers are never touched;
  - **Stale Unlaunched Draft Cleanup**: Automatically reclaims expired empty `0/N` drafts beyond TTL while protecting fresh drafts (< 15 min) and `protectPlanId`;
  - **Dirty Worktree Protection & Flag Validation**: Protects worktrees with uncommitted changes or unmerged commits by default (`reclaimSkipDirtyWorktrees: true`); supports targeted dirty-only cleanup (`dirtyWorktreesOnly: true`, two-step UI confirmation) and explicitly rejects conflicting `dirtyWorktreesOnly: true` + `forceAllFinished: true` (`CONFLICTING_RECLAIM_FLAGS`).

---

## Core MCP Toolset (10 Core Tools, `eager: true`)

| Tool | Purpose |
| :--- | :--- |
| `open_codex_swarm_panel` | Open the left-sidebar `global` Global Console (the right-side `aux_pane` workbench is served natively by the built-in Sidecar) |
| `codex_list_models` | Read the newest-first local Codex catalog, conversation-scoped `effectiveSettings`, and cross-turn `conversationMemory` |
| `codex_plan_create` | Create a conversation-scoped plan and render the zero-timeout live-saving inline approval & revision card |
| `codex_plan_approve` | Atomically approve, request revision, or cancel a plan with `expectedUpdatedAt` concurrency checks; supports one-step `launch: true` |
| `codex_swarm_run` | Enforce approval gate, allocate strict Git worktrees, and launch all Codex workers concurrently (`< 1s` return) |
| `codex_swarm_wait` | Event-driven wait (zero polling, max 45s) waking immediately on worker completion or expired dead-PID lease recovery |
| `codex_worker_send` | Resume a worker's `threadId` via `codex.resumeThread()` for follow-up turns (callable from both coordinator & UI) |
| `codex_worker_stop` | Immediately abort one or all workers via `AbortController` and cross-process `stopRequestedAt`, with optional `cleanupWorktree: true` |
| `codex_worker_status` | Query live status, activity, `threadId`, token usage, worktree branch, and changed files |
| `codex_reclaim_resources` | Reclaim finished Codex sessions, clean worktrees, stale unlaunched drafts, or dirty worktrees (`dirtyWorktreesOnly: true`) |

> Additional tools include `codex_get_settings` / `codex_set_settings` (supporting `scope: "global" | "conversation"` and `resetConversationOverrides: true`), `codex_plan_update` (live inline roster autosave), and internal UI state tools (`app_get_dashboard_state`, `app_get_plan_status`, `app_refresh_codex_status`).

---

## Prerequisites

- **Google Antigravity** (with Plugins, MCP Apps, and Plugin Sidecars support)
- **Node.js** `>= 20` (`v22+` / `v24+` recommended)
- **OpenAI Codex CLI** authenticated (`codex login`, populating `~/.codex/models_cache.json`)

---

## Installation, Upgrade Sync & Verification

### Fresh Install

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

### Local Build, Upgrade Sync & Verification (Windows PowerShell)

Prebuilt single-file UI bundles (`ui/app.html`, `ui/approval-card.html`) are committed in the repository. When upgrading from source or editing `ui-src/`, `src/`, or `sidecars/`, rebuild and sync into your Antigravity plugins directory as follows:

```powershell
# 1. Rebuild single-file UI bundles from your local checkout (requires devDependencies)
npm.cmd run build:ui
if ($LASTEXITCODE -ne 0) { throw "build:ui failed" }

# 2. Sync updated plugin files into the installed Antigravity plugin directory (keeps node_modules, excludes .git)
$src = (Get-Location).Path
$dst = "$env:USERPROFILE\.gemini\config\plugins\codex-swarm"
New-Item -ItemType Directory -Force -Path $dst | Out-Null

foreach ($f in @('package.json','package-lock.json','plugin.json','hooks.json','mcp_config.json','README.md','README.en.md')) {
  Copy-Item -Force (Join-Path $src $f) (Join-Path $dst $f)
}
foreach ($d in @('assets','src','hooks','skills','sidecars','ui-src','ui')) {
  $targetDir = Join-Path $dst $d
  if (Test-Path $targetDir) { Remove-Item -Recurse -Force $targetDir }
  Copy-Item -Recurse -Force (Join-Path $src $d) $targetDir
}

# 3. Verify installed version (both should print 2.6.1) and syntax-check entrypoints
(Get-Content (Join-Path $dst 'plugin.json')  -Raw | ConvertFrom-Json).version
(Get-Content (Join-Path $dst 'package.json') -Raw | ConvertFrom-Json).version
node --check (Join-Path $dst 'src\server.mjs')
node --check (Join-Path $dst 'sidecars\codex_swarm_board\main.mjs')
```

> **Reload Antigravity**: After installing or syncing an update (especially updates to the MCP server or `sidecars/codex_swarm_board`), run **Reload Window** or restart Antigravity so the updated Sidecar and MCP server processes load cleanly.

---

## Usage

1. **Configure Global Defaults & Monitor Quota in the Left Sidebar**:
   - Open **`Codex Swarm`** from the Antigravity left sidebar to inspect Codex plan status, `5h`/`7d` + model-specific quota windows, and active runs across all conversations;
   - Configure global **Launch Approval** (`Confirm | Auto-Run`), **Model Strategy** (`Global Lock | Agent Auto`), per-model reasoning efforts, UI locale (`EN / ZH`), and **Resource Reclaim TTL** (`1h / 4h (default) / 24h / 7d`).
2. **Confirm Mode (Default)**:
   ```text
   /codex-swarm Refactor auth middleware and add integration tests
   ```
   Review or edit workers inline on the live-saving roster card, then click **`✓ Approve & Launch`** to start immediately or **`Reject`** to either stop cleanly or send revision feedback.
3. **Zero-Click Conversation Workbench in the Right Sidecar Pane**:
   - Open the right auxiliary **`Codex Swarm`** pane to bind automatically to the current conversation: monitor `Overview`, `Live Feed`, `Workers` (with inline `Ctrl+Enter` follow-ups), and `Graph`, switch across executed turns (`Resumable` / `Archived`), or configure conversation-specific policy overrides in Settings.
4. **Auto-Run Mode**:
   ```text
   /codex-swarm --auto Fix edge cases in parser and formatter with cross-model verification
   ```

---

## Project Structure

```text
antigravity-codex-swarm/
├── plugin.json                            # Antigravity plugin manifest (v2.6.1)
├── mcp_config.json                        # stdio MCP server configuration (10 eager core tools)
├── hooks.json                             # SessionStart / PreInvocation / PostToolUse active-conversation hook
├── hooks/sync-approval.mjs                # Records last-active-conversation.json + legacy approval sync
├── sidecars/codex_swarm_board/
│   ├── sidecar.json                       # Right-side aux_pane Sidecar manifest (SIDECAR_UI_ENTRYPOINT_AUX_PANE)
│   └── main.mjs                           # Sidecar HTTP server, /preload.js injection & allowlisted /api/tool bridge
├── skills/codex-swarm/SKILL.md            # Direct-connect /codex-swarm coordinator & inline approval workflow
├── src/
│   ├── models.mjs                         # Newest-first version sorting & single-group catalog loader
│   ├── router.mjs                         # Global lock, agent_auto whitelist, effort locks & 4h default TTL
│   ├── store.mjs                          # File-locked settings, conversations/<cid>.json memory/overrides & plan lock
│   ├── codex-runner.mjs                   # Official @openai/codex-sdk runner, strict Git worktrees & cross-process stop
│   ├── codex-status.mjs                   # Local Codex auth, 5h/7d & extraLimits quota telemetry service
│   ├── reclaimer.mjs                      # Foolproof reclaimer (lease mutex, 4h default TTL, stale drafts & dirty protection)
│   └── server.mjs                         # MCP server, toolset, global console entrypoint & MCP App resources
├── ui-src/
│   ├── i18n.js                            # 100% parity zh-CN / en localization dictionaries
│   ├── tokens.css                         # Dala dark/light WCAG AA theme tokens & 320px/420px responsive layout
│   ├── bee-avatars.js                     # 10 animated honeybee species SVGs & Queen Bee logo
│   ├── feed-utils.js                      # Multi-turn aggregation, live activity parsing & compact log builders
│   ├── shared.js                          # Shared model picker & inline roster editor helpers
│   ├── app.js                             # Dual-surface workbench (Sidecar zero-click auto-bind + Global Console + 4 views)
│   └── approval-card.js                   # Zero-timeout inline approval/revision card (expectedUpdatedAt + Retry Notify)
├── ui/                                    # Prebuilt self-contained single-file HTML bundles (strict CSP safe)
├── scripts/build-ui.mjs                   # esbuild single-file HTML bundler
└── tests/                                 # Backend concurrency/isolation/Sidecar & Chrome visual/contrast/overflow E2E suite
```

---

## License

[MIT](./LICENSE)
