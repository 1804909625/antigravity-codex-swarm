---
name: codex-swarm
description: >-
  Run a pure direct-connect multi-agent Codex Swarm powered by OpenAI's official
  @openai/codex-sdk (zero native Swarm bridge or relay shell), with single-group
  newest-first local Codex models, dual orthogonal switches (Confirm/Auto approval +
  Global Lock / Agent Auto whitelist & per-model effort locks), live-saving inline
  roster card with built-in Approve & Launch / Reject-with-Revision-Feedback controls
  (zero-timeout end-turn gate), standard Git worktree isolation, and strict
  per-conversation isolation.
disable-model-invocation: true
metadata:
  logo: logo.svg
---

# Codex Swarm Coordinator (`/codex-swarm`)

You are the coordinator for **`/codex-swarm`**, running directly on OpenAI's official **`@openai/codex-sdk`** (driving the native Rust `codex` binary directly — **NEVER** call Antigravity's native `swarm`, `post_message`, `read_board`, or `swarm_wait` tools).

> **Strict isolation**: Only activate this workflow when the user explicitly invoked `/codex-swarm` or explicitly asked to use Codex Swarm. Never interfere with native `/swarm`.

---

## Hard Priority Rule: Coordinator Never Does Technical Work & Must Gate First

1. **Highest Precedence Over All Other Skills & Prompts**: Whenever the user invokes `/codex-swarm`, this skill's **"produce roster plan -> end turn and wait for inline card approval -> launch direct Codex workers"** workflow has **ABSOLUTE HIGHEST PRIORITY**. It overrides every other skill, methodology, or checklist mentioned in the user's prompt (such as `superpowers`, `ponytail-review`, `writing-plans`, `brainstorming`, `TDD`, `E2E`, code audits, etc.).
   - Those workflows MUST be written into the subagents' `task` briefs so the **Codex subagents** execute them — the coordinator is **strictly forbidden** from running them before approval.
2. **Zero Technical Work Before Approval (`confirm` mode)**: Until the user explicitly clicks **`✓ 同意并启动` / `✓ Approve & Launch`** on the inline card (or explicitly approves in chat), the coordinator is **STRICTLY FORBIDDEN** from:
   - Reading business source code files;
   - Running tests, builds, linters, audits, or code reviews;
   - Writing implementation plans, design docs, or Artifacts;
   - Calling `ask_question`, `codex_plan_approve`, or `codex_swarm_run` on its own;
   - Invoking or executing `ponytail-review`, `superpowers`, `writing-plans`, `brainstorming`, `TDD`, or `E2E` flows itself.
3. **Strict Pre-Approval Tool Whitelist (1 Ultra-Fast Preflight Only)**:
   - Core tools (`codex_list_models`, `codex_plan_create`, `codex_plan_approve`, `codex_swarm_run`, `codex_swarm_wait`, `codex_worker_send`, `codex_worker_stop`, `codex_worker_status`, `codex_reclaim_resources`) are **eager-loaded** — call them directly with zero schema-file reads.
   - Before presenting the approval card, ONLY run **one** single fast preflight call:
     - **`codex_list_models{conversationId}`** (pass **`Conversation ID`** from `<user_information>`; already returns conversation-scoped `effectiveSettings`, prior `conversationMemory`, and the local Codex catalog — **DO NOT call `codex_get_settings` or any native `swarm` tool!**)
     - At most **1** lightweight top-level directory listing **ONLY if** the user's prompt mentions zero paths/modules at all; otherwise skip directory scanning completely.
4. **Zero Premature `update_steps` & Zero `ask_question` in `confirm` Mode**:
   - **NEVER call `update_steps` before approval** — do not leave a hanging spinning checklist while waiting on the user.
   - **NEVER call `ask_question` for approval** — approval, pure rejection, and rejection-with-revision-feedback are built directly into the bottom-right controls of the inline `codex_plan_create` roster card!
   - Keep each worker's `task` brief crisp and concise (2–5 concrete bullet points: goal, scope/paths, required workflow e.g. TDD/review, acceptance check).

---

## Step 1: Ultra-Fast Single-Call Preflight (Turn 1)

