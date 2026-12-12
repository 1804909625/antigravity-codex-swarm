# Antigravity Codex Swarm (`codex-swarm`)

[简体中文](./README.md) | **English (Current)**

> This **Google Antigravity** multi-agent plugin (`v2.8.0`) uses the dependency-free `NativeCodexClient` to run the local native **Codex CLI** directly. It prefers the CLI bundled with **Codex Desktop** and requires no extra Codex SDK or second CLI installation.
>
> Features a **single persistent session team per conversation (dual-mode Create-Team / Add-Workers zero-timeout inline approval card)**, a **zero-click auto-bound right-side `aux_pane` Sidecar Workbench (`/api/rev` live sync, zero-polling auto-wake, 4-view dashboard, and default-collapsed historical/archived workers)**, **3-layer coordinator anti-escape defense (`PreToolUse` hard deny + `rules/codex-swarm.md` + post-compaction `PreInvocation` reminder) & role-scoped anti-noise guardrails**, **strict fail-closed Git worktree isolation**, **live Codex quota monitoring**, and **global non-destructive Scheduled Auto-Archive (`7d` default idle freeze; executed history kept forever)**.

---

## Highlights

### 1. Right-Side Built-In Sidecar Conversation Workbench (`aux_pane`, Zero-Click Auto-Bind)
- **Zero-Click Conversation Auto-Binding (`sidecars/codex_swarm_board`)**:
  - Hosted natively via Antigravity's Sidecar runtime (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`), reading `window.sidecar.conversationId` from `/preload.js` for **zero-click automatic conversation binding**;
  - Supports **`window.sidecar.ui.toggleConversation`** for one-click cross-conversation navigation and `toggleAuxPane` for side-pane file inspection;
  - Resolves the exact same `plugin_data/codex-swarm` data directory as the MCP server via the shared `src/data-dir.mjs` helper, dispatches allowlisted UI actions through an in-process MCP bridge at `/api/tool`, syncs live updates via short-lived `/api/rev` revision polling (with bounded SSE `/api/events` and coordinator-side zero-polling auto-wake — the Sidecar runs a conditional 2s scan only while a plan is armed), and coordinates cross-process worker stops via persisted `stopRequestedAt` signals;
  - Also accessible directly via `[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)`; click **`⚙ Settings`** (or the live quota pill) at any time to manage live Codex quotas, global defaults vs per-conversation overrides, and resource reclamation.
- **4 Flicker-Free Sub-Views (WCAG AA `>= 4.5:1` Dark & Light Themes + 320px/420px Narrow-Pane Layout + `zh-CN` / `en`)**:
  - **`Overview`**: Mission goal card, collapsible checklist, active-task worker status badges, and team grid, with a default-collapsed **"Previous Tasks & Archived Subagents"** disclosure below for read-only snapshots and one-click per-worker archiving;
  - **`Live Feed`**: Native conversation bubble timeline + compact raw log mode with full expandable Codex command output (single command output capped at **8,000 chars** with Unicode/UTF-8-aware middle truncation and total UTF-8 byte count), reasoning traces, GFM markdown tables (single `agent_message` timeline event capped at **12,000 chars**; per-turn archived event payloads bounded by a **180 KiB** UTF-8 byte budget), smart auto-scroll, and a single-worker **`Enter` to send (`Shift+Enter` for newline)** same-task follow-up composer (archived workers stay read-only);
  - **`Workers`**: Current-task worker cards (complete multi-turn history up to **40,000 chars** per turn, clickable changed-file pills, per-card single-worker stop; click a worker card header to expand multi-turn details, and click **Open Chat Window** / **Follow up** to open its single-worker Live Feed composer), plus a default-collapsed historical/archived workers section below;
  - **`Graph`**: Pure native SVG organic star constellation with 10 animated honeybee species avatars, **always focused strictly on the current task's workers** (automatically hiding prior/archived bees), with drag & relayout controls.

