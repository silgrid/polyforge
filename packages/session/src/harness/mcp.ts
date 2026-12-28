import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import { harnessLabel, object } from '@polyforge/contract';
import { failure, withUserBin } from '@polyforge/kernel';
import { probeClaudeMcp } from '../adapters/claude-options.ts';
import { piMcpServers } from '../adapters/pi-options.ts';
import { claudeAccount, claudeMcpServers, withClaudeSettings } from '../claude-account.ts';
import { launchEnvironment } from '../driver.ts';

export type McpHarness = 'pi' | 'claude';
type McpServer = { name: string; address: string };
type McpState = 'connected' | 'sign-in' | 'disabled' | 'failed';
type NewServer = { name: string; url?: string; command?: string; secrets: string };

const checkMs = { pi: 65_000, claude: 35_000 };
const states: Record<string, McpState> = { connected: 'connected', 'needs-auth': 'sign-in', disabled: 'disabled' };

function addressOf(value: unknown): string {
  const server = object(value);
  if (typeof server?.url === 'string') return URL.parse(server.url)?.host ?? '';
  const args = Array.isArray(server?.args) ? server.args as string[] : [];
  const plain = args.findIndex(arg => !arg.startsWith('-'));
  const before = args[plain - 1];
  const optionValue = before !== undefined && before !== '-y' && before !== '--yes';
  return [basename(String(server?.command ?? '')), optionValue ? undefined : args[plain]].filter(Boolean).join(' ');
}

function secretPairs(text: string, separator: ':' | '='): [string, string][] {
  return text.split('\n').filter(line => line.trim()).map(line => {
    const at = line.indexOf(separator);
    if (at < 1) throw failure(400, separator === ':' ? '请求头每行写成「名字: 值」。' : '环境变量每行写成「名字=值」。');
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
  });
}

export function createHarnessMcp({ state, executable, piEnv }: {
  state: string; executable: (harness: McpHarness) => string | undefined; piEnv: () => Record<string, string>;
}) {
  function read(harness: McpHarness): { servers: McpServer[] } {
    const servers = harness === 'pi' ? piMcpServers() : claudeMcpServers() ?? {};
    return { servers: Object.entries(servers).map(([name, server]) => ({ name, address: addressOf(server) })) };
  }

  function launch(harness: McpHarness) {
    const binary = executable(harness);
    if (!binary) throw failure(409, `${harnessLabel(harness)} 还没有安装。`);
    return { binary, env: launchEnvironment(harness, { kind: 'interactive' }, withUserBin(process.env), harness === 'pi' ? piEnv() : undefined) };
  }

  function run(harness: McpHarness, args: string[], input = '') {
    const { binary, env } = launch(harness);
    return new Promise<{ failed: boolean; stdout: string; stderr: string }>(resolve => {
      const child = execFile(binary, ['mcp', ...args], { cwd: homedir(), env, timeout: checkMs[harness], killSignal: 'SIGKILL' },
        (error, stdout, stderr) => resolve({ failed: !!error, stdout, stderr }));
      child.stdin!.on('error', () => {});
      child.stdin!.end(input);
    });
  }

  async function change(harness: McpHarness, args: string[], input?: string) {
    const { failed, stdout, stderr } = await run(harness, args, input);
    if (failed) throw failure(502, stderr.trim() || stdout.trim() || `${harnessLabel(harness)} 没有完成这次改动。`);
    return read(harness);
  }

  async function add(harness: McpHarness, { name, url, command = '', secrets }: NewServer) {
    const pairs = secretPairs(secrets, url ? ':' : '=');
    const [program, ...args] = command.trim().split(/\s+/);
    if (harness === 'claude') return change(harness, ['add-json', '-s', 'user', name, '-'], JSON.stringify(url
      ? { type: 'http', url, headers: Object.fromEntries(pairs) } : { type: 'stdio', command: program, args, env: Object.fromEntries(pairs) }));
    const options = pairs.flatMap(([key, value]) => [url ? '--header' : '--env', `${key}=${value}`]);
    return change(harness, ['add', name, ...(url ? ['--url', url, ...options] : [...options, '--', program!, ...args])]);
  }

  async function reported(harness: McpHarness): Promise<{ rows: unknown; signIn: (name: string) => string }> {
    if (harness === 'pi') {
      const { stdout, stderr } = await run(harness, ['list', '--json']);
      try { return { rows: JSON.parse(stdout).servers, signIn: name => `pi mcp login ${name}` }; }
      catch { throw failure(502, stderr.trim() || 'Pi 没有报告连接状态。'); }
    }
    const { binary, env } = launch(harness);
    const account = claudeAccount(state);
    const rows = await probeClaudeMcp(binary, withClaudeSettings(account.mcpArgs, account.settings), homedir(), { ...env, ...account.env }, checkMs.claude);
    if (!rows) throw failure(502, 'Claude Code 没有报告连接状态。');
    const dir = account.env.CLAUDE_CONFIG_DIR;
    return { rows, signIn: name => dir ? `CLAUDE_CONFIG_DIR='${dir}' claude --mcp-config="$HOME/.claude.json"` : `claude mcp login --no-browser ${name}` };
  }

  async function check(harness: McpHarness): Promise<{ servers: (McpServer & { state: McpState; signIn?: string })[] }> {
    if (!read(harness).servers.length) return { servers: [] };
    const { rows, signIn } = await reported(harness);
    const said = new Map((rows as { name: string; status?: string; state?: string }[]).map(row => [row.name, states[row.status ?? row.state ?? '']]));
    return { servers: read(harness).servers.map(server => {
      const state = said.get(server.name) ?? 'failed';
      return { ...server, state, ...(state === 'sign-in' && { signIn: signIn(server.name) }) };
    }) };
  }

  return { read, add, check,
    remove: (harness: McpHarness, name: string) => change(harness, ['remove', ...(harness === 'claude' ? ['-s', 'user'] : []), name]) };
}
