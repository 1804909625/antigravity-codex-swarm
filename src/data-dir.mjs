import os from 'node:os';
import path from 'node:path';

/**
 * Derive the shared `plugin_data/codex-swarm` directory used by the MCP server,
 * Sidecar aux_pane, and hooks so all processes read/write the exact same store.
 *
 * Resolution priority (whitespace trimmed on all inputs):
 * 1. Non-empty `explicitDir` -> `path.resolve(explicitDir)`
 * 2. Non-empty `env.CODEX_SWARM_DATA_DIR` -> `path.resolve(...)`
 * 3. Non-empty `env.PLUGIN_DATA` -> `path.resolve(...)`
 * 4. Non-empty `env.ANTIGRAVITY_EXECUTABLE_DATA_DIR`:
 *    - If any path segment is `sidecar_data` (case-insensitive, idx > 0),
 *      derive `<appDataRoot>/plugin_data/codex-swarm`.
 *    - Otherwise derive `path.join(path.resolve(execDataDir), 'plugin_data', 'codex-swarm')`.
 * 5. Fallback: `path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'codex-swarm')`.
 */
export function resolveSharedPluginDataDir(env = process.env, explicitDir = '') {
  const cleanExplicit =
    explicitDir !== undefined && explicitDir !== null
      ? String(explicitDir).trim()
      : '';
  if (cleanExplicit) {
    return path.resolve(cleanExplicit);
  }

  const sourceEnv = env && typeof env === 'object' ? env : process.env;

  const swarmDir = String(sourceEnv.CODEX_SWARM_DATA_DIR || '').trim();
  if (swarmDir) {
    return path.resolve(swarmDir);
  }

  const pluginData = String(sourceEnv.PLUGIN_DATA || '').trim();
  if (pluginData) {
    return path.resolve(pluginData);
  }

  const execDataDir = String(sourceEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '').trim();
  if (execDataDir) {
    const resolved = path.resolve(execDataDir);
    const isUnc = resolved.startsWith('\\\\') || resolved.startsWith('//');
    const parts = resolved.split(/[\\/]+/);
    const idx = parts.findIndex((seg) => seg.toLowerCase() === 'sidecar_data');
    if (idx > 0) {
      let appDataRoot;
      if (isUnc) {
        const prefixParts = parts.slice(0, idx).filter(Boolean);
        appDataRoot =
          prefixParts.length > 0 ? `\\\\${prefixParts.join(path.sep)}` : path.sep;
      } else if (idx === 1 && /^[a-zA-Z]:$/.test(parts[0])) {
        appDataRoot = `${parts[0]}${path.sep}`;
      } else {
        appDataRoot = parts.slice(0, idx).join(path.sep) || path.sep;
      }
      return path.join(appDataRoot, 'plugin_data', 'codex-swarm');
    }
    return path.join(resolved, 'plugin_data', 'codex-swarm');
  }

  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'plugin_data',
    'codex-swarm',
  );
}
