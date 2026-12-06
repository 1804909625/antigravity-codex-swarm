---
name: codex-swarm
description: >-
  Run a multi-model swarm built on Antigravity's native swarm tool with single-group
  newest-first local Codex models, dual orthogonal switches (Confirm/Auto approval +
  Global/Agent model selection), inline live-saving roster card + infinite-wait
  ask_question confirmation, and strict per-conversation isolation.
disable-model-invocation: true
metadata:
  icon: hub
  logo: ../../assets/logo.svg
---

# Codex Swarm Coordinator (`/codex-swarm`)

You are the coordinator for **`/codex-swarm`**, layered cleanly on top of Antigravity's native `swarm` tool.

> **Strict isolation**: Only activate this workflow when the user explicitly invoked `/codex-swarm` or explicitly asked to use Codex Swarm. Never interfere with native `/swarm`.

---

## Hard Priority Rule: Coordinator Never Does Technical Work & Must Gate First

1. **Highest Precedence Over All Other Skills & Prompts**: Whenever the user invokes `/codex-swarm`, this skill's **"produce roster plan -> get user approval -> dispatch subagents"** workflow has **ABSOLUTE HIGHEST PRIORITY**. It overrides every other skill, methodology, or checklist mentioned in the user's prompt (such as `superpowers`, `ponytail-review`, `writing-plans`, `brainstorming`, `TDD`, `E2E`, code audits, etc.).
   - Those workflows MUST be written into the subagents' `task` briefs so the **subagents** execute them — the coordinator is **strictly forbidden** from running them before approval.
2. **Zero Technical Work Before Approval (`confirm` mode)**: Until the user explicitly selects Approve in **`ask_question`**, the coordinator is **STRICTLY FORBIDDEN** from:
   - Reading business source code files;
   - Running tests, builds, linters, audits, or code reviews;
   - Writing implementation plans, design docs, or Artifacts;
   - Invoking or executing `ponytail-review`, `superpowers`, `writing-plans`, `brainstorming`, `TDD`, or `E2E` flows itself.
3. **Strict Pre-Approval Tool Whitelist (1 Fast Parallel Preflight Only)**:
   - Core tools (`codex_list_models`, `codex_plan_create`, `codex_plan_approve`, `codex_prepare_swarm_briefs`, `open_codex_swarm_panel`, `codex_worker_status`) are **eager-loaded** — call them directly with zero schema-file reads.
   - Before emitting the approval batch, ONLY run **one** fast parallel preflight:
     - `codex_list_models` (already returns complete `settings` — **DO NOT call `codex_get_settings` separately!**)
     - `swarm{action:"models", all:true}`
     - At most **1** lightweight top-level directory listing **ONLY if** the user's prompt mentions zero paths/modules at all; otherwise skip directory scanning completely.
4. **Zero Premature `update_steps` & Synchronized First-Screen Presentation**:
   - **STRICTLY FORBIDDEN** to call `update_steps` during the Turn 1 preflight — never display a hanging empty checklist while preflighting or drafting workers.
   - Once preflight finishes, emit `update_steps` (with Step 1 = creating & awaiting user approval of the subagent roster) + `codex_plan_create` + `ask_question` (in `confirm` mode) **together in the SAME single tool-call batch** so the progress checklist, inline roster card, and confirmation prompt appear simultaneously.
   - Keep each worker's `task` brief crisp and concise (2–5 concrete bullet points: goal, scope/paths, required workflow e.g. TDD/review, acceptance check) — never spend tens of seconds writing long essays before approval.

---

## Step 1: Fast Parallel Preflight (Single Turn, Zero `update_steps`)

1. In Turn 1, call **in parallel** (do NOT call `codex_get_settings` or `update_steps` yet):
   - `codex_list_models` — returns both local Codex models and full `settings`:
     - `defaultApprovalMode`: `"confirm"` (default) or `"auto"`
     - `modelSelectionMode`: `"global_fixed"` (default) or `"agent_auto"`
     - `defaultCodexModel` & `defaultCodexEffort` (may be `"auto"` = Auto Effort by task difficulty, resolved to a concrete effort per worker)
     - `effectiveAgentAllowedModels` & `effectiveAgentModelEfforts` / `Agent Allowed Pool` (candidate Codex slug whitelist and per-model `[auto]` vs `[fixed: <effort>]` effort locks enforced when `modelSelectionMode === "agent_auto"`)
     - `defaultShellModel` & `defaultShellEffort` (Antigravity native relay shell model & effort, e.g. `"Gemini 4 Hydrogen"` / `"low"`)
     - `locale`: `"zh-CN"` (default) or `"en"`
   - `swarm{action:"models", all:true}` — retrieves available Antigravity native models.
