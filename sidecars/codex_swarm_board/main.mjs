import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCodexSwarmServer } from '../../src/server.mjs';
import { normalizeConversationId } from '../../src/store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, '..', '..');

const SIDECAR_HEAD_INJECT =
  '<script src="/preload.js"></script><meta name="codex-swarm-surface" content="sidecar-aux-pane">';

export const UI_ALLOWED_TOOLS = new Set([
  'app_get_dashboard_state',
  'app_refresh_codex_status',
  'app_get_plan_status',
  'codex_set_settings',
  'codex_reclaim_resources',
  'codex_worker_send',
  'codex_worker_stop',
  'codex_worker_status',
]);

/**
 * Resolve the exact shared `plugin_data/codex-swarm` directory used by the MCP server
 * so the Sidecar aux_pane reads/writes the exact same plans, worker leases, settings,
 * and conversation memory as the coordinator's MCP server.
 */
export function resolveSharedPluginDataDir(env = process.env) {
  const sourceEnv = env && typeof env === 'object' ? env : process.env;
  const explicit = String(sourceEnv.CODEX_SWARM_DATA_DIR || '').trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  const pluginData = String(sourceEnv.PLUGIN_DATA || '').trim();
  if (pluginData) {
    return path.resolve(pluginData);
  }
  const execDataDir = String(sourceEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '').trim();
  if (execDataDir) {
    const resolved = path.resolve(execDataDir);
    const parts = resolved.split(/[\\/]+/);
    const idx = parts.findIndex((seg) => seg.toLowerCase() === 'sidecar_data');
    if (idx > 0) {
      const appDataRoot =
        idx === 1 && /^[a-zA-Z]:$/.test(parts[0])
          ? `${parts[0]}${path.sep}`
          : parts.slice(0, idx).join(path.sep) || path.sep;
      return path.join(appDataRoot, 'plugin_data', 'codex-swarm');
    }
  }
  return path.join(
    os.homedir(),
    '.gemini',
    'antigravity',
    'plugin_data',
    'codex-swarm',
  );
}

function injectSidecarHead(html) {
  if (html.includes('src="/preload.js"')) {
    return html;
  }
  if (/<head(\s[^>]*)?>/i.test(html)) {
    return html.replace(
      /<head(\s[^>]*)?>/i,
      (match) => `${match}${SIDECAR_HEAD_INJECT}`,
    );
  }
  return `${SIDECAR_HEAD_INJECT}${html}`;
}