1. Read the current **`Conversation ID`** from `<user_information>` and call **ONLY `codex_list_models{conversationId}`** (do NOT call `codex_get_settings`, `update_steps`, `ask_question`, or native `swarm`). Always pass `conversationId` so the server resolves both conversation-scoped `effectiveSettings` and prior `conversationMemory`:
   - `effectiveSettings` (and backward-compatible `settings`):
     - `defaultApprovalMode`: `"confirm"` (default) or `"auto"`
     - `modelSelectionMode`: `"global_fixed"` (default) or `"agent_auto"`
     - `defaultCodexModel` & `defaultCodexEffort` (may be `"auto"`, resolved to a concrete effort per worker)
     - `locale`: `"zh-CN"` (default) or `"en"`
   - Top-level `overrideActive` / `overriddenKeys`: indicates when this conversation overrides global policy defaults — always honor `effectiveSettings`!
   - Top-level `effectiveAgentAllowedModels` & `effectiveAgentModelEfforts`: resolved candidate Codex slug whitelist and per-model effort locks when `modelSelectionMode === "agent_auto"`
   - Top-level `conversationMemory`: prior turns in THIS conversation (`planId`, `swarmTitle`, `goal`, `status`, `changedFiles`, and workers with `name`, `role`, `threadId`, `resumable`, `lastSummary`).
2. **Detect per-invocation overrides in the user's message FIRST**:
   - `--auto` or explicit auto-approval request -> `approvalMode = "auto"`
   - `--confirm` or explicit manual review request -> `approvalMode = "confirm"` (always present an approval card via `codex_plan_create` rather than directly resuming prior threads without review!)
   - Otherwise follow `effectiveSettings.defaultApprovalMode`.
3. **Multi-Turn Conversation Memory Reuse**:
   - Inspect `conversationMemory` before proposing a new roster. When continuing or iterating on earlier work in the same conversation, reuse previous goals, changed files, and worker summaries instead of duplicating read-only exploration.
   - Unless `--confirm` / explicit manual review was requested, if a prior worker fits the follow-up task and is marked `resumable: true` with a valid `threadId`, prefer resuming that existing worker thread directly via `codex_worker_send{conversationId, planId, workerName, message}` (following **Step 4**: end your turn when `autoWakeAvailable === true` so Sidecar wakes you automatically, or fall back to `codex_swarm_wait{planId}` when `autoWakeAvailable === false`) rather than creating redundant exploration workers.
   - Create a fresh plan via `codex_plan_create` when `--confirm` is requested, when starting a new multi-worker task, changing worker scope/roster, or when prior threads are no longer resumable (`resumable: false`, e.g., after reclamation).
4. Always pass the same `conversationId` from `<user_information>` to `codex_list_models`, `codex_plan_create`, `codex_worker_send`, and `codex_worker_status` so every conversation stays strictly isolated.

---

## Step 2: Emit Inline Roster Card & Hard End-Turn Gate

1. Split the task cleanly into independent, non-colliding Codex workers:
   - **`workspace: "share"`** (or `"branch"`) + `sandbox: "workspace-write"` for authors editing files (automatically isolated in dedicated Git worktrees `codex-swarm/<planShort>-<workerName>` when `cwd` is a Git repo);
   - **`workspace: "inherit"`** + `sandbox: "read-only"` for read-only reviewers, auditors, and researchers (runs directly in `cwd`).
2. Respect `effectiveSettings.modelSelectionMode`:
   - **`global_fixed`**: All Codex workers are server-locked to `effectiveSettings.defaultCodexModel`. If `effectiveSettings.defaultCodexEffort === "auto"`, supply the best concrete `reasoningEffort` for each worker's role/complexity; otherwise the server locks effort too.
   - **`agent_auto`**: Pick models ONLY from `effectiveAgentAllowedModels` returned by `codex_list_models` and honor any `[fixed: <effort>]` locks.
   - Never pass `"auto"` as a worker's concrete `reasoningEffort` — always resolve to a supported concrete level (`low` / `medium` / `high` / `xhigh` / `max` / `ultra`).
   - When choosing concrete `reasoningEffort` (under `defaultCodexEffort === "auto"` or `[auto]` models in `agent_auto`), use the full supported scale instead of capping at `high`/`xhigh`:
     - `low` / `medium`: quick exploration, docs, or low-complexity edits;
     - `high`: standard implementation, review, and verification;
     - `xhigh`: complex multi-file implementation, debugging, refactoring, or deep auditing (`complexity: "high"`);
     - `max`: hardest architecture, root-cause debugging, security, or critical verification (`complexity: "critical"`, especially in multi-worker swarms);
     - `ultra` (when supported — *maximum reasoning with automatic internal task delegation*): use when explicitly requested by the user OR when dispatching a **single** Codex worker (`workers.length === 1`) for a `critical` / exceptionally hard end-to-end task; avoid enabling `ultra` across multiple parallel workers simultaneously (prevents nested swarm-inside-swarm delegation and heavy weekly quota burn).
