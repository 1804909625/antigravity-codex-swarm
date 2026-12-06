import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

// Exercises the built, unmodified app in a real iframe via the MCP Apps wire
// protocol. Only the embedding host is simulated. No external requests or
// installed browser profiles are needed.
export async function openApp({
  htmlPath, toolResult, onTool, onRequest, locale = 'en',
  hostCapabilities = { serverTools: {}, message: { text: {} } },
}) {
  const html = await readFile(htmlPath, 'utf8');
  const require = createRequire(import.meta.url);
  const { chromium } = require(process.env.SWARM_PLAYWRIGHT_PATH || 'playwright');
  const browser = await chromium.launch({ executablePath: process.env.SWARM_CHROMIUM_PATH || undefined });
  try {
    const calls = [];
    const messages = [];
    const requests = [];
    const errors = [];
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    await page.exposeFunction('processAppRequest', async ({ method, params }) => {
      if (method === 'ui/initialize') return {
        protocolVersion: params.protocolVersion,
        hostInfo: { name: 'swarm-e2e', version: '1' },
        hostContext: { theme: 'dark', locale },
        hostCapabilities,
      };
      if (method === 'tools/call') {
        calls.push({ name: params.name, arguments: params.arguments || {} });
        return { content: [], ...await onTool(params.name, params.arguments || {}) };
      }
      if (method === 'ui/message') { messages.push(params); return {}; }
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
    return { frame: page.frame({ name: 'view' }), calls, messages, requests, errors, notify, close: () => browser.close() };
  } catch (error) {
    await browser.close();
    throw error;
  }
}
