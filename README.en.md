# Antigravity Codex Swarm (`codex-swarm`)

[简体中文](./README.md) | **English (Current)**

> A lightweight, zero-intrusion **Google Antigravity** plugin that layers a **single-group newest-first local Codex CLI model list**, **orthogonal Approval / Model-Selection policy switches**, **live-saving inline approval roster cards**, and **strictly conversation-isolated worker monitoring** directly on top of Antigravity's native Swarm — leaving built-in `/swarm` 100% untouched.

---

## Highlights

- **Zero Intrusion on Native `/swarm`**: Never hooks native `swarm`, never patches host UI. Only activates when you explicitly invoke `/codex-swarm` (`disable-model-invocation: true`), and `hooks.json` immediately exits on any conversation without a pending Codex Swarm plan.
- **Single Unified Group, Sorted Newest-to-Oldest**: Reads local `~/.codex/models_cache.json` directly (reuses your existing Codex CLI login with zero extra API keys), sorted by **major version DESC → minor version DESC → official `priority` ASC → `slug` ASC** into one unified `Codex Models` list (with hidden/special models collapsed cleanly at the bottom).
- **Two Orthogonal Policy Switches + `Auto Effort` (Server-Enforced)**:
  - **Approval**: `Confirm` (default) / `Auto-Run`
  - **Model Mode**: `Global Lock` (default, single-select server-locked) / `Agent Auto` (multi-select whitelist candidate pool), persisted independently without overwriting each other
  - **Server-Enforced Agent Whitelist Pool + Per-Model Effort Lock**: In `Agent Auto` mode, click any model row to toggle it in or out of the allowed candidate pool (minimum 1 required; specialized models supported; one-click `Select Standard`). Each **checked model** can independently use **`Auto Effort`** (Agent scales effort by task difficulty) or a **fixed concrete effort** (`low`–`ultra`, server-locked), while unchecked models stay softly muted and read-only. Any out-of-whitelist model or effort violation submitted by the coordinator is hard-constrained by the server.
  - **Unified Full-Row Click + Green Check (`✓`) Controls**: Every single-select radio control (Approval, Model Mode, Global model row, Effort pills) and multi-select checkbox uses unified Obsidian Prism green highlights and `✓` badges (circular for single-select, rounded-square for multi-select).
  - **`Auto Effort` (`auto`)**: Supported consistently across both `Global Lock` and `Agent Auto` (checked models). `'auto'` is configuration-only and is always resolved to a concrete supported effort before invoking `codex exec`.
  - **Manual Overrides Always Win**: User edits inside the inline approval card always override `Global` locks.
- **`/grill-me`-Style Inline Approval Flow (Hard Priority Gate & Infinite Wait)**:
  - In `Confirm` mode, the coordinator strictly gates first — zero source reading, testing, or running other prompt-mentioned skills before user approval; it immediately creates the roster card and suspends via `ask_question`.
  - Renders an editable full roster card right inside the conversation where every edit auto-saves live (instant for selects/add/remove, 200ms debounce + blur flush for text inputs).
  - Suspends cleanly via Antigravity's native `ask_question` (no timeout, no forged user chat messages, no confirmation chatter).
  - **Code-Level Approval Hard-Link (< 0.6s Instant Lock)**: `hooks/sync-approval.mjs` syncs plan status directly in code the moment you click Approve/Cancel, while the card polls ultra-lightweight `app_get_plan_status` every 500ms to flip green/read-only in under 0.6s and lets the coordinator skip an entire LLM round-trip.
  - After approval, auto-approval, or cancellation, the full roster card remains visible in clean read-only mode instead of collapsing away details.