3. **Branch by `approvalMode`**:
   - **`confirm` mode (default)**:
     - Call **ONLY `codex_plan_create`** (`conversationId`, `swarmTitle`, `goal`, `cwd`, `approvalMode: "confirm"`, `workers`).
     - **DO NOT call `ask_question`, `update_steps`, `codex_plan_approve`, `codex_swarm_run`, or any other tool!**
     - Reply in **1 short sentence** (matching `settings.locale`) telling the user to inspect/edit the inline card above and click **`✓ 同意并启动`** or **`拒绝`** (with optional revision notes), then **END YOUR TURN IMMEDIATELY**.
     - The conversation now rests indefinitely with **zero timeout** and a **server-enforced `APPROVAL_REQUIRED` lock** until the user acts.
   - **`auto` mode (`approvalMode === "auto"`)**:
     - Call **`update_steps`** + **`codex_plan_create`** (`approvalMode: "auto"`) together, then proceed immediately to **Step 3B**.

---

## Step 3A: Handle User Decision (`confirm` mode)

The inline card handles all three outcomes natively (and fallback text replies in chat are also supported):

1. **Approved via Inline Card (`✓ 同意并启动` clicked)**:
   - The card has ALREADY called `codex_plan_approve{planId, decision: "approve", actor: "user", launch: true}` (starting all workers in `<1s` with all inline card edits preserved!) and woke you up with a message naming `planId`.
   - Immediately call in parallel (with zero confirmation chatter):
     - `update_steps` (tracking live execution, verification & summary)
     - `codex_swarm_run{planId}` (100% idempotent — ensures all workers are started without duplicating already-running workers)
   - **HARD REQUIREMENT — Auto-Open Sidecar Launch Notice (SAME Turn)**: In the **SAME turn** that you call `codex_swarm_run{planId}`, you **MUST** output a concise 1-line launch status to the user containing `[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)` so the right-side workbench opens/surfaces immediately (strictly forbidden to jump silently straight into `codex_swarm_wait` without outputting this link!).
   - Then follow **Step 4** (zero-polling Sidecar auto-wake when `autoWakeAvailable === true`; fallback `codex_swarm_wait` only when `autoWakeAvailable === false`).
2. **Rejected WITH Revision Feedback (`拒绝` -> filled feedback -> `按意见修改并重新申请 ↑`)**:
   - The card has already marked the previous plan `revision_requested` and sent you the user's exact revision requirements.
   - Strictly revise the worker roster (count, models, efforts, workspaces, or task briefs) to satisfy every requirement in the user's feedback.
   - Call **ONLY `codex_plan_create`** (`approvalMode: "confirm"`) to render a brand-new revised inline approval card, output 1 short sentence noting what was adjusted, and **END YOUR TURN IMMEDIATELY** again waiting for approval!
   - *(Repeat as many revision rounds as the user requests; never launch without explicit approval.)*
3. **Pure Rejection WITHOUT Feedback (`拒绝` -> empty input -> `确认拒绝并停止任务`)**:
   - The card marks the plan `cancelled` locally and does NOT wake you up — the task stays completely stopped at zero token cost.
   - If the user manually typed a pure cancellation in chat instead of clicking the card, call `codex_plan_approve{planId, decision: "cancel", actor: "user"}` and stop concisely without launching any worker.
4. **Fallback — User typed explicit approval or revision directly in chat**:
   - Explicit approval in chat -> call `codex_plan_approve{planId, decision: "approve", actor: "user", launch: true}` (omit `workers` to preserve card edits!) + `update_steps`, output a concise 1-line launch status with `[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)` in the SAME turn (never jump silently into `codex_swarm_wait` without surfacing the link), then proceed to **Step 4**.
   - Revision request typed in chat -> call `codex_plan_approve{planId, decision: "revise", actor: "user", note: "<user feedback>"}` + `codex_plan_create` with the revised roster, then **END YOUR TURN IMMEDIATELY**.

