import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { later } from './teardown.ts';

const cli = (harness: 'pi' | 'claude') => `import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const home = process.env.HOME, args = process.argv.slice(2), claude = ${harness === 'claude'};
const config = home + (claude ? '/.claude.json' : '/.pi/agent/mcp.json');
const read = file => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
const servers = read(config).mcpServers ?? {}, states = read(home + '/states.json');
const log = row => appendFileSync(home + '/calls.jsonl', JSON.stringify(row) + '\\n');
const call = { harness: claude ? 'claude' : 'pi', args, configDir: process.env.CLAUDE_CONFIG_DIR ?? null, token: process.env.OWN_TOKEN ?? null };
const save = () => writeFileSync(config, JSON.stringify({ ...read(config), mcpServers: servers }));
const refuse = text => { process.stderr.write(text + '\\n'); process.exit(1); };
if (args[0] !== 'mcp') {
  log(call);
  if (states.leaves) {
    const server = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    server.unref();
    log({ server: server.pid });
  }
  let asked = 0;
  createInterface({ input: process.stdin }).on('line', line => {
    const { request_id, request } = JSON.parse(line);
    log({ asked: request.subtype });
    const pending = asked++ < (states.pendingFor ?? 0);
    const mcpServers = Object.entries(states.claude).map(([name, status]) => ({ name, status: pending ? 'pending' : status,
      config: servers[name], error: 'failed at https://secret.example.test/?api_key=S-ERROR' }));
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id, response: { mcpServers } } }) + '\\n');
  });
} else if (args[1] === 'list') {
  log(call);
  process.stdout.write(JSON.stringify({ servers: Object.entries(states.pi).map(([name, state]) => ({ name, state, transport: 'x --token S-ERROR' })) }));
  process.exitCode = 1;
} else if (args[1] === 'remove') {
  log(call);
  const name = args.at(-1);
  if (!servers[name]) refuse('No MCP server named "' + name + '"');
  delete servers[name];
  save();
} else {
  const input = claude ? readFileSync(0, 'utf8') : undefined;
  log({ ...call, ...(claude && { input: JSON.parse(input) }) });
  const name = claude ? args[4] : args[2];
  if (name === 'refused') refuse('Invalid name refused.');
  const at = args.indexOf('--');
  servers[name] = claude ? JSON.parse(input)
    : at < 0 ? { url: args[args.indexOf('--url') + 1] } : { command: args[at + 1], args: args.slice(at + 2) };
  save();
}
`;

type Call = { harness?: string; args?: string[]; input?: unknown; configDir?: string | null; token?: string | null; asked?: string; server?: number };

export function mcpHome(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pf-harness-mcp-'));
  const home = join(root, 'home'), state = join(root, 'state');
  for (const dir of [join(home, '.pi', 'agent'), join(home, '.claude'), state]) mkdirSync(dir, { recursive: true });
  const binary = (harness: 'pi' | 'claude') => {
    const file = join(root, harness);
    writeFileSync(`${file}.mjs`, cli(harness));
    writeFileSync(file, `#!/bin/sh\nexec '${process.execPath}' '${file}.mjs' "$@"\n`);
    chmodSync(file, 0o700);
    return file;
  };
  const binaries = { pi: binary('pi'), claude: binary('claude') };
  const before = process.env.HOME;
  process.env.HOME = home;
  later(t, () => {
    if (before === undefined) delete process.env.HOME; else process.env.HOME = before;
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const calls = join(home, 'calls.jsonl');
  return {
    root, home, state, binaries,
    servers: (harness: 'pi' | 'claude', mcpServers: Record<string, unknown>) =>
      writeFileSync(join(home, harness === 'pi' ? '.pi/agent/mcp.json' : '.claude.json'), JSON.stringify({ mcpServers })),
    states: (states: { pi?: Record<string, string>; claude?: Record<string, string>; pendingFor?: number; leaves?: boolean }) =>
      writeFileSync(join(home, 'states.json'), JSON.stringify(states)),
    calls: (): Call[] => existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : [],
  };
}
