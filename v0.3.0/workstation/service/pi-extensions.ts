import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { record } from './http.ts';
import { polyforgeDataRoot } from './pi-extensions/common.ts';
import { readSubagentSettings } from './pi-extensions/subagents/settings.ts';

// The Bundle ships two Pi extensions, `station/pi-extensions/<id>/index.ts`, and only a native workstation Pi
// session loads them, with `-e`; nothing is installed into an agent directory, so terminal Pi and pf's step agents
// never see them. Pi exits when any extension fails to load, so each Pi installation (its executable's inode and
// times) is self-checked once against this Bundle's copy before a native session uses them: a Pi started with only
// these extensions must report every handshake before it answers its first RPC command (Pi runs session_start
// before it reads stdin). A failed check, or a native start that dies on one of these files, makes the sessions of
// that installation start without them; the Harness snapshot shows the state, and why, as piExtensions (through Adapter.extensionStatus).
// adapters/pi.ts owns the one instance and gives it the Bundle's directory.

type PiExtension = { id: string; tools: readonly string[] };
export const bundledPiExtensions: readonly PiExtension[] = [
  { id: 'bg-tasks', tools: ['bg_run', 'bg_status', 'bg_output', 'bg_stop'] },
  { id: 'subagents', tools: ['Agent', 'steer_subagent', 'get_subagent_result'] },
];
const protocol = 2;
const checkId = 'polyforge-extension-check';
const lineLimit = 1024 * 1024;

/** What a native Pi launch adds: `-e <file>` for each extension and the tools its `--tools` allowlist must name. */
export type PiExtensionLaunch = { args: string[]; tools: string[] };
type Check = { launch: PiExtensionLaunch } | { reason: string; again?: true };
type Value = Record<string, unknown>;

// An extension's status words, as the host's (PROTOCOL.md §4.3): an interrupted record is a failure.
const backgroundStatus = new Map([['running', 'running'], ['succeeded', 'completed'], ['completed', 'completed'],
  ['stopped', 'stopped'], ['failed', 'failed'], ['interrupted', 'failed']]);

/**
 * The host's `background_task` event for the custom entry an extension appends on every status change of its
 * background work (PROTOCOL.md §4): a command (`polyforge.bg-task`, its log as detail) or a sub-agent, foreground or
 * background (`polyforge.subagent`, its session as detail, steerable while it runs). `toolCallId` names the call that started it. The work lives only as
 * long as its Pi process.
 */
export function piBackgroundTask(value: unknown): Value | undefined {
  const entry = record(value);
  const data = record(entry?.data);
  const status = backgroundStatus.get(String(data?.status));
  if (entry?.type !== 'custom' || !data || !status) return;
  const common = { type: 'background_task', status, ...(typeof data.toolCallId === 'string' ? { toolCallId: data.toolCallId } : {}),
    ...(Number.isSafeInteger(data.startedAt) ? { startedAt: data.startedAt } : {}) };
  if (entry.customType === 'polyforge.bg-task' && typeof data.id === 'string' && typeof data.command === 'string') {
    return { ...common, taskId: data.id, kind: 'bash', label: data.command, detail: 'output' };
  }
  if (entry.customType === 'polyforge.subagent' && typeof data.agentId === 'string' && typeof data.description === 'string') {
    // A running sub-agent (foreground or background) takes steers from the page through its inbox (pi-steer.ts).
    return { ...common, taskId: data.agentId, kind: 'agent', label: data.description, detail: 'transcript',
      ...(status === 'running' ? { steerable: true } : {}),
      // An isolated sub-agent names its git worktree (PROTOCOL.md §11); tool-projection.ts bounds it.
      ...(record(data.worktree) ? { worktree: data.worktree } : {}) };
  }
}

/**
 * The progress of a foreground `Agent` call in its update or result `details` (PROTOCOL.md §5), for the host's
 * `subagent_update`. A background agent's call returns at once; its progress comes as entries.
 */
export function piForegroundAgent(toolName: unknown, result: unknown): Value | undefined {
  const details = record(record(result)?.details);
  return toolName === 'Agent' && details?.kind === 'polyforge-subagent' && details.background !== true ? details : undefined;
}

/**
 * The worktree an isolated `Agent` call names in its result `details` (PROTOCOL.md §11), foreground or background, for
 * the call's card: `{agentId, path, branch, state}`, bounded by tool-projection.ts.
 */
export function piAgentWorktree(toolName: unknown, result: unknown): Value | undefined {
  const details = record(record(result)?.details);
  const worktree = record(details?.worktree);
  return toolName === 'Agent' && details?.kind === 'polyforge-subagent' && typeof details.agentId === 'string' && worktree
    ? { agentId: details.agentId, path: worktree.path, branch: worktree.branch, state: worktree.state } : undefined;
}