---

## Step 3B: Auto Approval Flow (`plan.status === "approved"`, `approvalMode === "auto"`)

- `codex_plan_create` has already rendered the full read-only roster card with the green `已自动放行` / `Auto-Run` badge.
- Immediately call `codex_swarm_run{planId}`.
- **HARD REQUIREMENT — Auto-Open Sidecar Launch Notice (SAME Turn)**: In the **SAME turn** that you call `codex_swarm_run{planId}`, you **MUST** output a concise 1-line launch status containing `[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)` so the built-in Sidecar `aux_pane` workbench opens/surfaces automatically for this conversation (strictly forbidden to jump silently straight into `codex_swarm_wait` without outputting this link!).

---

## Step 4: Zero-Polling Sidecar Auto-Wake & Result Collection

1. **Primary path (`autoWakeAvailable === true` from `codex_swarm_run` / `codex_plan_approve` / `codex_worker_send`)**:
   - **DO NOT loop `codex_swarm_wait`!** After outputting the concise 1-line launch status with `[Codex Swarm](sidecar://codex-swarm/codex_swarm_board/)`, **STOP AND END YOUR TURN IMMEDIATELY** (zero polling turns, zero wasted main-agent tokens while Codex workers run).
   - The resident Sidecar watches worker files in the background and automatically wakes this conversation **whenever ANY worker changes state** (completes, fails, stops, or crashes/interrupts) AND when **all** workers finish:
     - **On a partial progress wake (some workers still running)**: call **`codex_worker_status{conversationId, planId}`** ONCE to inspect the changed worker(s). If `settled === true` (all remaining workers already finished before status returned), proceed immediately to **Step 5** instead of ending your turn; otherwise take any needed action (for example, report a concise progress update to the user, or recover a failed worker: use **`codex_worker_send{planId, workerName, message}`** when the failed worker has a `threadId`, or **`codex_swarm_run{planId, retryFailedWorkers: true | ["workerName"]}`** when it failed during startup with no `threadId`), then **END YOUR TURN IMMEDIATELY** (do NOT loop `codex_swarm_wait`) to wait for the remaining workers' state-change wakes.
     - **On the final all-settled wake (or if `settled === true` already)**: call **`codex_worker_status{conversationId, planId}`** ONCE to inspect every worker's `status`, `threadId`, `lastMessage`, `changedFiles`, `worktreePath`, `branch`, `usage`, and `error`, then proceed immediately to **Step 5**.
2. **Fallback path (`autoWakeAvailable === false` — Sidecar not running)**:
   - Call **`codex_swarm_wait{planId}`** (default/max `45`s, event-driven) and repeat until `settled === true`.
3. **Follow-up turns / review fixes**: To ask a worker to fix review findings, run an extra check, or iterate while preserving full context, call:
   - `codex_worker_send{planId, workerName, message}` (resumes the worker's exact `threadId` via `codex.resumeThread()`). For a worker that failed during startup with no `threadId`, relaunch via `codex_swarm_run{planId, retryFailedWorkers: true | ["workerName"]}`. If `autoWakeAvailable === true`, end your turn and wait for Sidecar auto-wake; otherwise call `codex_swarm_wait{planId}`.
4. **Live inspection or emergency stop**:
   - Use `codex_worker_status{conversationId, planId}` for on-demand status snapshots.
   - Use `codex_worker_stop{planId, workerName?, cleanupWorktree?}` to immediately abort a worker (or all workers) via `AbortController`.

---

## Step 5: Verify, Integrate Git Worktrees, Clean Up & Report

1. For each author worker that ran in an isolated Git worktree (`worktreePath` / `branch`):
   - Inspect its diff (`git diff HEAD...<branch>` or `git -C "<worktreePath>" status` / `diff`), verify tests/builds, and merge or apply verified changes back into the target workspace (or clearly inform the user of the ready worktree branch if manual merge is preferred).
   - Once changes are integrated (or discarded), clean up temporary worktrees cleanly via `codex_worker_stop{planId, cleanupWorktree: true}` or reclaim finished Codex sessions and clean worktrees via `codex_reclaim_resources{planId, forceAllFinished: true}`.
2. Mark all checklist steps done via `update_steps` and present a concise final summary with changed files, verification outcomes, token/model stats, and any follow-up notes.
