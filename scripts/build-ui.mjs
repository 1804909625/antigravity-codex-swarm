import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

async function buildSingleHtml({ entryFile, outFile, title, transparentBody = false }) {
  const bundled = await esbuild.build({
    entryPoints: [entryFile],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    write: false,
  });

  const jsCode = bundled.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
  const cssCode = fs.readFileSync(path.join(rootDir, 'ui-src', 'tokens.css'), 'utf8');
  const extraStyle = transparentBody
    ? 'html,body{background:transparent!important;}'
    : '';

  const html = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>${cssCode}${extraStyle}</style>
</head>
<body data-theme="dark">
  <div id="app"></div>
  <script>${jsCode}</script>
</body>
</html>
`;

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, html, 'utf8');
  console.log(`Built ${outFile} (${Buffer.byteLength(html, 'utf8')} bytes)`);
}

async function build() {
  await buildSingleHtml({
    entryFile: path.join(rootDir, 'ui-src', 'app.js'),
    outFile: path.join(rootDir, 'ui', 'app.html'),
    title: 'Codex Swarm',
  });
  await buildSingleHtml({
    entryFile: path.join(rootDir, 'ui-src', 'approval-card.js'),
    outFile: path.join(rootDir, 'ui', 'approval-card.html'),
    title: 'Codex Swarm Approval',
    transparentBody: true,
  });
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