### 2. Persistent Session Team, Per-Conversation Memory (`conversations/<cid>.json`) & Anti-Escape Governance
- **One Persistent Team Per Conversation (Fresh Workers Per New Task by Default)**: Each conversation owns one persistent team; subsequent tasks calling `codex_plan_create` automatically switch to **`add_workers`** mode to append fresh workers tailored to the new task (keeping prior history frozen/collapsed rather than reusing stale threads), while `codex_worker_send` is reserved for **same-task** follow-ups or rework.
- **Strict Per-Conversation Isolation & Fail-Closed Settings**: Each conversation's execution history, memory summary, and policy overrides are persisted independently in `plugin_data/codex-swarm/conversations/<cid>.json`. If a conversation settings record is corrupt or unreadable, plan creation/update/approval **fails closed with a retryable error** rather than silently falling back to global `auto` approval.
- **Executed-Task Filtering & Context Memory**:
  - Unlaunched empty `0/N` drafts are excluded from conversation memory and the task switcher (`#conv-plan-select`);
  - Calling `codex_list_models({ conversationId })` exposes `effectiveSettings`, `overrideActive`, and `conversationMemory` (prior goals, changed files, and concise findings) so the coordinator writes accurate handoff briefs for fresh workers without repeating solved exploration.
- **3-Layer Coordinator Anti-Escape & Role-Scoped Anti-Noise Guardrails (Under the Hood, Zero UI Clutter)**:
  - `hooks.json` + `hooks/sync-approval.mjs` enforce a code-level `PreToolUse` hard deny against native `invoke_subagent` (exempting host-exclusive `browser` / `image-generator`) and native `swarm` tools whenever a conversation has an active Codex Swarm team;
  - Always-on `rules/codex-swarm.md` plus a 1-time post-compaction `PreInvocation` reminder (`[CODEX_SWARM_SESSION_GUARD]` after `CHECKPOINT`) keep the coordinator strictly inside Codex Swarm even after 500k auto-compaction;
  - `src/codex-runner.mjs` injects role-scoped anti-noise and minimal-root-cause discipline (requiring zero-finding PASS excellence and `file:line` real-path evidence for auditors/testers).
- **Per-Conversation Policy Overrides & Safe Reset**: In the bound `aux_pane` Settings screen, toggle between **`Edit Global Defaults`** and **`Edit Session Overrides`** to customize approval mode, model selection mode, default model/effort, or whitelist/effort locks solely for that conversation, with a two-step inline confirmation for **`Reset Overrides`** showing the exact override count.

### 3. Dual-Mode Zero-Timeout Inline Approval Card (Create Team / Add Workers)
- **Built-In Dual-Mode Approve & Revision Controls**: `codex_plan_create` automatically distinguishes **`New Team` (`create_team`)** vs **`Add Workers` (`add_workers`, showing the persistent team context strip)** on a live-saving inline roster card:
  - **`✓ Approve & Create Team` / `✓ Approve & Add Workers`**: Flushes pending inline edits and calls `codex_plan_approve({ decision: "approve", launch: true })` to launch workers in `< 1s`; once launched, the card immediately settles with zero background polling, while the coordinator surfaces the official one-click chat pill `[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)` to open the right-side live workbench;
  - **`Reject` (inline feedback drawer)**:
    - Leave blank and click **`Confirm Reject & Stop`**: Marks the plan `cancelled` locally with **zero extra turns and zero wasted tokens**;
    - Enter feedback and click **`Request Revision ↑`**: Persists `decision: "revise"` and notifies the coordinator to generate a revised roster card; if host message delivery fails, the decision stays safely locked and displays an explicit **`Retry Notify`** button (retrying delivery only without re-submitting approval).
- **Optimistic Concurrency & Plan File Locking**: Both `codex_plan_update` and `codex_plan_approve` are serialized under a per-plan file lock (`withPlanLock`) with optimistic `expectedUpdatedAt` checks (`PLAN_REVISION_CONFLICT`), and initiating reject/revise immediately invalidates any in-flight draft autosave so stale saves can never reopen a settled card.

