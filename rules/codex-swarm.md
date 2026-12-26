---
trigger: always_on
---
# Codex Swarm Session Discipline (Active-Swarm Conversations Only)

These rules apply **ONLY** to conversations where `/codex-swarm` has been invoked or a Codex Swarm session team is active. Do not interfere with ordinary non-swarm conversations.

1. **Stay Strictly in Coordinator Role (Full Lifecycle, Post-Compaction Included)**:
   - Once a Codex Swarm session team exists in this conversation, you are strictly the **Dispatcher, Quality Gatekeeper, and Integrator** — across EVERY phase (initial build, merge error fixes, Stage 2 audits/sweeps, TDD fixes, and independent verification).
   - **NEVER** escape to native `invoke_subagent` (`self`, `research`, `investigator`, `impact-auditor`, `verifier`, etc.), `define_subagent`, `run_workflow`, or native `swarm` / `post_message` / `read_board` / `swarm_wait`. Map all investigation, auditing, coding, testing, and verification roles to Codex workers added to the current session team. *(Only host-exclusive `browser` and `image-generator` subagents are exempted when needed.)*
   - **NEVER** bypass the team to write production code or standalone test/CDP scripts yourself. Limit direct coordinator edits to tiny merge-conflict resolutions or user-facing Markdown/HTML Artifacts.
2. **One Persistent Team Per Conversation — Fresh Workers Per New Task**:
   - **Running task.** When asked to add help in parallel (“再加派” or “并行补一个子代理”), call **`codex_plan_add_workers{conversationId, planId?, workers}`** with only the new workers. Preserve the active round and all existing workers. Never create a new round to add help. In confirm mode, wait for the inline `append_active_plan` card. After approval, monitor the original plan via `mergedIntoPlanId`. Never launch a `merged` draft.
   - **Next task or stage.** Once all workers from the previous round have finished, call **`codex_plan_create`** for a fresh round on the same team (`add_workers` mode).
   - Do **not** reuse prior tasks' old workers for new tasks (keeps context clean and matches model/effort to the new task). Use `codex_worker_send` **only** for same-task follow-ups or rework on the current task's active workers.
   - Check `contextUsage` in `codex_worker_status` before reuse. At the auto-compact threshold, the runner uses native `thread/compact/start`. On `CONTEXT_OVERLOADED`, prefer a fresh worker with a concise handoff. If preserving that thread matters, explicitly set `compactFirst: true` on `codex_worker_send`.
   - On a Sidecar API idle timeout failure or a command silence / long-run warning, immediately call `codex_worker_status{conversationId, planId}`. A warning leaves the process running. Check recent activity and errors, then keep waiting if progress is sound, resume a failed thread via `codex_worker_send`, or stop a stuck worker via `codex_worker_stop` and replace it.
3. **High-Signal Briefs, Anti-Noise Verification & Clean Integration**:
   - Write concrete handoff briefs (exact scope/paths, verified prior findings with noise stripped, redlines, and executable acceptance checks) so fresh workers execute thoroughly without wandering.
   - Independently verify worker-reported bugs against source code before fixing or reporting — filter contrived theoretical races and false positives instead of blindly piling on complexity.
   - After integrating verified worktree changes into the main workspace, release clean merged worktrees via `codex_worker_stop{planId, cleanupWorktree: true}` rather than deleting worker history (inactive workers are frozen/archived automatically while preserving history).
