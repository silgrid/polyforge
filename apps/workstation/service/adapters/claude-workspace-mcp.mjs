import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const workspaceServer = 'pf_workspace';
const readName = 'workspace_read';
const listName = 'workspace_list';
const writeName = 'workspace_write';
const worker = fileURLToPath(new URL('./workspace-worker.py', import.meta.url));
const descriptions = {
  read: 'Read a text file using a project-relative path.',
  list: 'List a project directory using a project-relative path; "." is the project root.',
  write: 'Write a text file using a project-relative path.',
};
const schema = (name, operation) => ({
  name,
  description: descriptions[operation],
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string' }, ...(operation === 'write' ? { text: { type: 'string' } } : {}) },
    required: operation === 'write' ? ['path', 'text'] : ['path'],
    additionalProperties: false,
  },
});

// Both profiles read and list, as Pi's restricted profiles do; `workspace` also writes.
export function workspaceToolNames(profile) {
  return (profile === 'workspace' ? [readName, listName, writeName] : [readName, listName]).map(name => `mcp__${workspaceServer}__${name}`);
}

// A tool call's worker request, judged by its shape alone: paths and sizes are the worker's (`workspaceAllowed`).
export function workspaceRequest(profile, name, input) {
  const operation = name === readName ? 'read' : name === listName ? 'list' : name === writeName && profile === 'workspace' ? 'write' : undefined;
  if (!operation || !input || typeof input !== 'object' || Array.isArray(input)) return;
  const { path, text } = input;
  const allowed = operation === 'write' ? ['path', 'text'] : ['path'];
  if (!Object.keys(input).every(key => allowed.includes(key)) || typeof path !== 'string' ||
      (operation === 'write' && typeof text !== 'string')) return;
  return operation === 'write' ? { operation, path, text } : { operation, path };
}

const toolResult = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });

// The worker's reply, or undefined when it failed or answered out of shape.
function callWorker(args, request) {
  return new Promise(resolve => {
    const child = execFile('/usr/bin/python3', ['-I', '-S', worker, ...args], {
      cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C.UTF-8' }, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 96 * 1024,
    }, (error, stdout) => {
      let reply;
      try { reply = error ? undefined : JSON.parse(stdout); } catch { /* The worker response failed validation. */ }
      resolve(reply?.ok === true && typeof reply.text === 'string' || reply?.ok === false && typeof reply.error === 'string' ? reply : undefined);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

/** Whether the worker's policy admits `request` under `profile`; the worker opens nothing to answer. */
export async function workspaceAllowed(profile, request) {
  return (await callWorker(['--check', profile], request))?.ok === true;
}

async function runWorker(root, profile, request) {
  const reply = await callWorker([root, profile], request);
  return reply ? toolResult(reply.ok ? reply.text : reply.error, !reply.ok) : toolResult('The isolated file worker was unavailable.', true);
}

async function serve(root, profile) {
  if (!root?.startsWith('/') || !['read-only', 'workspace'].includes(profile)) throw new Error('Invalid workspace broker configuration');
  const tools = [schema(readName, 'read'), schema(listName, 'list'), ...(profile === 'workspace' ? [schema(writeName, 'write')] : [])];
  for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (request.id === undefined) continue;
    const reply = { jsonrpc: '2.0', id: request.id };
    switch (request.method) {
      case 'initialize':
        reply.result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: workspaceServer, version: '1.0.0' } };
        break;
      case 'ping':
        reply.result = {};
        break;
      case 'tools/list':
        reply.result = { tools };
        break;
      case 'tools/call': {
        const action = workspaceRequest(profile, request.params?.name, request.params?.arguments);
        reply.result = action ? await runWorker(root, profile, action) : toolResult('This workspace operation or path is unavailable.', true);
        break;
      }
      default:
        reply.error = { code: -32601, message: 'Method not available.' };
    }
    process.stdout.write(`${JSON.stringify(reply)}\n`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await serve(process.argv[2], process.argv[3]);
