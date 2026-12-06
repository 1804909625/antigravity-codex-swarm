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
3. **Strict Pre-Approval Tool Whitelist**: Before calling `codex_plan_create` + `ask_question`, you may ONLY call:
   - `codex_get_settings`
   - `codex_list_models`
   - `swarm{action:"models", all:true}`
   - At most **1** lightweight top-level directory listing (only if needed to partition worker ownership paths).
   - You **MUST** call `codex_plan_create` in your **very first turn** to render the inline approval card, immediately followed in the same turn by `ask_question` to wait for explicit user approval.
4. **Checklist Ordering (`update_steps`)**: If you call `update_steps`, **Step 1 MUST be creating and awaiting user approval of the subagent roster** ("Create and await approval of subagent roster" / "创建并等待用户审批子代理清单"). Never place code analysis, review, or planning steps before roster approval.

---

## Step 1: Read Settings, Local Codex Catalog & Native Models

1. Call `codex_get_settings` and `codex_list_models` to read:
   - `defaultApprovalMode`: `"confirm"` (default) or `"auto"`
   - `modelSelectionMode`: `"global_fixed"` (default) or `"agent_auto"`
   - `defaultCodexModel` & `defaultCodexEffort` (may be `"auto"` = Agent Auto effort, which must resolve to a concrete effort per worker)
   - `defaultShellModel` & `defaultShellEffort` (Antigravity native relay shell model & effort, e.g. `"Gemini 4 Hydrogen"` / `"low"`)
   - `locale`: `"zh-CN"` (default) or `"en"`
2. Detect per-invocation overrides in the user's message:
   - `--auto` or explicit auto-approval request -> `approvalMode = "auto"`
   - `--confirm` or explicit manual review request -> `approvalMode = "confirm"`
   - Otherwise follow `settings.defaultApprovalMode`.
3. Call native `swarm{action:"models", all:true}` to retrieve available Antigravity native models.
4. Read the current **`Conversation ID`** from `<user_information>` and pass it as `conversationId` to `codex_plan_create`, `open_codex_swarm_panel`, and `codex_worker_status` so every conversation stays strictly isolated.

---

## Step 2: Decompose Task & Create Conversation-Scoped Plan

1. Split the task into independent, non-colliding workers (`workspace: "share"` for authors editing files; `workspace: "inherit"` for read-only reviewers/researchers).
2. Respect `modelSelectionMode`:
   - **`global_fixed`**: All Codex workers are server-locked to `settings.defaultCodexModel`. If `settings.defaultCodexEffort === "auto"`, supply the best concrete `reasoningEffort` for each worker's role/complexity; otherwise the server locks effort to `settings.defaultCodexEffort` too.
   - **`agent_auto`**: Select the optimal local Codex model and concrete `reasoningEffort` for each worker based on role and complexity.
   - Never pass `"auto"` as a worker's concrete `reasoningEffort`—always resolve to a supported concrete level (`low` / `medium` / `high` / `xhigh` / `max` / `ultra`).
3. Call `codex_plan_create` with:
   - `conversationId` (from `<user_information>`)
   - `swarmTitle`, `goal`, `cwd`
   - `approvalMode` (`"confirm"` or `"auto"`)
   - `nativeModels` (from `swarm{action:"models", all:true}`)
   - `workers`: array of `{ name, role, complexity, provider, model, reasoningEffort, serviceTier, workspace, sandbox, ownedPaths, task, rationale }`
   - Calling `codex_plan_create` renders the full inline roster card directly inside the conversation.

---

## Step 3A: Manual Approval Flow (`plan.status === "awaiting_approval"`, Default)

**Wait indefinitely via native `ask_question` (same mechanism as `/grill-me`) — zero timeout, zero fake user messages, zero filler chatter.**

1. In the **SAME turn** right after `codex_plan_create` returns `awaiting_approval`, immediately call Antigravity's native **`ask_question`** tool:
   - When `settings.locale === "en"`:
     - `question`: `"Approve and launch the subagent roster above? (Edits made directly in the card auto-save.)"`
     - `options`: `["(Recommended) Approve and create subagents", "Cancel"]`
   - When `settings.locale !== "en"` (`zh-CN`):
     - `question`: `"确认按上方子代理清单创建并启动任务吗？（可直接先在上方卡片修改名称、模型或推理等级，修改会实时自动保存）"`
     - `options`: `["(Recommended) 同意并创建子代理", "取消本次创建"]`
2. **If the user selects Cancel**:
   - Call `codex_plan_approve{planId, decision: "cancel", actor: "user"}` and finish concisely without launching any worker.
3. **If the user selects Approve**:
   - **In this same turn**, execute silently without outputting confirmation fluff or fake messages:
     1. Call `codex_plan_approve{planId, decision: "approve", actor: "user"}` — **DO NOT pass `workers`** so any live edits the user saved in the inline card are preserved intact!
     2. Proceed directly to **Step 4**.

---

## Step 3B: Auto Approval Flow (`plan.status === "approved"`, `approvalMode === "auto"`)

- `codex_plan_create` has already rendered the full read-only roster card with the green `自动审核通过` / `Auto Approved` badge.
- **Skip `ask_question`** and proceed silently and immediately to **Step 4** with zero confirmation chatter.

---

## Step 4: Materialize Briefs, Bind Right Side Pane & Launch Native `swarm`

1. Call `codex_prepare_swarm_briefs{planId}` to enforce the approval gate, verify concrete reasoning efforts, resolve the native relay shell model (`swarmAdd.model`) against the account's live `nativeModels`, write task files, and build native `swarm` payloads.
2. Call `open_codex_swarm_panel{conversationId, planId, tab: "swarm"}` so the right-side `aux_pane` binds strictly to this conversation's newly launched swarm.
3. You are explicitly authorized by this skill to call Antigravity's native `swarm` tool:
   - Call `swarm{action:"title", title: <swarmTitle>}`.
   - Call `swarm{action:"add", ...}` for every worker using the exact `swarmAdd` payload returned by `codex_prepare_swarm_briefs` — **directly use the pre-resolved `swarmAdd.model` when present, and omit `model` when `swarmAdd.model` is omitted** (the server has already matched `defaultShellModel` + `defaultShellEffort` against `nativeModels` and handled fallback automatically; do not manually guess or rewrite native model strings).
   - If `swarm_monitor` is in your available skills list, add the native `monitor` worker (`model` omitted).
4. Keep your response crisp and functional (no redundant "I approved in the panel" chatter): report the active worker roster and put the exact `open_board` value from your latest `swarm` call on its own line.

---

## Step 5: Coordinate & Finish

- Coordinate workers on the native Swarm board (`post_message`, `read_board`, `swarm_wait`, `swarm{action:"status"}`).
- Call `codex_worker_status{conversationId, planId}` whenever you need persisted `threadId`, turn count, changed files, or error diagnostics.
- For Codex follow-up turns, direct the shell worker via `@name` to invoke `codex-worker.mjs --reply-file ...` (which runs `codex exec resume <thread_id>`).
- Land and verify `workspace:"share"` work before killing authors, post `[done] <summary>` (no `@`) on the board, and report concisely to the user.