- **Strict Per-Conversation Isolation**: Each main conversation tracks only its own latest `/codex-swarm` plan. Opening the right side pane in a fresh conversation shows an empty Workers view and defaults to `Codex Models` — never leaking another conversation's history.
- **Standalone Native Relay Shell Linked Dropdowns + `?` Glassmorphic Tooltip**: Automatically aggregates your account's synced native Antigravity models by base model and supported effort tiers (with built-in official fallback defaults), offering instant auto-saving **Native Model + Effort** dropdowns (default `Gemini 4 Hydrogen` + `Low`; single-tier models lock to disabled `Default`) and automatic server-side resolution on launch.
- **Native Bilingual UI (`zh-CN` / `en`) + Keyed Incremental DOM Patching**: Instant in-place `中 / EN` switching in the top bar with zero F5-style repaints and zero idle polling.

---

## Prerequisites

- **Google Antigravity** (with Plugins & MCP Apps support)
- **Node.js** `>= 20` (`v22+` / `v24+` recommended)
- **OpenAI Codex CLI** installed and authenticated (`codex login`, populating `~/.codex/models_cache.json`)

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

> Prebuilt single-file MCP App bundles (`ui/app.html`, `ui/approval-card.html`) are included in the repository so production dependencies alone are sufficient. To rebuild after editing `ui-src/`, run `npm install && npm run build:ui`.

No Antigravity restart is required. Open **`Overview → Plugins → Codex Swarm`** in the right auxiliary pane to configure defaults and monitor workers.

---

## Usage

1. **Configure Policies & Defaults in the Right Side Pane**:
   - Toggle **Approval** (`Confirm | Auto-Run`), **Model Mode** (`Global Lock | Agent Auto`), and language (`EN / ZH`) in place;
   - Click any row in **Codex Models** to select the global default (`Global Lock` circular green `✓`) or toggle models in the candidate pool (`Agent Auto` rounded-square green `✓`); every active/checked model lets you choose **`Auto Effort`** or lock a concrete reasoning level;
   - Choose the native relay shell model and effort level (default `Gemini 4 Hydrogen` + `Low`) via the auto-saving linked dropdowns below (hover `?` for details).
2. **Confirm Mode (Default)**:
   ```text
   /codex-swarm Refactor auth middleware and add integration tests
   ```
   Review or tweak the live-saving inline roster card, then approve or cancel via the native confirmation prompt.
3. **Auto Mode**:
   ```text
   /codex-swarm --auto Fix edge cases in parser and formatter with cross-model verification
   ```

---

## Project Structure

```text
antigravity-codex-swarm/
├── plugin.json                  # Antigravity plugin manifest
├── mcp_config.json              # stdio MCP server configuration (eager core tools)
├── hooks.json                   # ask_question approval sync hook (never hooks swarm)
├── hooks/sync-approval.mjs      # < 30ms code-level plan status sync (no-op on unrelated sessions)
├── skills/codex-swarm/SKILL.md  # Isolated /codex-swarm coordinator workflow
├── bin/codex-worker.mjs         # Local Codex CLI bridge invoked by native Swarm shell workers
├── src/
│   ├── models.mjs               # Newest-first version sorting & single-group catalog loader
│   ├── router.mjs               # Hard global_fixed locks, Agent Auto effort & agent_auto router
│   ├── store.mjs                # Settings, approval gate & per-conversation index persistence
│   ├── codex-exec.mjs           # Shell-free codex exec / resume runner & JSONL event parser
│   └── server.mjs               # MCP server & dual MCP App resource registration
├── ui-src/
│   ├── i18n.js                  # Extensible zh-CN / en localization dictionaries
│   ├── tokens.css               # Smoked Obsidian / Daylight Crystal optical theme tokens
│   ├── shared.js                # Single-group model picker & roster editor helpers
│   ├── app.js                   # Keyed incremental DOM right-pane workbench
│   └── approval-card.js         # Live-saving inline roster card with read-only retention
├── ui/                          # Self-contained single-file HTML bundles (strict CSP safe)
└── scripts/build-ui.mjs         # esbuild single-file HTML bundler
```

---

## License

[MIT](./LICENSE)
