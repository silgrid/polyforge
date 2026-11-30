import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const workspaceServer = 'pf_workspace';
const readName = 'workspace_read';
const writeName = 'workspace_write';
const worker = fileURLToPath(new URL('./workspace-worker.py', import.meta.url));
const schema = (name, operation) => ({
  name,
  description: `${operation === 'read' ? 'Read' : 'Write'} a text file using a project-relative path.`,
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string' }, ...(operation === 'write' ? { text: { type: 'string' } } : {}) },
    required: operation === 'write' ? ['path', 'text'] : ['path'],
    additionalProperties: false,
  },
});

export function workspaceToolNames(profile) {
  return (profile === 'workspace' ? [readName, writeName] : [readName]).map(name => `mcp__${workspaceServer}__${name}`);
}

export function workspaceRequest(profile, name, input) {
  const operation = name === readName ? 'read' : name === writeName && profile === 'workspace' ? 'write' : undefined;
  if (!operation || !input || typeof input !== 'object' || Array.isArray(input)) return;
  const { path, text } = input;
  const allowed = operation === 'write' ? ['path', 'text'] : ['path'];
  if (!Object.keys(input).every(key => allowed.includes(key)) || typeof path !== 'string' ||
      Buffer.byteLength(path) > 512 || /[\x00-\x1f\x7f\\]/.test(path) ||
      path.split('/').some(part => !part || ['.', '..', '.git', '.claude', '.pi', '.polyforge', '.mcp.json', '.claude.json'].includes(part)) ||
      (operation === 'write' && (typeof text !== 'string' || Buffer.byteLength(text) > 65536))) return;
  return operation === 'read' ? { operation, path } : { operation, path, text };
}

const toolResult = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });

function runWorker(root, profile, request) {
  return new Promise(resolve => {
    const child = execFile('/usr/bin/python3', ['-I', '-S', worker, root, profile], {
      cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C.UTF-8' }, timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 96 * 1024,
    }, (error, stdout) => {
      if (!error) {
        try {
          const reply = JSON.parse(stdout);
          if (reply.ok === true && typeof reply.text === 'string') return resolve(toolResult(reply.text));
          if (reply.ok === false && typeof reply.error === 'string') return resolve(toolResult(reply.error, true));
        } catch { /* The worker response failed validation. */ }
      }
      resolve(toolResult('The isolated file worker was unavailable.', true));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

async function serve(root, profile) {
  if (!root?.startsWith('/') || !['read-only', 'workspace'].includes(profile)) throw new Error('Invalid workspace broker configuration');
  const tools = [schema(readName, 'read'), ...(profile === 'workspace' ? [schema(writeName, 'write')] : [])];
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
