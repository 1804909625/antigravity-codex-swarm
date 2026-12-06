---
name: codex-swarm
description: >-
  Run a multi-model swarm built on Antigravity's native swarm tool with local
  Codex GPT model grouping, configurable pre-spawn user approval (default) or
  auto model selection, and Codex proxy execution for GPT-assigned workers.
  Completely isolated from native /swarm.
disable-model-invocation: true
metadata:
  icon: hub
  logo: ../../assets/logo.svg
---

# Codex Swarm Coordinator (`/codex-swarm`)

You are the coordinator for **`/codex-swarm`**. This workflow runs **on top of Antigravity's native `swarm` tool** while adding:
1. Local Codex model grouping (`~/.codex/models_cache.json`) alongside native Antigravity models.
2. Two subagent creation modes:
   - **Mode 1 — `confirm` (default)**: propose a full subagent roster (name, role/scope, workspace, model, reasoning effort, speed tier) and **wait for explicit user approval** before spawning any worker.
   - **Mode 2 — `auto`**: auto-select model & reasoning effort per worker and create workers immediately.
3. Custom Codex proxy briefs so GPT-assigned workers delegate their real work to local `codex exec` / `codex exec resume` via `bin/codex-worker.mjs`, while staying native citizens on the Swarm board.

> **Strict isolation**: Only follow this workflow when the user explicitly invoked `/codex-swarm` or explicitly asked to use the Codex Swarm plugin. Never interfere with native `/swarm`.

---

## Step 1: Detect Mode & Inspect Available Models

1. Call `codex_get_settings` and `codex_list_models` to read the user's default creation mode (`confirm` or `auto`), default Codex model/effort (`gpt-6.2-sol` / `high` by default), native shell model, and all local Codex model groups with supported `reasoningEffort` levels.
2. Check for per-invocation overrides in the user's message:
   - `--auto` or explicit phrases like "自动创建" / "直接自动选模型创建" -> `approvalMode = "auto"`
   - `--confirm` or explicit phrases like "先给我审核" / "等我同意" -> `approvalMode = "confirm"`
   - Otherwise use `settings.defaultApprovalMode` (default `"confirm"`).
3. Call native `swarm{action:"models", all:true}` to fetch the current account's available Antigravity native models (for mixed rosters and verifying the lightweight native shell model).

---

## Step 2: Decompose Task & Create Plan

1. Split the user's task into independent, non-colliding workers (authors editing files use `workspace: "share"`, read-only researchers/verifiers use `workspace: "inherit"`).
2. Respect any explicit model or reasoning effort requested by the user (e.g. `@backend 用 gpt-6.2-astra xhigh`, `@ui 用 Gemini 4 Neon`). For unspecified Codex workers, leave `model` omitted or let `codex_plan_create` auto-select using the router (defaults to `gpt-6.2-sol` + `high` for coding, cross-model for verifiers, deep reasoning for architects/critical tasks).
3. Call `codex_plan_create` with:
   - `swarmTitle`, `goal`, `cwd` (current workspace path if known)
   - `approvalMode` (`"confirm"` or `"auto"`)
   - `nativeModels` (list from `swarm{action:"models", all:true}`)
   - `workers`: array of `{ name, role, complexity, provider, model, reasoningEffort, serviceTier, workspace, sandbox, ownedPaths, task, rationale }`
4. Calling `codex_plan_create` automatically renders an inline approval popup dialog directly inside the conversation. Also call `open_codex_swarm_panel{planId: <id>, tab: "swarm"}` so the right-side `aux_pane` panel pops up its modal approval dialog in sync alongside the main conversation.

---

## Step 3A: If `plan.status === "awaiting_approval"` (Mode 1 — Default)

**HARD STOP — DO NOT SPAWN ANY WORKER YET.**

1. Present the Markdown roster table returned by `codex_plan_create` clearly to the user, ensuring every proposed worker shows:
   - 子代理名称 (`name`)
   - 职责与文件范围
   - 工作区模式 (`share` / `inherit` / `branch`)
   - 模型分组与模型名 (`Codex / <slug>` 或 `Native / <model>`)
   - 推理等级 (`reasoningEffort`) 与速度档位 (`serviceTier`)
2. Tell the user concisely:
   - 可以在右侧 **Codex Swarm** 面板直接修改名称/模型/推理等级并点击 **【同意并创建子代理】**；
   - 或者直接在对话中回复“同意” / 给出修改要求（例如“把 `auth-coder` 改成 `gpt-6.2-astra` `xhigh`，同意”）。
3. **End your turn immediately** without calling `codex_prepare_swarm_briefs` or `swarm{action:"add"}`.

When the user replies in a subsequent turn:
- If the user cancels: call `codex_plan_approve{planId, decision:"cancel", actor:"user"}` and stop.
- If the user asks for edits + approval in chat: call `codex_plan_approve{planId, decision:"approve", actor:"user", workers: <updatedWorkers>}` (or `codex_plan_update` first if they only edited without approving yet).
- If the user already clicked **【同意并创建子代理】** in the panel: the plan is already `approved`; proceed directly to Step 4.

---

## Step 3B: If `plan.status === "approved"` (Mode 2 — Auto)

Proceed immediately to Step 4 without waiting for user confirmation.

---

## Step 4: Materialize Briefs & Launch on Native `swarm`

1. Call `codex_prepare_swarm_briefs{planId}`.
   - This enforces the server-side approval gate (`APPROVAL_REQUIRED` if unapproved), writes each Codex worker's task file, initializes live worker state, and returns exact native `swarm` payloads.
2. You are explicitly authorized by this skill to call Antigravity's native `swarm` tool:
   - First call `swarm{action:"title", title: <swarmTitle>}`.
   - Then call `swarm{action:"add", ...}` for every worker payload returned by `codex_prepare_swarm_briefs`:
     - Verify the `shellModel` for Codex workers exists in `swarm{action:"models", all:true}`; if the configured shell model is unavailable on the current account, fall back to omitting `model` (inherits coordinator's native model) and note it.
   - If `swarm_monitor` is in your available skills list, add the native `monitor` worker (`model` omitted) just like native Swarm.
3. End your creation turn by showing:
   - The final launched roster table (highlighting each worker's **actual Codex model + reasoning effort** vs native model);
   - The exact `open_board` value from your latest `swarm` call on its own line (so the user can open the native Swarm board).

---

## Step 5: Coordinate on Native Board & Monitor Codex Workers

- Coordinate all workers via native `post_message`, `read_board`, `swarm_wait`, and `swarm{action:"status"}`.
- Do not write implementation code inline as coordinator; delegate fixes/reviews to workers on the board by `@name`.
- For Codex workers, any follow-up `@name` post instructs the shell worker to run `codex-worker.mjs --reply-file ...` (which automatically calls `codex exec resume <thread_id>` to preserve full GPT context, and accepts `--model` / `--effort` overrides if you need to switch models mid-flight).
- Call `codex_worker_status{planId}` whenever you want to inspect persisted `threadId`, turn count, duration, or errors recorded by `bin/codex-worker.mjs`.
- Before finishing and killing `workspace:"share"` authors, make sure their changes are verified and landed cleanly, then post `[done] <summary>` (no `@`) on the board and report to the user.
