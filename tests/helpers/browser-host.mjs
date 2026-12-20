import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

export async function launchTestBrowser() {
  const require = createRequire(import.meta.url);
  const { chromium } = require(process.env.SWARM_PLAYWRIGHT_PATH || 'playwright');
  return chromium.launch({ executablePath: process.env.SWARM_CHROMIUM_PATH || undefined });
}

// Exercises the built, unmodified app in a real iframe via the MCP Apps wire
// protocol. Only the embedding host is simulated. No external requests or
// installed browser profiles are needed.
export async function openApp({
  htmlPath, toolResult, onTool, onRequest, locale = 'en', theme = 'dark',
  viewport = { width: 1280, height: 900 }, browser: sharedBrowser = null,
  hostCapabilities = { serverTools: {}, message: { text: {} } },
}) {
  const html = await readFile(htmlPath, 'utf8');
  const ownBrowser = !sharedBrowser;
  const browser = sharedBrowser || await launchTestBrowser();
  const context = await browser.newContext({ viewport });
  try {
    const calls = [];
    const messages = [];
    const requests = [];
    const errors = [];
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    await page.exposeFunction('processAppRequest', async ({ method, params }) => {
      if (method === 'ui/initialize') return {
        protocolVersion: params.protocolVersion,
        hostInfo: { name: 'swarm-e2e', version: '1' },
        hostContext: { theme, locale },
        hostCapabilities,
      };
      if (method === 'tools/call') {
        calls.push({ name: params.name, arguments: params.arguments || {} });
        return { content: [], ...await onTool(params.name, params.arguments || {}) };
      }
      if (method === 'ui/message') {
        if (onRequest) {
          requests.push({ method, params });
          const res = await onRequest(method, params);
          if (res !== undefined) return res;
        }
        messages.push(params);
        return {};
      }
      if (onRequest) {
        requests.push({ method, params });
        const result = await onRequest(method, params);
        if (result !== undefined) return result;
      }
      throw new Error('Unhandled host request: ' + method);
    });
    // Routing rather than a listening HTTP server also guarantees that an
    // unexpected fetch (even to localhost) cannot touch a real service.
    await page.route('**/*', route => {
      const url = route.request().url();
      const body = url === 'http://swarm.test/view' ? html : url === 'http://swarm.test/' ? `
        <style>body{margin:0}iframe{width:100vw;height:100vh;border:0}</style>
        <script>
          addEventListener('message', async ({source, data}) => {
            if (source !== document.querySelector('iframe')?.contentWindow || data?.jsonrpc !== '2.0') return;
            if (data.method === 'ui/notifications/initialized') window.hostReady = true;
            if (data.id === undefined || !data.method) return;
            try {
              const result = await window.processAppRequest(data);
              source.postMessage({ jsonrpc:'2.0', id:data.id, result }, location.origin);
            } catch (e) {
              source.postMessage({ jsonrpc:'2.0', id:data.id, error:{ code:-32603, message:e.message } }, location.origin);
            }
          });
        </script><iframe name="view" src="/view"></iframe>` : null;
      return body === null ? route.abort() : route.fulfill({ contentType: 'text/html; charset=utf-8', body });
    });
    await page.goto('http://swarm.test/');
    await page.waitForFunction(() => window.hostReady);
    const notify = (method, params) => page.evaluate(
      ([method, params]) => document.querySelector('iframe').contentWindow.postMessage(
        { jsonrpc: '2.0', method, params }, location.origin), [method, params]);
    if (toolResult) await notify('ui/notifications/tool-result', { content: [], ...toolResult });
    const close = async () => {
      await context.close();
      if (ownBrowser) await browser.close();
    };
    return { page, frame: page.frame({ name: 'view' }), calls, messages, requests, errors, notify, close };
  } catch (error) {
    await context.close().catch(() => {});
    if (ownBrowser) await browser.close().catch(() => {});
    throw error;
  }
}

