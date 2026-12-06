import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { claudeEfforts, modelRef } from '@polyforge/shared';
import type { HarnessPicks } from '@polyforge/shared';
import { contains } from '../config.ts';
import { HttpError, record } from '../http.ts';
import { locateClaudeResumeTranscript } from './claude-fork.ts';
import type { AccessCapability, RuntimeInput } from './types.ts';
import { workspaceServer, workspaceToolNames } from './claude-workspace-mcp.mjs';

export type RestrictedClaudeProfile = 'workspace' | 'read-only';
// Linux x64 binary exercised by the workstation's native acceptance probe.
const cliHash = 'b6b3647d981130dc44fc670846ae97b6cde531ffb667cf9c4d17cfcafb38cb37';
const python = '/usr/bin/python3';
const broker = fileURLToPath(new URL('./claude-workspace-mcp.mjs', import.meta.url));
const worker = fileURLToPath(new URL('./workspace-worker.py', import.meta.url));
const executablePath = '/usr/local/bin/claude';
const probeEnv = { PATH: '/usr/bin:/bin', LC_ALL: 'C.UTF-8' };
const probe = { env: probeEnv, timeout: 5000, cwd: '/', maxBuffer: 4096, encoding: 'utf8' as const, killSignal: 'SIGKILL' as const };
const run = promisify(execFile);
const managedSettingsEnv = ['CLAUDE_CODE_MANAGED_SETTINGS_PATH', 'CLAUDE_CODE_REMOTE_SETTINGS_PATH'];
export const unsupportedEnv = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_HOST_CREDS_FILE', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];

const refusalReasons = {
  platform: '项目内隔离和只读隔离仅支持 Linux x64。',
  managedOverride: '项目内隔离和只读隔离无法核验自定义的 Claude 托管设置。',
  managedPolicy: '项目内隔离和只读隔离要求系统中没有 Claude 托管设置或插件目录。',
  authentication: '项目内隔离和只读隔离只支持主机保存的网关，不支持环境变量或 OAuth 鉴权。',
  gateway: '项目内隔离和只读隔离要求 Claude 的 settings.json 只含网关和不涉及认证的环境变量。',
  model: 'Claude 模型或 Effort 选择不受支持。',
  executable: '项目内隔离和只读隔离需要 root 安装的 Claude Code 2.1.326。',
  version: '项目内隔离和只读隔离仅支持 Claude Code 2.1.326（Linux x64）。',
  paths: '项目内隔离和只读隔离需要工作区外的运行目录和可执行文件。',
  worker: '项目内隔离和只读隔离需要系统支持 Landlock 和 seccomp。',
  transcript: '无法验证原生 Claude 会话记录。',
  missingTranscript: '请先在按需确认下完成一轮对话。',
  noSession: '项目内隔离和只读隔离需要可续接的 Claude 会话。',
  unknown: '无法核验 Claude 运行环境。',
} as const;

const startRefusalHint = '可在会话的权限设置里改用「按需确认」后继续。';

class ClaudeReadinessError extends Error {
  readonly reason: keyof typeof refusalReasons;

  constructor(reason: keyof typeof refusalReasons) {
    super(refusalReasons[reason]);
    this.reason = reason;
  }
}

const absent = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
const overlaps = (left: string, right: string) => contains(left, right) || contains(right, left);

function checkPolicy(): void {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new ClaudeReadinessError('platform');
  if (managedSettingsEnv.some(name => process.env[name])) {
    throw new ClaudeReadinessError('managedOverride');
  }
  try { lstatSync('/etc/claude-code'); }
  catch (error) { if (absent(error)) return; }
  throw new ClaudeReadinessError('managedPolicy');
}

