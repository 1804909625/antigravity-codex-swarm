import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function resolveCodexInvocation() {
  if (process.env.CODEX_JS_PATH && fs.existsSync(process.env.CODEX_JS_PATH)) {
    return {
      command: process.execPath,
      argsPrefix: [process.env.CODEX_JS_PATH],
      shell: false,
      resolvedPath: process.env.CODEX_JS_PATH,
    };
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const appData =
      process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    candidates.push(
      path.join(
        appData,
        'npm',
        'node_modules',
        '@openai',
        'codex',
        'bin',
        'codex.js',
      ),
    );
    const where = spawnSync('where.exe', ['codex'], {
      encoding: 'utf8',
      timeout: 5000,
    });
    if (where.status === 0 && where.stdout) {
      for (const rawLine of where.stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const dir = path.dirname(line);
        candidates.push(
          path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
        );
      }
    }
  } else {
    const which = spawnSync('which', ['codex'], {
      encoding: 'utf8',
      timeout: 5000,
    });
    if (which.status === 0 && which.stdout.trim()) {
      return {
        command: which.stdout.trim().split(/\r?\n/)[0],
        argsPrefix: [],
        shell: false,
        resolvedPath: which.stdout.trim().split(/\r?\n/)[0],
      };
    }
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return {
        command: process.execPath,
        argsPrefix: [candidate],
        shell: false,
        resolvedPath: candidate,
      };
    }
  }

  return {
    command: process.platform === 'win32' ? 'codex.cmd' : 'codex',
    argsPrefix: [],
    shell: process.platform === 'win32',
    resolvedPath: 'codex (PATH)',
  };
}

export function summarizeJsonlEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const type = String(ev.type || '');
  if (type === 'thread.started') {
    return {
      type,
      threadId: ev.thread_id || ev.thread?.id || null,
      text: `Thread started (${ev.thread_id || ev.thread?.id || 'unknown'})`,
    };
  }
  if (type === 'turn.started') {
    return { type, text: 'Turn started' };
  }
  if (type === 'turn.completed') {
    const usage = ev.usage || {};
    return {
      type,
      usage,
      text: `Turn completed (in=${usage.input_tokens ?? '?'}, out=${usage.output_tokens ?? '?'})`,
    };
  }
  if (type === 'item.completed' || type === 'item.started') {
    const item = ev.item || {};
    const itemType = String(item.type || '');
    if (itemType === 'agent_message' && item.text) {
      return {
        type,
        itemType,
        agentMessage: String(item.text),
        text: `Agent message (${String(item.text).length} chars)`,
      };
    }
    if (itemType === 'command_execution') {
      return {
        type,
        itemType,
        text: `Command ${type === 'item.started' ? 'started' : 'done'}: ${String(item.command || '').slice(0, 120)}`,
      };
    }
    if (itemType === 'file_change') {
      const files = Array.isArray(item.changes)
        ? item.changes.map((c) => c?.path).filter(Boolean)
        : [];
      return {
        type,
        itemType,
        files,
        text: `File change: ${files.join(', ') || 'updated'}`,
      };
    }
    if (itemType === 'reasoning') {
      return {
        type,
        itemType,
        text: `Reasoning: ${String(item.text || '').slice(0, 120)}`,
      };
    }
    return { type, itemType, text: `${type} (${itemType || 'item'})` };
  }
  if (type === 'error' || type === 'turn.failed') {
    return {
      type,
      error: ev.message || ev.error?.message || JSON.stringify(ev),
      text: `Error: ${ev.message || ev.error?.message || 'unknown'}`,
    };
  }
  return { type: type || 'event', text: type || 'event' };
}

export function detectGitChangedFiles(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return [];
  const res = spawnSync('git', ['status', '--short'], {
    cwd,
    encoding: 'utf8',
    timeout: 5000,
  });
  if (res.status !== 0 || !res.stdout) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .slice(0, 100);
}

export function buildCodexArgs({
  model,
  reasoningEffort,
  serviceTier,
  approvalPolicy = 'never',
  sandbox,
  cwd,
  threadId,
  outputFile,
  skipGitRepoCheck = true,
  ephemeral = false,
}) {
  const args = [];
  if (threadId) {
    args.push('exec', 'resume', threadId, '-', '--json', '-o', outputFile);
  } else {
    args.push('exec', '--json', '-o', outputFile);
  }

  if (model) {
    args.push('-m', model);
  }
  if (reasoningEffort) {
    args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
  }
  if (serviceTier && serviceTier !== 'default') {
    args.push('-c', `service_tier="${serviceTier}"`);
  }
  if (approvalPolicy) {
    args.push('-c', `approval_policy="${approvalPolicy}"`);
  }
  if (!threadId && sandbox) {
    args.push('-s', sandbox);
  }
  if (!threadId && cwd) {
    args.push('-C', cwd);
  }
  if (skipGitRepoCheck) {
    args.push('--skip-git-repo-check');
  }
  if (ephemeral) {
    args.push('--ephemeral');
  }
  if (!threadId) {
    args.push('-');
  }
  return args;
}