### 4. Native Codex CLI & Strict Git Worktree Isolation
- **CLI selection** always prefers the CLI bundled with Codex Desktop by default. If a Windows Store auto-update changes the installation path, the plugin refreshes its cached path and uses the new version on subsequent calls. On machines without Codex Desktop, it automatically falls back to `codex` on the system `PATH`.
- **The Codex status card in Settings** shows the active CLI version and source (Codex Desktop, Env Override, or System PATH). Hover over the version label to see the executable path. If the CLI is older than the version recorded in the local models cache, the card shows both versions and recommends updating or restarting Codex Desktop because some new models may be unavailable.
- **`NativeCodexClient`** runs the local `codex` binary (`codex.exe` on Windows) directly, forwarding each worker's `model`, `modelReasoningEffort`, `sandboxMode`, `workingDirectory`, `approvalPolicy: "never"`, and non-default `service_tier`.
- **Fail-Closed Git Worktree Isolation**:
  - `workspace: "inherit"` (read-only research/review) runs directly in `cwd`;
  - `workspace: "share"` / `"branch"` (file-editing authors) creates dedicated Git worktrees (`codex-swarm/<planShort>-<workerName>`) and persists `worktreePath` and `branch`;
  - **Never Silently Mutates the Main Repo**: If explicit `share`/`branch` worktree creation fails (for example due to Git `safe.directory` dubious ownership checks, an unborn repository with no commits, or a missing explicit `cwd` throwing `WORKING_DIRECTORY_MISSING`), the runner **refuses to run instead of silently falling back to the main working tree** and surfaces the exact Git stderr message.
- **Multi-Instance Leases & Cross-Process Stop**: Per-worker `AbortController` + disk heartbeat leases allow `codex_swarm_wait` to recover expired dead-PID leases cleanly to `interrupted`, while cross-process `stopRequestedAt` signals let right-side Sidecar stops cleanly abort workers owned by another process.

### 5. Global Non-Destructive Scheduled Auto-Archive (`7d` Default Idle Freeze + Permanent History + Dirty-Tree Safety)
- **Scheduled Auto-Archive (Never Deletes Executed History)**: Located inside the default-collapsed **`Scheduled Auto-Archive`** card in Settings (global schedule: **`1h` / `4h` / `24h` / `7d` (default)**, startup catch-up + 15-minute `.unref()` sweep). Scheduled sweeps, manual safe archiving, and per-worker archiving (`app_archive_worker`) release ledger-registered Codex sessions and clean/merged worktrees, compact verbose command logs, and stamp `archivedAt`/`memoryState: "archived"` while **permanently keeping all executed task and subagent history**.
- **Ironclad Safety Guarantees**:
  - **Never scans `~/.codex/sessions`**: Serially executes native `codex delete --force <UUID>` only on valid ledger-registered UUIDs;
  - **Archive-vs-Resume Mutex**: Acquires per-worker lease locks before archiving so active or concurrently resumed workers are never touched, and `claimWorkerLease` strictly blocks resuming archived workers (`WORKER_ARCHIVED`);
  - **0-Worker Abandoned Draft Convergence**: Expired unlaunched empty drafts / 0-worker ghost launches past TTL still converge cleanly while fresh drafts (< 15 min) and active tasks remain protected;
  - **Dirty Worktree Protection & Flag Validation**: Protects worktrees with uncommitted changes or unmerged commits by default (`reclaimSkipDirtyWorktrees: true`); explicit force-clean requires `dirtyWorktreesOnly: true` + `confirmedDirtyTargets` with two-step UI confirmation and rejects conflicting `dirtyWorktreesOnly: true` + `forceAllFinished: true` (`CONFLICTING_RECLAIM_FLAGS`).

---

## Core MCP Toolset (9 Core Tools, `eager: true`)

| Tool | Purpose |
| :--- | :--- |
| `codex_list_models` | Read the newest-first local Codex catalog, conversation-scoped `effectiveSettings`, and cross-turn `conversationMemory` |
| `codex_plan_create` | Create a conversation-scoped plan and render the zero-timeout live-saving inline approval & revision card |
| `codex_plan_approve` | Atomically approve, request revision, or cancel a plan with `expectedUpdatedAt` concurrency checks; supports one-step `launch: true` |
| `codex_swarm_run` | Enforce approval gate, allocate strict Git worktrees, and launch all Codex workers concurrently (`< 1s` return) |
| `codex_swarm_wait` | Hybrid event-driven wait (max 45s): wakes immediately via in-process `EventEmitter` events for local workers, and uses a lightweight 250ms short-poll on disk state for remote-process workers and expired dead-PID lease recovery |
| `codex_worker_send` | Resume a worker's `threadId` via `codex.resumeThread()` for follow-up turns (callable from both coordinator & UI) |
| `codex_worker_stop` | Immediately abort one or all workers via `AbortController` and cross-process `stopRequestedAt`, with optional `cleanupWorktree: true` |
| `codex_worker_status` | Query live status, activity, `threadId`, token usage, worktree branch, and changed files |
| `codex_reclaim_resources` | Reclaim finished Codex sessions, clean worktrees, stale unlaunched drafts, or dirty worktrees (`dirtyWorktreesOnly: true`) |