/** The handshake an extension sends from session_start: a notify whose text is `{polyforgeExtension, protocol, version, tools}`. */
export function piExtensionHandshake(event: Value): { id: string; protocol: unknown; tools: unknown } | undefined {
  if (event.type !== 'extension_ui_request' || event.method !== 'notify' || typeof event.message !== 'string') return;
  let hello: Value | undefined;
  try { hello = record(JSON.parse(event.message)); } catch { return; }
  return typeof hello?.polyforgeExtension === 'string'
    ? { id: hello.polyforgeExtension, protocol: hello.protocol, tools: hello.tools } : undefined;
}

/** Whether a handshake speaks this host's protocol and registers exactly the tools the allowlist will name. */
function matches(hello: { protocol: unknown; tools: unknown }, extension: PiExtension): boolean {
  const { tools } = hello;
  return hello.protocol === protocol && Array.isArray(tools) && tools.length === extension.tools.length &&
    extension.tools.every(tool => tools.includes(tool));
}

function cleanEnv(home: string): NodeJS.ProcessEnv {
  return { PATH: `${dirname(realpathSync(process.execPath))}:/usr/local/bin:/usr/bin:/bin`, HOME: home, TMPDIR: home,
    LC_ALL: 'C.UTF-8', PI_OFFLINE: '1', PI_TELEMETRY: '0' };
}

/** Pi's own words for a failed load, with the Bundle path shortened. */
function diagnostic(stderr: string, root: string): string | undefined {
  const lines = stderr.split('\n').map(line => line.trim()).filter(Boolean);
  const line = lines.find(text => text.includes('Failed to load extension')) ?? lines[0];
  return line?.replaceAll(`${root}/`, 'pi-extensions/').replace(/^Error: /, '').slice(0, 300);
}