export function runCodexTurn({
  cwd = process.cwd(),
  model,
  reasoningEffort,
  serviceTier = 'default',
  approvalPolicy = 'never',
  sandbox = 'workspace-write',
  prompt,
  threadId = null,
  skipGitRepoCheck = true,
  ephemeral = false,
  timeoutMs = 15 * 60 * 1000,
  onEvent = null,
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const inv = resolveCodexInvocation();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-swarm-out-'));
    const outputFile = path.join(
      tmpDir,
      `last_${crypto.randomBytes(4).toString('hex')}.md`,
    );

    const cliArgs = buildCodexArgs({
      model,
      reasoningEffort,
      serviceTier,
      approvalPolicy,
      sandbox,
      cwd,
      threadId,
      outputFile,
      skipGitRepoCheck,
      ephemeral,
    });

    const child = spawn(inv.command, [...inv.argsPrefix, ...cliArgs], {
      cwd,
      shell: inv.shell,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let detectedThreadId = threadId || null;
    let lastAgentMessage = '';
    let lastJsonlError = '';
    let usage = null;
    const recentEvents = [];
    const touchedFiles = new Set();
    let stderrBuf = '';
    let stdoutLineBuf = '';
    let timedOut = false;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill('SIGTERM');
            } catch {
              // ignore
            }
          }, timeoutMs)
        : null;

    function handleLine(line) {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (ev.thread_id && !detectedThreadId) {
        detectedThreadId = String(ev.thread_id);
      }
      if (ev.session_id && !detectedThreadId) {
        detectedThreadId = String(ev.session_id);
      }
      const summary = summarizeJsonlEvent(ev);
      if (summary) {
        if (summary.threadId && !detectedThreadId) {
          detectedThreadId = String(summary.threadId);
        }
        if (summary.agentMessage) {
          lastAgentMessage = summary.agentMessage;
        }
        if (summary.error) {
          lastJsonlError = summary.error;
        }
        if (summary.usage) {
          usage = summary.usage;
        }
        if (Array.isArray(summary.files)) {
          for (const f of summary.files) touchedFiles.add(f);
        }
        recentEvents.push({
          ts: new Date().toISOString(),
          type: summary.type,
          text: summary.text,
        });
        if (recentEvents.length > 40) recentEvents.shift();
        if (onEvent) {
          try {
            onEvent({ summary, threadId: detectedThreadId, recentEvents });
          } catch {
            // ignore callback errors
          }
        }
      }
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutLineBuf += chunk;
      let idx;
      while ((idx = stdoutLineBuf.indexOf('\n')) !== -1) {
        const line = stdoutLineBuf.slice(0, idx);
        stdoutLineBuf = stdoutLineBuf.slice(idx + 1);
        handleLine(line);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 16384) {
        stderrBuf += chunk;
      }
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      resolve({
        ok: false,
        exitCode: -1,
        durationMs: Date.now() - startedAt,
        threadId: detectedThreadId,
        lastMessage: '',
        changedFiles: [...touchedFiles],
        gitStatus: detectGitChangedFiles(cwd),
        usage,
        recentEvents,
        stderr: stderrBuf,
        error: `Failed to spawn codex (${inv.resolvedPath}): ${err.message}`,
      });
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (stdoutLineBuf.trim()) handleLine(stdoutLineBuf);

      let fileMessage = '';
      try {
        if (fs.existsSync(outputFile)) {
          fileMessage = fs.readFileSync(outputFile, 'utf8').trim();
        }
      } catch {
        // ignore
      }
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }

      const finalMessage = fileMessage || lastAgentMessage || '';
      const ok = !timedOut && code === 0;
      resolve({
        ok,
        exitCode: code,
        timedOut,
        durationMs: Date.now() - startedAt,
        threadId: detectedThreadId,
        lastMessage: finalMessage,
        changedFiles: [...touchedFiles],
        gitStatus: detectGitChangedFiles(cwd),
        usage,
        recentEvents,
        stderr: stderrBuf.trim(),
        error: timedOut
          ? `Codex execution timed out after ${timeoutMs}ms`
          : code !== 0
            ? `Codex exited with code ${code}${lastJsonlError ? `: ${lastJsonlError}` : stderrBuf ? `: ${stderrBuf.trim().slice(0, 600)}` : ''}`
            : null,
      });
    });

    child.stdin.write(String(prompt || ''), 'utf8');
    child.stdin.end();
  });
}