> Additional tools include `codex_get_settings` / `codex_set_settings` (supporting `scope: "global" | "conversation"` and `resetConversationOverrides: true`), `codex_plan_update` (live inline roster autosave), and internal UI tools (`app_get_dashboard_state`, `app_get_plan_status`, `app_refresh_codex_status`, `app_archive_worker`).

---

## Prerequisites

- **Google Antigravity** (with Plugins, MCP Apps, and Plugin Sidecars support)
- **Node.js** `>= 20` (`v22+` / `v24+` recommended)
- Sign in to **Codex Desktop** or install the **Codex CLI** on your system `PATH` and run `codex login`. The plugin expects valid local credentials and `~/.codex/models_cache.json`.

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

### Local Build, Atomic Upgrade Sync & Verification

Prebuilt single-file UI bundles (`ui/app.html`, `ui/approval-card.html`) are committed in the repository. When developing locally or upgrading from source (`ui-src/`, `src/`, `sidecars/`), keep your checkout in a **separate dev clone directory** (for example `D:\dev\antigravity-codex-swarm` or `~/dev/antigravity-codex-swarm` — never equal to or nested with your installed plugins directory) and use the built-in atomic staged sync script `scripts/sync-plugin.mjs`:

- `scripts/sync-plugin.mjs` stages all files inside `os.tmpdir()` (outside `~/.gemini/config/plugins/` so Antigravity's plugin watcher never mis-discovers the staging folder), verifies 100% SHA-256 parity, and runs `node --check` on every staged `.mjs`/`.js` file **before touching the installed target directory**;
- After publishing, it cleans up removed managed files and now-empty managed subdirectories using `.codex-swarm-manifest.json`, while leaving `node_modules/` untouched and skipping `.git/`.

**Windows (PowerShell 5.1+):**
```powershell
# Run from your separate local dev clone directory (not inside ~/.gemini/config/plugins/codex-swarm)
# 1. Rebuild single-file UI bundles (requires devDependencies)
npm.cmd run build:ui
if ($LASTEXITCODE -ne 0) { throw "build:ui failed" }

# 2. Preview planned file sync & stale manifest cleanup (optional)
node scripts/sync-plugin.mjs --dry-run

# 3. Atomically stage, verify (SHA-256 + node --check), and sync into the installed plugin directory
node scripts/sync-plugin.mjs
if ($LASTEXITCODE -ne 0) { throw "sync-plugin failed" }

# 4. Verify installed version (both should print 2.8.0)
$dst = "$env:USERPROFILE\.gemini\config\plugins\codex-swarm"
(Get-Content (Join-Path $dst 'plugin.json')  -Raw | ConvertFrom-Json).version
(Get-Content (Join-Path $dst 'package.json') -Raw | ConvertFrom-Json).version
```

**macOS / Linux:**
```bash
# Run from your separate local dev clone directory
npm run build:ui
node scripts/sync-plugin.mjs --target ~/.gemini/config/plugins/codex-swarm
```

> **Reload Antigravity**: After installing or syncing an update (especially updates to the MCP server or `sidecars/codex_swarm_board`), run **Reload Window** or restart Antigravity so the updated Sidecar and MCP server processes load cleanly.

---

## Usage

1. **Configure Defaults, Session Overrides & Monitor Quota in Right-Side Settings**:
   - Open **`Codex Swarm`** in the right auxiliary pane and click **`⚙ Settings`** (or the topbar quota pill) to inspect Codex plan status and `5h`/`7d` + model-specific quota windows;
   - Switch between **`Edit Global Defaults`** and **`Edit Session Overrides`** to configure **Launch Approval** (`Confirm | Auto-Run`), **Model Strategy** (`Unified Model | Agent Auto`), per-model reasoning efforts, and UI locale (`EN / ZH`), or expand **`Scheduled Auto-Archive`** when needed (`1h / 4h / 24h / 7d (default)`).
2. **Confirm Mode (Default)**:
   ```text
   /codex-swarm Refactor auth middleware and add integration tests
   ```
   Review or edit workers inline on the live-saving roster card (Create Team or Add Workers to the conversation's persistent team), then click **`✓ Approve & Create Team`** / **`✓ Approve & Add Workers`** to start immediately or **`Reject`** to either stop cleanly or send revision feedback.
3. **Zero-Click Conversation Workbench in the Right Sidecar Pane**:
   - Open the right auxiliary **`Codex Swarm`** pane to bind automatically to the current conversation: monitor `Overview`, `Live Feed` (with single-worker `Enter` follow-ups / `Shift+Enter` newline), `Workers`, and `Graph`, switch across executed turns (`Resumable` / `Archived`), or configure conversation-specific policy overrides in Settings.
4. **Auto-Run Mode**:
   ```text
   /codex-swarm --auto Fix edge cases in parser and formatter with cross-model verification
   ```

---

## Project Structure

```text
antigravity-codex-swarm/
├── plugin.json                            # Antigravity plugin manifest (v2.8.0)
├── mcp_config.json                        # stdio MCP server configuration (9 eager core tools)
├── hooks.json                             # SessionStart / PreToolUse / PreInvocation / PostToolUse session guard & sync hooks
├── hooks/sync-approval.mjs                # Active conversation tracking, PreToolUse anti-escape deny, post-compaction guard & approval sync
├── rules/codex-swarm.md                   # Always-on coordinator boundary rule (survives 500k compaction; scoped to active-team chats)
├── sidecars/codex_swarm_board/
│   ├── sidecar.json                       # Right-side aux_pane Sidecar manifest (SIDECAR_UI_ENTRYPOINT_AUX_PANE)
│   └── main.mjs                           # Sidecar HTTP server, /api/rev revision sync, auto-wake, bounded SSE /api/events & /api/tool bridge
├── skills/codex-swarm/SKILL.md            # Direct-connect /codex-swarm coordinator & inline approval workflow
├── src/
│   ├── data-dir.mjs                       # Single shared plugin_data/codex-swarm resolver for MCP, Sidecar & hooks
│   ├── models.mjs                         # Newest-first version sorting & fault-tolerant single-group catalog loader
│   ├── router.mjs                         # Global lock, agent_auto whitelist, effort locks & 7d archive-first default TTL
│   ├── store.mjs                          # PID-aware locks w/ heartbeat renewal, fail-closed JSON reads & plan/worker locks
│   ├── codex-binary.mjs                   # Desktop-first CLI lookup, automatic path cache refresh & system PATH fallback
│   ├── codex-exec-client.mjs              # Dependency-free NativeCodexClient for direct Codex CLI execution
│   ├── codex-runner.mjs                   # Worker execution, strict worktrees, 180 KiB UTF-8 budget & cross-PID stop
│   ├── codex-status.mjs                   # CLI source & version lag alerts, local Codex auth, 5h/7d & extraLimits quotas
│   ├── reclaimer.mjs                      # Archive-first reclaimer (in-lock TTL recompute, 0-worker convergence & dirty protection)
│   └── server.mjs                         # MCP server, toolset & inline approval card MCP App resource
├── ui-src/
│   ├── i18n.js                            # 100% parity zh-CN / en localization dictionaries
│   ├── tokens.css                         # Dala dark/light WCAG AA theme tokens & 320px/420px responsive layout
│   ├── bee-avatars.js                     # 10 animated honeybee species SVGs & Queen Bee logo
│   ├── feed-utils.js                      # Multi-turn aggregation, live activity parsing & compact log builders
│   ├── shared.js                          # Shared model picker & inline roster editor helpers
│   ├── app.js                             # Right-side Sidecar workbench (zero-click auto-bind + /api/rev sync + 4 views + Settings)
│   └── approval-card.js                   # Zero-timeout inline approval/revision card (expectedUpdatedAt + Retry Notify)
├── ui/                                    # Prebuilt self-contained single-file HTML bundles (strict CSP safe)
├── scripts/
│   ├── build-ui.mjs                       # esbuild single-file HTML bundler
│   └── sync-plugin.mjs                    # os.tmpdir() atomic staged sync, SHA-256/syntax preflight & manifest cleanup
└── tests/                                 # Backend concurrency/isolation/Sidecar & Chrome visual/contrast/overflow E2E suite
```

---

## License

[MIT](./LICENSE)