async function selfCheck(binary: string, rootDir: string, extensions: readonly PiExtension[], timeoutMs: number): Promise<Check> {
  let root: string;
  try { root = realpathSync(rootDir); } catch { return { reason: '缺少 Bundle 的 pi-extensions 目录。' }; }
  const entries: string[] = [];
  for (const { id } of extensions) {
    const entry = join(root, id, 'index.ts');
    if (!statSync(entry, { throwIfNoEntry: false })?.isFile()) return { reason: `缺少 pi-extensions/${id}/index.ts。` };
    entries.push(entry);
  }
  const args = entries.flatMap(entry => ['-e', entry]);
  const launch = { args, tools: extensions.flatMap(extension => extension.tools) };
  // A private HOME: the check sees neither the operator's Pi configuration nor their extensions.
  const home = await mkdtemp(join(tmpdir(), 'pf-pi-extensions-'));
  try {
    return await new Promise<Check>(resolve => {
      let outcome: Check | undefined;
      let stdout = '';
      let stderr = '';
      const seen = new Set<string>();
      const child = spawn(binary, ['--mode', 'rpc', '--no-session', '--offline', '--no-approve', '--no-mcp', '--no-skills',
        '--no-prompt-templates', '--no-context-files', '--no-extensions', ...args], {
        cwd: home, env: cleanEnv(home), stdio: 'pipe', windowsHide: true,
      });
      const settle = (result: Check) => {
        if (outcome) return;
        outcome = result;
        child.stdin.end();
      };
      // Also bounds Pi's shutdown after the answer.
      const timer = setTimeout(() => {
        settle({ reason: `Pi 未在 ${Math.round(timeoutMs / 1000)} 秒内完成自检。`, again: true });
        child.kill('SIGKILL');
      }, timeoutMs);
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
        let end: number;
        while ((end = stdout.indexOf('\n')) !== -1) {
          const line = stdout.slice(0, end).trim();
          stdout = stdout.slice(end + 1);
          let event: Value | undefined;
          try { event = record(JSON.parse(line)); } catch { continue; }
          if (!event) continue;
          const hello = piExtensionHandshake(event);
          const extension = hello && extensions.find(candidate => candidate.id === hello.id);
          if (extension && matches(hello, extension)) seen.add(extension.id);
          if (event.type === 'response' && event.id === checkId) {
            const missing = extensions.filter(extension => !seen.has(extension.id)).map(extension => extension.id);
            settle(missing.length ? { reason: `${missing.join('、')} 未发出协议 ${protocol} 的握手，或声明的工具与主机清单不一致。` } : { launch });
          }
        }
        if (stdout.length > lineLimit) {
          settle({ reason: 'Pi 自检输出超出上限。' });
          child.kill('SIGKILL');
        }
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', () => child.kill('SIGKILL'));
      const finish = (result: Check) => {
        clearTimeout(timer);
        settle(result);
        resolve(outcome!);
      };
      child.once('error', error => finish({ reason: `无法启动 Pi：${error.message}` }));
      child.once('close', (code, signal) => finish({ reason: diagnostic(stderr, root) ?? `Pi 在自检中退出（${signal ?? code}）。` }));
      child.stdin.write(`${JSON.stringify({ id: checkId, type: 'get_state' })}\n`);
    });
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
}

/** `root` is the Bundle's pi-extensions directory, which holds `<id>/index.ts` for each extension. */
/**
 * The extensions the owner turned off, read at each native start: subagents when 设置 → Harness → 子代理 → Pi →
 * 「启用子代理」 is off (published to the data root by subagent-settings.ts). They stay in the self-check, so turning
 * one on again needs no new check; a session started while it was off has neither its `-e` nor its tool names.
 */
function ownerDisabled(): readonly string[] {
  return readSubagentSettings(polyforgeDataRoot()).enabled ? [] : ['subagents'];
}

/** `launch` without the extensions named in `ids`: their `-e` pairs and their tools. */
function without(launch: PiExtensionLaunch, ids: readonly string[], extensions: readonly PiExtension[]): PiExtensionLaunch {
  if (!ids.length) return launch;
  const args: string[] = [];
  for (let index = 0; index + 1 < launch.args.length; index += 2) {
    const entry = launch.args[index + 1];
    if (!ids.some(id => entry.endsWith(`/${id}/index.ts`))) args.push(launch.args[index], entry);
  }
  const dropped = new Set(extensions.filter(extension => ids.includes(extension.id)).flatMap(extension => extension.tools));
  return { args, tools: launch.tools.filter(tool => !dropped.has(tool)) };
}

export function createPiExtensions({ root, extensions = bundledPiExtensions, timeoutMs = 15_000, disabled = ownerDisabled }:
  { root: string; extensions?: readonly PiExtension[]; timeoutMs?: number; disabled?: () => readonly string[] }) {
  const checks = new Map<string, Promise<Check>>();
  const results = new Map<string, Check>();

  /** One Pi installation: replacing the executable, even in place, changes its inode or times. */
  function installation(binary: string): string {
    try {
      const path = realpathSync(binary);
      const info = statSync(path, { bigint: true });
      return `${path}\0${info.ino}\0${info.mtimeNs}\0${info.ctimeNs}`;
    } catch { return binary; }
  }

  /** The extension arguments for a native start with `binary`, or undefined when its sessions go without them. */
  async function launch(binary: string): Promise<PiExtensionLaunch | undefined> {
    const key = installation(binary);
    let pending = checks.get(key);
    if (!pending) {
      pending = selfCheck(binary, root, extensions, timeoutMs).then(result => {
        results.set(key, result);
        // A timeout may be load, not the extensions: the next start checks again.
        if ('again' in result) checks.delete(key);
        return result;
      });
      checks.set(key, pending);
    }
    const result = await pending;
    return 'launch' in result ? without(result.launch, disabled(), extensions) : undefined;
  }

  /** Whether a native start with the extensions died loading one of them; if so this installation goes without them. */
  function startFailed(binary: string, error: unknown): boolean {
    const key = installation(binary);
    const result = results.get(key);
    const message = error instanceof Error ? error.message : '';
    if (!result || !('launch' in result) || !message.includes('Failed to load extension')) return false;
    const entry = result.launch.args.find((arg, index) => index % 2 === 1 && message.includes(arg));
    if (!entry) return false;
    const failed = { reason: diagnostic(message.slice(message.indexOf('Failed to load extension')), dirname(dirname(entry))) ?? message };
    results.set(key, failed);
    checks.set(key, Promise.resolve(failed));
    return true;
  }

  /**
   * Whether the native sessions of `binary` load the extensions: `enabled` once its self-check passed, `degraded` with
   * why once a check or start failed, `pending` before the first native start checked it (or while that check runs).
   */
  function status(binary: string): PiExtensionStatus {
    const result = results.get(installation(binary));
    return !result ? { state: 'pending' } : 'reason' in result ? { state: 'degraded', reason: result.reason } : { state: 'enabled' };
  }

  return { launch, startFailed, status };
}

/** The extensions' state for Settings (`GET /api/harnesses` → `piExtensions`). */
export type PiExtensionStatus = { state: 'enabled' | 'pending' } | { state: 'degraded'; reason: string };

export type PiExtensions = ReturnType<typeof createPiExtensions>;