export async function createCodexSwarmSidecarBridge({
  dataDir,
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  appHtmlPath,
  modelsCachePath,
  createCodexClient,
  deleteSessionFn,
  disableScheduler = true,
  nowFn,
  ownerInstanceId,
  leaseMs,
} = {}) {
  const resolvedPluginRoot = path.resolve(pluginRoot || DEFAULT_PLUGIN_ROOT);
  const resolvedDataDir = dataDir
    ? path.resolve(dataDir)
    : resolveSharedPluginDataDir(process.env);
  const resolvedAppHtmlPath = appHtmlPath
    ? path.resolve(appHtmlPath)
    : path.join(resolvedPluginRoot, 'ui', 'app.html');
  const sidecarInstanceId =
    String(ownerInstanceId || '').trim() ||
    `sidecar_${process.pid}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

  const serverBundle = createCodexSwarmServer({
    dataDir: resolvedDataDir,
    pluginRoot: resolvedPluginRoot,
    modelsCachePath,
    createCodexClient,
    deleteSessionFn,
    disableScheduler,
    nowFn,
    ownerInstanceId: sidecarInstanceId,
    ...(leaseMs !== undefined ? { leaseMs } : {}),
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client(
    { name: 'codex-swarm-sidecar-bridge', version: '2.7.0' },
    { capabilities: {} },
  );

  await serverBundle.server.connect(serverTransport);
  await mcpClient.connect(clientTransport);

  let closed = false;

  function renderIndexHtml() {
    if (!resolvedAppHtmlPath || !fs.existsSync(resolvedAppHtmlPath)) {
      const err = new Error(
        `Codex Swarm UI bundle is missing at "${resolvedAppHtmlPath}". Run "npm run build:ui" to build ui/app.html.`,
      );
      err.status = 500;
      err.code = 'UI_BUNDLE_MISSING';
      throw err;
    }
    let rawHtml;
    try {
      rawHtml = fs.readFileSync(resolvedAppHtmlPath, 'utf8');
    } catch (readErr) {
      const err = new Error(
        `Failed to read Codex Swarm UI bundle at "${resolvedAppHtmlPath}": ${readErr.message}`,
      );
      err.status = 500;
      err.code = 'UI_BUNDLE_READ_ERROR';
      throw err;
    }
    if (!rawHtml.trim()) {
      const err = new Error(
        `Codex Swarm UI bundle at "${resolvedAppHtmlPath}" is empty. Run "npm run build:ui" to rebuild ui/app.html.`,
      );
      err.status = 500;
      err.code = 'UI_BUNDLE_EMPTY';
      throw err;
    }
    return injectSidecarHead(rawHtml);
  }

  async function handleToolCall({
    name,
    arguments: rawArgs = {},
    conversationId = '',
  } = {}) {
    const toolName = typeof name === 'string' ? name.trim() : '';
    if (!toolName || !UI_ALLOWED_TOOLS.has(toolName)) {
      return {
        content: [
          {
            type: 'text',
            text: `TOOL_NOT_ALLOWED: Tool "${toolName || '(empty)'}" is not permitted through the Sidecar UI bridge.`,
          },
        ],
        structuredContent: {
          errorCode: 'TOOL_NOT_ALLOWED',
          tool: toolName || null,
        },
        isError: true,
      };
    }

    if (closed) {
      return {
        content: [
          {
            type: 'text',
            text: 'Sidecar bridge is closed.',
          },
        ],
        structuredContent: {
          errorCode: 'BRIDGE_CLOSED',
        },
        isError: true,
      };
    }

    const cleanArgs =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? { ...rawArgs }
        : {};
    const trustedCid = normalizeConversationId(conversationId);
    const callParams = {
      name: toolName,
      arguments: cleanArgs,
    };
    if (trustedCid) {
      callParams._meta = { conversationId: trustedCid };
    }

    try {
      const res = await mcpClient.callTool(callParams);
      return {
        content: Array.isArray(res?.content) ? res.content : [],
        structuredContent: res?.structuredContent,
        isError: Boolean(res?.isError),
      };
    } catch (err) {
      return {
        content: [
          {
            type: 'text',
            text: err?.message || String(err),
          },
        ],
        structuredContent: {
          errorCode: err?.code || 'TOOL_CALL_FAILED',
          error: err?.message || String(err),
        },
        isError: true,
      };
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    try {
      serverBundle.reclaimer.stopScheduler();
    } catch {
      // ignore
    }
    try {
      await serverBundle.runner.shutdownAll();
    } catch {
      // ignore
    }
    try {
      await mcpClient.close();
    } catch {
      // ignore
    }
    try {
      await serverBundle.server.close();
    } catch {
      // ignore
    }
    try {
      await clientTransport.close();
    } catch {
      // ignore
    }
    try {
      await serverTransport.close();
    } catch {
      // ignore
    }
  }

  return {
    dataDir: resolvedDataDir,
    pluginRoot: resolvedPluginRoot,
    ownerInstanceId: serverBundle.ownerInstanceId,
    store: serverBundle.store,
    runner: serverBundle.runner,
    server: serverBundle.server,
    renderIndexHtml,
    handleToolCall,
    close,
  };
}

async function startSidecarServer() {
  const { SidecarApp, Response } = await import('sidecar_sdk');
  const app = new SidecarApp();
  const dataDir = resolveSharedPluginDataDir(process.env);
  const bridge = await createCodexSwarmSidecarBridge({
    dataDir,
    pluginRoot: DEFAULT_PLUGIN_ROOT,
  });

  app.page('/', () => {
    try {
      const html = bridge.renderIndexHtml();
      return new Response(html, {
        contentType: 'text/html; charset=utf-8',
        status: 200,
      });
    } catch (err) {
      return new Response(
        String(err?.message || 'Failed to render Codex Swarm UI.'),
        {
          contentType: 'text/plain; charset=utf-8',
          status: Number(err?.status) || 500,
        },
      );
    }
  });

  app.api(
    '/api/tool',
    async (data = {}) => {
      const name = typeof data?.name === 'string' ? data.name : '';
      const args =
        data?.arguments &&
        typeof data.arguments === 'object' &&
        !Array.isArray(data.arguments)
          ? data.arguments
          : {};
      const headerCid =
        data?.headers?.['x-conversation-id'] ||
        data?.headers?.['X-Conversation-Id'] ||
        '';
      const conversationId = normalizeConversationId(
        data?.conversationId || headerCid || app.config?.conversationId || '',
      );
      const result = await bridge.handleToolCall({
        name,
        arguments: args,
        conversationId,
      });
      if (
        result.isError &&
        result.structuredContent?.errorCode === 'TOOL_NOT_ALLOWED'
      ) {
        return new Response(JSON.stringify(result), {
          contentType: 'application/json',
          status: 403,
        });
      }
      return result;
    },
    'POST',
  );

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    Promise.allSettled([app.close(), bridge.close()]).finally(() => {
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.run();
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  startSidecarServer().catch((err) => {
    console.error('[codex-swarm-sidecar] fatal:', err);
    process.exit(1);
  });
}