// Mounts the built app directly in a Sidecar aux_pane context with a mocked
// window.sidecar preload bridge (zero MCP iframe host).
export async function openSidecarApp({
  htmlPath, htmlContent = null, conversationId, onTool, onRev = null, theme = 'dark',
  viewport = { width: 420, height: 840 }, browser: sharedBrowser = null,
}) {
  const html = htmlContent ?? await readFile(htmlPath, 'utf8');
  const ownBrowser = !sharedBrowser;
  const browser = sharedBrowser || await launchTestBrowser();
  const context = await browser.newContext({ viewport });
  try {
    const calls = [];
    const uiCalls = [];
    const errors = [];
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));

    await page.exposeFunction('__sidecarCallTool', async (name, args) => {
      calls.push({ name, arguments: args || {} });
      return { content: [], ...await onTool(name, args || {}) };
    });
    await page.exposeFunction('__sidecarGetRev', async (url) => {
      if (typeof onRev !== 'function') return { status: 404, body: null };
      const out = await onRev(url);
      if (out && typeof out === 'object' && 'status' in out) return out;
      return { status: 200, body: out };
    });
    await page.exposeFunction('__sidecarUiAction', async (action, payload) => {
      uiCalls.push({ action, payload });
      return { ok: true };
    });

    const preloadJs = `
      (() => {
        const listeners = new Map();
        const themeState = { current: ${JSON.stringify(theme)} };
        window.sidecar = {
          conversationId: ${JSON.stringify(conversationId || '')},
          theme: themeState.current,
          async fetch(url, opts = {}) {
            if (url === '/api/tool' || String(url).endsWith('/api/tool')) {
              const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : (opts.body || {});
              const res = await window.__sidecarCallTool(body.name, body.arguments || {});
              if (res && typeof res === 'object' && typeof res.__httpStatus === 'number' && res.__httpStatus >= 400) {
                return {
                  ok: false,
                  status: res.__httpStatus,
                  async json() { return res; },
                  async text() { return JSON.stringify(res); },
                };
              }
              return {
                ok: true,
                status: 200,
                async json() { return res; },
                async text() { return JSON.stringify(res); },
              };
            }
            const pathname = String(url || '').split('?')[0];
            if (pathname === '/api/rev' || pathname.endsWith('/api/rev')) {
              const revRes = await window.__sidecarGetRev(url);
              const st = Number(revRes?.status) || 404;
              return {
                ok: st >= 200 && st < 300,
                status: st,
                async json() { return revRes?.body ?? null; },
                async text() { return revRes?.body ? JSON.stringify(revRes.body) : ''; },
              };
            }
            return { ok: false, status: 404, async json() { return { isError: true }; }, async text() { return 'Not found'; } };
          },
          ui: {
            toggleConversation(cid) { return window.__sidecarUiAction('toggleConversation', cid); },
            toggleAuxPane(uri) { return window.__sidecarUiAction('toggleAuxPane', uri); },
          },
          on(event, fn) {
            if (!listeners.has(event)) listeners.set(event, new Set());
            listeners.get(event).add(fn);
          },
          off(event, fn) { listeners.get(event)?.delete(fn); },
          addEventListener(event, fn) { this.on(event, fn); },
          removeEventListener(event, fn) { this.off(event, fn); },
          __emitTheme(nextTheme) {
            themeState.current = nextTheme;
            this.theme = nextTheme;
            for (const fn of listeners.get('theme-change') || []) fn({ theme: nextTheme });
            window.dispatchEvent(new CustomEvent('theme-change', { detail: { theme: nextTheme } }));
          },
          __emitConversation(nextCid) {
            this.conversationId = nextCid || '';
            for (const fn of listeners.get('conversation-change') || []) fn({ conversationId: this.conversationId });
            window.dispatchEvent(new CustomEvent('conversation-change', { detail: { conversationId: this.conversationId } }));
          },
        };
      })();
    `;

    const injectedHtml = html.includes('/preload.js')
      ? html
      : html.replace(/<head>/i, '<head><script src="/preload.js"></script><meta name="codex-swarm-surface" content="sidecar-aux-pane">');

    await page.route('**/*', route => {
      const url = route.request().url();
      if (url.startsWith('http://sidecar.test/preload.js')) {
        return route.fulfill({ contentType: 'application/javascript; charset=utf-8', body: preloadJs });
      }
      if (url === 'http://sidecar.test/' || url.startsWith('http://sidecar.test/?')) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: injectedHtml });
      }
      return route.abort();
    });

    const query = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : '';
    await page.goto(`http://sidecar.test/${query}`);
    const emitThemeChange = nextTheme => page.evaluate(t => window.sidecar.__emitTheme(t), nextTheme);
    const emitConversationChange = nextCid => page.evaluate(c => window.sidecar.__emitConversation(c), nextCid);
    const close = async () => {
      await context.close();
      if (ownBrowser) await browser.close();
    };
    return { page, frame: page.mainFrame(), calls, uiCalls, errors, emitThemeChange, emitConversationChange, close };
  } catch (error) {
    await context.close().catch(() => {});
    if (ownBrowser) await browser.close().catch(() => {});
    throw error;
  }
}
