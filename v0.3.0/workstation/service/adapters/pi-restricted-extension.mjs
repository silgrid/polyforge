import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('./workspace-worker.py', import.meta.url));
const resultLimit = 8 * 1024;
const writeLimit = 64 * 1024;
const pathParam = { type: 'string', maxLength: 512 };
const confirmationTimeout = 60_000;
const confirmationTitle = 'Approve workspace write';

function textResult(text) {
  const result = { content: [{ type: 'text', text }], details: {} };
  const block = result.content[0];
  if (Buffer.byteLength(JSON.stringify(result)) <= resultLimit) return result;
  const points = [...text];
  const marker = '\n[tool output truncated]';
  let low = 0;
  let high = points.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    block.text = points.slice(0, mid).join('') + marker;
    if (Buffer.byteLength(JSON.stringify(result)) <= resultLimit) low = mid;
    else high = mid - 1;
  }
  block.text = points.slice(0, low).join('') + marker;
  return result;
}

// The worker runs one request (`<root> <profile>`) or, with `--check <profile>`, only judges it without opening anything.
function invokeWorker(root, args, request, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/python3', ['-I', '-S', worker, ...args], {
      cwd: root, env: { LC_ALL: 'C.UTF-8' }, signal, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024,
    }, (error, stdout) => {
      if (error) return reject(new Error('Workspace worker failed.'));
      let result;
      try { result = JSON.parse(stdout); } catch { /* invalid response */ }
      if (result?.ok === true && typeof result.text === 'string') return resolve(textResult(result.text));
      const message = result?.ok === false && typeof result.error === 'string'
        ? result.error.slice(0, 512) : 'Invalid workspace worker response.';
      reject(new Error(message));
    });
    child.stdin.on('error', () => reject(new Error('Workspace worker failed.')));
    child.stdin.end(`${JSON.stringify(request)}\n`);
  });
}

export default function (pi) {
  const { PF_PI_RESTRICTED_ROOT: root, PF_PI_RESTRICTED_PROFILE: profile, PF_PI_RESTRICTED_NONCE: nonce } = process.env;
  if (!root || !nonce || !['confirm', 'workspace', 'read-only'].includes(profile)) {
    throw new Error('Missing restricted Pi launch configuration.');
  }
  for (const [operation, label, description] of [
    ['read', 'Workspace read', 'Read a workspace text file.'],
    ['list', 'Workspace list', 'List a workspace directory. Use "." for the workspace root.'],
  ]) {
    pi.registerTool({
      name: `workspace_${operation}`, label, description,
      parameters: { type: 'object', properties: { path: pathParam }, required: ['path'], additionalProperties: false },
      async execute(_id, { path }, signal) {
        return invokeWorker(root, [root, 'read-only'], { operation, path }, signal);
      },
    });
  }
  if (profile !== 'read-only') {
    pi.registerTool({
      name: 'workspace_write', label: 'Workspace write', description: 'Write a workspace text file.',
      parameters: {
        type: 'object', properties: { path: pathParam, text: { type: 'string', maxLength: writeLimit } },
        required: ['path', 'text'], additionalProperties: false,
      },
      executionMode: 'sequential',
      async execute(id, { path, text }, signal, _update, ctx) {
        signal?.throwIfAborted();
        const bytes = Buffer.byteLength(text);
        if (bytes > writeLimit) throw new Error('The text exceeds the file-write limit.');
        if (profile === 'confirm') {
          // A write the worker would refuse (a reserved name, a path out of the workspace) is refused before the owner
          // is asked, as Claude's broker does (claude.ts approveRequest).
          await invokeWorker(root, ['--check', 'workspace'], { operation: 'write', path, text }, signal);
          const digest = createHash('sha256').update(text).digest('hex');
          const preview = JSON.stringify(text.slice(0, 512));
          const detail = `${JSON.stringify(path)} · ${JSON.stringify(id)} · ${bytes} bytes\nSHA-256 ${digest}\n${preview}${text.length > 512 ? ' [preview]' : ''}`;
          if (!ctx.hasUI || await ctx.ui.confirm(confirmationTitle, detail, { signal, timeout: confirmationTimeout }) !== true) {
            throw new Error('Workspace write declined.');
          }
        }
        return invokeWorker(root, [root, 'workspace'], { operation: 'write', path, text }, signal);
      },
    });
  }
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.notify(JSON.stringify({ nonce, profile, tools: pi.getActiveTools(), hasUI: ctx.hasUI }), 'info');
  });
}
