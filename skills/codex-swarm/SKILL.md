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

## Step 1: Read Settings, Local Codex Catalog & Native Models

1. Call `codex_get_settings` and `codex_list_models` to read:
   - `defaultApprovalMode`: `"confirm"` (default) or `"auto"`
   - `modelSelectionMode`: `"global_fixed"` (default) or `"agent_auto"`
   - `defaultCodexModel` & `defaultCodexEffort` (may be `"auto"` = Agent Auto effort, which must resolve to a concrete effort per worker)
   - `defaultShellModel` (Antigravity native relay shell model, e.g. `"Gemini 4 Hydrogen"`)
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

1. Call `codex_prepare_swarm_briefs{planId}` to enforce the approval gate, verify concrete reasoning efforts, write task files, and build native `swarm` payloads.
2. Call `open_codex_swarm_panel{conversationId, planId, tab: "swarm"}` so the right-side `aux_pane` binds strictly to this conversation's newly launched swarm.
3. You are explicitly authorized by this skill to call Antigravity's native `swarm` tool:
   - Call `swarm{action:"title", title: <swarmTitle>}`.
   - Call `swarm{action:"add", ...}` for every worker payload returned by `codex_prepare_swarm_briefs` (if `shellModel` is unavailable in `swarm{action:"models", all:true}`, omit `model` to inherit the coordinator's native model).
   - If `swarm_monitor` is in your available skills list, add the native `monitor` worker (`model` omitted).
4. Keep your response crisp and functional (no redundant "I approved in the panel" chatter): report the active worker roster and put the exact `open_board` value from your latest `swarm` call on its own line.

---

## Step 5: Coordinate & Finish

- Coordinate workers on the native Swarm board (`post_message`, `read_board`, `swarm_wait`, `swarm{action:"status"}`).
- Call `codex_worker_status{conversationId, planId}` whenever you need persisted `threadId`, turn count, changed files, or error diagnostics.
- For Codex follow-up turns, direct the shell worker via `@name` to invoke `codex-worker.mjs --reply-file ...` (which runs `codex exec resume <thread_id>`).
- Land and verify `workspace:"share"` work before killing authors, post `[done] <summary>` (no `@`) on the board, and report concisely to the user.