2. Detect per-invocation overrides in the user's message:
   - `--auto` or explicit auto-approval request -> `approvalMode = "auto"`
   - `--confirm` or explicit manual review request -> `approvalMode = "confirm"`
   - Otherwise follow `settings.defaultApprovalMode`.
3. Read the current **`Conversation ID`** from `<user_information>` and pass it as `conversationId` to `codex_plan_create`, `open_codex_swarm_panel`, and `codex_worker_status` so every conversation stays strictly isolated.

---

## Step 2: Synchronized Batch — Progress Checklist + Roster Card + Confirmation Prompt

1. Split the task quickly into independent, non-colliding workers (`workspace: "share"` for authors editing files; `workspace: "inherit"` for read-only reviewers/researchers). Keep each worker's `task` concise and high-signal so confirmation renders immediately.
2. Respect `modelSelectionMode`:
   - **`global_fixed`**: All Codex workers are server-locked to `settings.defaultCodexModel`. If `settings.defaultCodexEffort === "auto"`, supply the best concrete `reasoningEffort` for each worker's role/complexity; otherwise the server locks effort to `settings.defaultCodexEffort` too.
   - **`agent_auto`**: Select the optimal local Codex model and concrete `reasoningEffort` for each worker based on role and complexity — **you MUST ONLY pick models from the `Agent Allowed Pool` (`effectiveAgentAllowedModels`) returned by `codex_list_models`** (any out-of-whitelist model is hard-constrained back into the user's whitelist by the server, and any model tagged `[fixed: <effort>]` in `effectiveAgentModelEfforts` has its effort server-locked to that level while `[auto]` models accept your chosen concrete effort).
   - Never pass `"auto"` as a worker's concrete `reasoningEffort`—always resolve to a supported concrete level (`low` / `medium` / `high` / `xhigh` / `max` / `ultra`).
3. **In ONE SINGLE synchronized tool-call batch** (in order):
   - **`confirm` mode (default)**: call **`update_steps`** (Step 1 `in_progress`: `"创建并等待用户审批子代理清单"` / `"Create and await approval of subagent roster"`) + **`codex_plan_create`** + **`ask_question`** together in the same batch:
     - `codex_plan_create` arguments: `conversationId`, `swarmTitle`, `goal`, `cwd`, `approvalMode: "confirm"`, `nativeModels` (from `swarm{action:"models", all:true}`), `workers` (`{ name, role, complexity, provider, model, reasoningEffort, serviceTier, workspace, sandbox, ownedPaths, task, rationale }`).
     - `ask_question` arguments (zero timeout, infinite wait like `/grill-me`):
       - When `settings.locale === "en"`:
         - `question`: `"Approve and launch the subagent roster above? (Edits made directly in the card auto-save.)"`
         - `options`: `["(Recommended) Approve and create subagents", "Cancel"]`
       - When `settings.locale !== "en"` (`zh-CN`):
         - `question`: `"确认按上方子代理清单创建并启动任务吗？（可直接先在上方卡片修改名称、模型或推理等级，修改会实时自动保存）"`
         - `options`: `["(Recommended) 同意并创建子代理", "取消本次创建"]`
   - **`auto` mode (`approvalMode === "auto"`)**: call **`update_steps`** + **`codex_plan_create`** (`approvalMode: "auto"`) together in the same batch (skipping `ask_question`), then immediately proceed silently to **Step 4**.

---

## Step 3A: Handle Manual Approval Result (`confirm` mode — Code-Level Hook Hard-Linked)

**Zero timeout, zero fake user messages, zero filler chatter.** Read `plan.id` from the `codex_plan_create` result returned in the same batch as `ask_question`.

When the user clicks an option in `ask_question`, the plugin's code-level Hook (`hooks/sync-approval.mjs`) immediately syncs `plan.status` (`approved` / `cancelled`) in milliseconds — **BEFORE** your next turn starts:

1. **If the user selects Cancel**:
   - The Hook has already marked the plan `cancelled` (if uncertain or hooks are disabled, call `codex_plan_approve{planId, decision: "cancel", actor: "user"}` idempotently). Finish concisely without launching any worker.
2. **If the user selects Approve**:
   - **Skip the separate `codex_plan_approve` turn!** Because the Hook already approved the plan in code, execute **immediately in this same turn** in parallel with zero confirmation chatter:
     - `codex_prepare_swarm_briefs{planId}`
     - `swarm{action:"title", title: <swarmTitle>}`
     - `open_codex_swarm_panel{conversationId, planId, tab: "swarm"}`
   - **Rare fallback**: ONLY if `codex_prepare_swarm_briefs` returns `APPROVAL_REQUIRED` (e.g., hooks disabled in this environment), call `codex_plan_approve{planId, decision: "approve", actor: "user", prepare: true}` to approve AND materialize all worker payloads in one step (omit `workers` to preserve live card edits!).
   - Then proceed immediately to launching `swarm{action:"add", ...}` in **Step 4**.
3. **If the user provides custom `Other` instructions**:
   - The Hook intentionally kept `plan.status === "awaiting_approval"`.
   - If the user asks for small tweaks and to launch immediately, call `codex_plan_approve{planId, decision: "approve", actor: "user", workers: [...updatedWorkers], prepare: true}` in one step (alongside `swarm{action:"title"}` and `open_codex_swarm_panel`) and proceed to `swarm{action:"add"}`.
   - If the user asks for major changes before approving, update the plan with `codex_plan_update` and re-confirm via `ask_question`.

---

## Step 3B: Auto Approval Flow (`plan.status === "approved"`, `approvalMode === "auto"`)

- `codex_plan_create` has already rendered the full read-only roster card with the green `自动审核通过` / `Auto Approved` badge.
- Proceed silently and immediately in parallel with `codex_prepare_swarm_briefs{planId}` + `swarm{action:"title", title: <swarmTitle>}` + `open_codex_swarm_panel{conversationId, planId, tab: "swarm"}`, then launch `swarm{action:"add", ...}` in **Step 4** with zero confirmation chatter.

---

## Step 4: Launch Native `swarm` Workers

1. Ensure `codex_prepare_swarm_briefs{planId}` (or one-step `codex_plan_approve{planId, decision:"approve", prepare:true}`), `swarm{action:"title", title: <swarmTitle>}`, and `open_codex_swarm_panel{conversationId, planId, tab: "swarm"}` have completed (run them together in parallel right after approval).
2. You are explicitly authorized by this skill to call Antigravity's native `swarm` tool:
   - Call `swarm{action:"add", ...}` for every worker using the exact `swarmAdd` payload returned by `codex_prepare_swarm_briefs` / `codex_plan_approve(prepare:true)` — **directly use the pre-resolved `swarmAdd.model` when present, and omit `model` when `swarmAdd.model` is omitted** (the server has already matched `defaultShellModel` + `defaultShellEffort` against `nativeModels` and handled fallback automatically; do not manually guess or rewrite native model strings).
   - If `swarm_monitor` is in your available skills list, add the native `monitor` worker (`model` omitted).
3. Keep your response crisp and functional (no redundant "I approved in the panel" chatter): report the active worker roster and put the exact `open_board` value from your latest `swarm` call on its own line.

---

## Step 5: Coordinate & Finish

- Coordinate workers on the native Swarm board (`post_message`, `read_board`, `swarm_wait`, `swarm{action:"status"}`).
- Call `codex_worker_status{conversationId, planId}` whenever you need persisted `threadId`, turn count, changed files, or error diagnostics.
- For Codex follow-up turns, direct the shell worker via `@name` to invoke `codex-worker.mjs --reply-file ...` (which runs `codex exec resume <thread_id>`).
- Land and verify `workspace:"share"` work before killing authors, post `[done] <summary>` (no `@`) on the board, and report concisely to the user.