function gateway(cwd: string) {
  if (unsupportedEnv.some(name => process.env[name])) throw new ClaudeReadinessError('authentication');
  const config = join(homedir(), '.claude');
  try {
    if (!isAbsolute(config) || realpathSync(config) !== config || overlaps(cwd, config)) throw new Error();
    const dir = lstatSync(config);
    if (!dir.isDirectory() || dir.uid !== process.getuid!() || (dir.mode & 0o022) !== 0) throw new Error();
    const fd = openSync(join(config, 'settings.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.uid !== BigInt(process.getuid!()) || before.nlink !== 1n || (before.mode & 0o077n) !== 0n || before.size > 65_536n) throw new Error();
      const bytes = Buffer.alloc(Number(before.size) + 1);
      const size = readSync(fd, bytes, 0, bytes.length, 0);
      const after = fstatSync(fd, { bigint: true });
      if (size !== Number(before.size) || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs || before.size !== after.size) throw new Error();
      const credentials = restrictedGatewayCredentials(JSON.parse(bytes.subarray(0, size).toString('utf8')));
      if (!credentials) throw new Error();
      return { config, credentials };
    } finally { closeSync(fd); }
  } catch {
    throw new ClaudeReadinessError('gateway');
  }
}

/**
 * The gateway credentials a restricted profile runs on, from the parsed ~/.claude/settings.json: exactly `env` and the
 * gateway marker at the top, the marker's name and address, the address trusted and equal to `ANTHROPIC_BASE_URL`, and
 * a literal `ANTHROPIC_AUTH_TOKEN`. Other `env` entries (设置 › Harness › 环境变量, polyforge#326) may sit beside the pair
 * when each is a string and none signs in or points at other settings (unsupportedEnv, the managed-settings paths): the
 * profile runs on its own CLAUDE_CONFIG_DIR and environment, which carry the pair alone. Undefined for any other shape.
 */
export function restrictedGatewayCredentials(parsed: unknown): { ANTHROPIC_BASE_URL: string; ANTHROPIC_AUTH_TOKEN: string } | undefined {
  const settings = record(parsed);
  const env = record(settings?.env);
  const marker = record(settings?.polyforgeConnection);
  const base = env?.ANTHROPIC_BASE_URL;
  const token = env?.ANTHROPIC_AUTH_TOKEN;
  const others = Object.entries(env ?? {}).filter(([name]) => name !== 'ANTHROPIC_BASE_URL' && name !== 'ANTHROPIC_AUTH_TOKEN');
  if (!settings || Object.keys(settings).length !== 2 || !env ||
      others.some(([name, value]) => typeof value !== 'string' || unsupportedEnv.includes(name) || managedSettingsEnv.includes(name)) ||
      !marker || Object.keys(marker).length !== 2 || typeof marker.name !== 'string' || !marker.name.trim() ||
      typeof base !== 'string' || base !== marker.address || typeof token !== 'string' || !/^[!-~]{1,4096}$/.test(token) ||
      token.startsWith('!') || token.includes('$') || !trustedAddress(base)) return undefined;
  return { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: token };
}

function trustedAddress(value: string): boolean {
  if (value.length > 1024 || /[\s\\?#@%]/u.test(value)) return false;
  const url = new URL(value);
  if (url.href.replace(/\/+$/, '') !== value) return false;
  if (url.protocol === 'http:') return url.hostname === '127.0.0.1' && !!url.port;
  return url.protocol === 'https:' && !url.port && /^[a-z][a-z0-9.-]*\.[a-z][a-z0-9.-]*$/.test(url.hostname) &&
    !/(^|\.)(anthropic\.com|claude\.ai|claude\.com)$|\.(local|localhost|internal|lan|home|arpa)$/.test(url.hostname);
}

function installedBinary(selected: string): string {
  const bin = realpathSync(executablePath);
  if (!selected || realpathSync(selected) !== bin) throw new Error();
  const info = lstatSync(bin);
  if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022) || !contains('/usr/local', bin)) throw new Error();
  for (let parent = dirname(bin); parent !== '/'; parent = dirname(parent)) {
    const dir = lstatSync(parent);
    if (!dir.isDirectory() || dir.uid !== 0 || (dir.mode & 0o022)) throw new Error();
  }
  return bin;
}

function workerReady(stdout: string): boolean {
  try {
    const reply = record(JSON.parse(stdout));
    return reply?.ok === true && reply.text === 'available';
  } catch { return false; }
}

let attestedVersion: { revision: string; verified: boolean } | undefined;
// The worker's Landlock/seccomp probe, kept once it passed (a failed one is asked again): a session's permissions are
// read on every pane mount and run-state change.
let workerProbe: Promise<boolean> | undefined;

function workerAvailable(root: string): Promise<boolean> {
  if (workerProbe) return workerProbe;
  const pending = run(python, ['-I', '-S', worker, '--probe'], { ...probe, cwd: root }).then(({ stdout }) => workerReady(stdout), () => false);
  workerProbe = pending;
  void pending.then(ready => { if (!ready && workerProbe === pending) workerProbe = undefined; });
  return pending;
}

function versionVerified(bin: string): string {
  const fd = openSync(bin, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.uid !== 0n || (info.mode & 0o022n)) throw new Error();
    const revision = `${info.dev}:${info.ino}:${info.ctimeNs}:${info.size}`;
    if (attestedVersion?.revision !== revision) {
      const hash = createHash('sha256');
      const bytes = Buffer.alloc(1024 * 1024);
      let size = 0;
      while ((size = readSync(fd, bytes, 0, bytes.length, null)) > 0) hash.update(bytes.subarray(0, size));
      const verified = hash.digest('hex') === cliHash && fstatSync(fd, { bigint: true }).ctimeNs === info.ctimeNs;
      attestedVersion = { revision, verified };
    }
    if (!attestedVersion.verified) throw new Error();
    return revision;
  } finally { closeSync(fd); }
}

