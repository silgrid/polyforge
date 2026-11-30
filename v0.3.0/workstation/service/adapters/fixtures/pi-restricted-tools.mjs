import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const limit = 8 * 1024;
const marker = '\n[tool output truncated]';
const worker = fileURLToPath(new URL('../workspace-worker.py', import.meta.url));

function textResult(text) {
  const result = { content: [{ type: 'text', text }], details: {} };
  const block = result.content[0];
  if (Buffer.byteLength(JSON.stringify(result)) <= limit) return result;
  const points = [...text];
  let low = 0;
  let high = points.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    block.text = points.slice(0, mid).join('') + marker;
    if (Buffer.byteLength(JSON.stringify(result)) <= limit) low = mid;
    else high = mid - 1;
  }
  block.text = points.slice(0, low).join('') + marker;
  return result;
}

function invokeWorker(root, profile, request, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/python3', ['-I', '-S', worker, root, profile], {
      cwd: root, env: { LC_ALL: 'C.UTF-8' }, signal, timeout: 5000, maxBuffer: 128 * 1024,
    }, (error, stdout) => {
      if (error) return reject(new Error('File worker failed'));
      try {
        const result = JSON.parse(stdout);
        if (result.ok === true && typeof result.text === 'string') return resolve(textResult(result.text));
        if (result.ok === false && typeof result.error === 'string') return reject(new Error(result.error));
      } catch {
        // The worker protocol admits exactly one JSON result.
      }
      reject(new Error('Invalid file worker response'));
    });
    child.stdin.on('error', reject);
    child.stdin.end(`${JSON.stringify(request)}\n`);
  });
}

const pathParam = { type: 'string', maxLength: 512 };
const textParam = { type: 'string', maxLength: 1024 };

export function workspaceTools(root, profile, approve) {
  if (!['confirm', 'workspace', 'read-only'].includes(profile)) throw new Error('Unknown probe profile');
  const read = {
    name: 'workspace_read', label: 'Workspace read', description: 'Read a workspace text file',
    parameters: { type: 'object', properties: { path: pathParam }, required: ['path'], additionalProperties: false },
    async execute(_id, { path }, signal) {
      signal?.throwIfAborted();
      return invokeWorker(root, 'read-only', { operation: 'read', path }, signal);
    },
  };
  if (profile === 'read-only') return [read];
  return [read, {
    name: 'workspace_write', label: 'Workspace write', description: 'Write a workspace text file',
    parameters: {
      type: 'object', properties: { path: pathParam, text: textParam },
      required: ['path', 'text'], additionalProperties: false,
    },
    executionMode: 'sequential',
    async execute(id, { path, text }, signal, _update, ctx) {
      signal?.throwIfAborted();
      if (profile === 'confirm' && await approve({ id, path, text, signal, ctx }) !== true) {
        throw new Error('Workspace write declined');
      }
      signal?.throwIfAborted();
      return invokeWorker(root, 'workspace', { operation: 'write', path, text }, signal);
    },
  }];
}