async function restrictedPrerequisites(input: Pick<RuntimeInput, 'id' | 'cwd' | 'stateDir' | 'requested'>, selected: string) {
  checkPolicy();
  if ((input.requested?.model && !modelRef(input.requested.model, false)) ||
      (input.requested?.effort && !claudeEfforts.includes(input.requested.effort))) {
    throw new ClaudeReadinessError('model');
  }
  const root = await realpath(input.cwd).catch(() => { throw new ClaudeReadinessError('paths'); });
  const { config, credentials } = gateway(root);
  let bin: string;
  try { bin = installedBinary(selected); }
  catch { throw new ClaudeReadinessError('executable'); }
  const [state, stateInfo, node, outside] = await Promise.all([
    realpath(input.stateDir), stat(input.stateDir), realpath(process.execPath),
    Promise.all([bin, broker, worker, python].map(path => realpath(path))),
  ]).catch(() => { throw new ClaudeReadinessError('paths'); });
  if (root !== input.cwd || state !== input.stateDir || overlaps(root, state) || overlaps(config, state) ||
      [node, ...outside].some(path => contains(root, path)) || !stateInfo.isDirectory() ||
      stateInfo.uid !== process.getuid!() || (stateInfo.mode & 0o077)) {
    throw new ClaudeReadinessError('paths');
  }
  try { versionVerified(bin); }
  catch { throw new ClaudeReadinessError('version'); }
  if (!await workerAvailable(root)) throw new ClaudeReadinessError('worker');
  const transcript = await locateClaudeResumeTranscript(input, config).catch(() => { throw new ClaudeReadinessError('transcript'); });
  if (!transcript) throw new ClaudeReadinessError('missingTranscript');
  checkPolicy();
  return { root, state, bin, node, credentials, transcript };
}

/**
 * What a Claude session can start here: every soft point (Claude's own modes and rules; files workspace needs Claude
 * Code ≥ 2.1.314, below the supported minimum harnesses.ts minimumHarnessVersions.claude), and a hard point once the
 * restricted profile's prerequisites hold for the session (never for a new-session default: no session to resume yet).
 */
export async function claudeAccessCapability(cwd: string, requested: HarnessPicks | undefined, stateDir: string | undefined,
  selected: string): Promise<AccessCapability> {
  let restricted: string | undefined = refusalReasons.noSession;
  if (stateDir !== undefined) {
    try {
      await restrictedPrerequisites({ id: basename(dirname(stateDir)), cwd, stateDir, requested }, selected);
      restricted = undefined;
    } catch (error) {
      restricted = refusalReasons[error instanceof ClaudeReadinessError ? error.reason : 'unknown'];
    }
  }
  return { refusal: access => access.enforce === 'hard' ? restricted : undefined };
}

export async function prepareRestrictedClaude(input: RuntimeInput, profile: RestrictedClaudeProfile, selected: string) {
  // A session that cannot start with its saved profile here (one restored from the archive after a Claude Code update,
  // say) is told why and that 按需确认 always starts.
  const { root, state, bin, node, credentials, transcript } = await restrictedPrerequisites(input, selected).catch((error: unknown) => {
    throw error instanceof ClaudeReadinessError ? new HttpError(409, `${error.message}${startRefusalHint}`) : error;
  });
  const home = await mkdtemp(join(state, 'claude-restricted-'));
  const dispose = () => rm(home, { recursive: true, force: true }).catch(() => undefined);
  try {
    const cwd = join(home, 'cwd');
    await mkdir(cwd, { mode: 0o700 });
    const env = { ...probeEnv, HOME: home, XDG_CONFIG_HOME: join(home, 'xdg'), XDG_CACHE_HOME: join(home, 'cache'),
      XDG_DATA_HOME: join(home, 'data'), CLAUDE_CONFIG_DIR: join(home, '.claude'), TMPDIR: home, ...credentials,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' };
    const mcp = JSON.stringify({ mcpServers: { [workspaceServer]: { type: 'stdio', command: node, args: [broker, root, profile] } } });
    const args = ['--bare', '--restricted', '--strict-mcp-config', '--tools', '', '--mcp-config', mcp];
    return { bin, cwd, env, args, dispose, profile, transcript };
  } catch (error) {
    await dispose();
    throw error;
  }
}

export function confirmsRestrictedClaude(frame: Record<string, unknown>, profile: RestrictedClaudeProfile): boolean {
  const expected = workspaceToolNames(profile);
  if (frame.permissionMode !== 'default' || !Array.isArray(frame.tools) || frame.tools.length !== expected.length ||
      !expected.every((name: string) => (frame.tools as unknown[]).includes(name)) || !Array.isArray(frame.mcp_servers) || frame.mcp_servers.length !== 1) return false;
  const server = record(frame.mcp_servers[0]);
  return server !== undefined && server.name === workspaceServer && server.status === 'connected' && server.source === 'dynamic';
}
