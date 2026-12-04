// selfcheck.ts — V: apps/workstation/service/pi-extensions.ts selfCheck, createPiExtensions (the reference, cut-list
// O3/M3); Go: internal/polyforge/runtime/picompat.go (the cache key's resource digest, the refusal classes, the
// shared flight), picompat_probe.go (polyforge#286 dev.29 HX2).
//
// The Pi extension self-check, one module for both extension sets: the workstation's native sessions pass the
// Bundle's extensions (bg-tasks, subagents), the station's pi steps pass the step agent's (subagent, guard). Pi exits
// when any extension fails to load, so each Pi installation is checked once against a set before the set is used:
// a Pi started with only these extensions (`-e` each, a private HOME, a clean environment, no session, offline) must
// report every handshake the set expects before it answers its first RPC command (Pi runs session_start before it
// reads stdin). An extension without a handshake is proven by Pi loading it and answering.
//
// The verdict is cached per installation (the executable's resolved path, inode and times) AND the set's tree
// digest (Go piEmbeddedResourceDigest), so replacing Pi or changing any file of the set checks again; concurrent
// callers share one check. A timeout is not cached (it may be load, not the extensions). A failed check means the
// set is not loaded: a session starts without it, a step dispatch is refused with the verdict's class.

import { spawn } from 'node:child_process';
import { access, constants, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { attachPi } from '../frame/pi.ts';
import { abortText, object } from '../frame/wait.ts';
import type { Frame } from '../parse/index.ts';
import { extensionTreeDigest } from './digest.ts';

/** The host protocol version an extension's handshake must speak (V pi-extensions.ts `protocol`). */
export const PiExtensionProtocol = 2;

/** One extension of a set. */
export interface PiExtension {
  /** Its id: the handshake's `polyforgeExtension`. */
  id: string;
  /** The tools it registers: what a launch's --tools allowlist names, and what its handshake must list exactly. */
  tools: readonly string[];
  /** Its entry file, relative to the set's root (default `<id>/index.ts`). */
  entry?: string;
  /** Whether it announces itself with the host handshake (default true). */
  handshake?: boolean;
}

/** The extensions a self-check proves together. */
export interface PiExtensionSet {
  /** The directory that holds the set; its whole file tree is the set's digest. */
  root: string;
  extensions: readonly PiExtension[];
  /** The set's name in a missing-directory reason (default: the root's base name). */
  label?: string;
}

/** What a launch with the set adds: `-e <entry>` for each extension, and the tools its --tools allowlist must name. */
export interface PiExtensionLaunch {
  args: string[];
  tools: string[];
}

/** The class of a failed check (Go PiDispatchReason values; D1c refuses a dispatch with it). */
export type PiCheckFailure = 'pi_resources' | 'pi_version' | 'pi_api' | 'pi_tool_registration' | 'pi_timeout';

/** One check's verdict: the launch, or why not (reason: V's Settings wording). */
export type PiCheckVerdict = { launch: PiExtensionLaunch } | { reason: string; kind: PiCheckFailure };

/** The set's state for an installation (V Settings → Harness → piExtensions). */
export type PiExtensionStatus = { state: 'enabled' | 'pending' } | { state: 'degraded'; reason: string };

export interface PiSelfCheckOptions {
  set: PiExtensionSet;
  /** The whole check's bound, Pi's shutdown included (default 15 s, V; Go's step gate used 10 s). */
  timeoutMs?: number;
  /** The extension ids the owner turned off, read at each launch: they stay in the check, out of the launch. */
  disabled?: () => readonly string[];
}

export interface PiSelfCheck {
  /** The verdict for bin (the caller's executable path or name — fakepi injectable), checking at most once per key. */
  check(bin: string, signal?: AbortSignal): Promise<PiCheckVerdict>;
  /** check, then the launch without the disabled extensions; undefined when the check failed. */
  launch(bin: string, signal?: AbortSignal): Promise<PiExtensionLaunch | undefined>;
  /**
   * Whether a real start with the set died loading one of its extensions (its error names the entry after
   * "Failed to load extension"); if so the installation goes without the set from now on.
   */
  startFailed(bin: string, error: unknown): Promise<boolean>;
  /** The state for bin's current installation and set: pending before a check (or while it runs); never starts one. */
  status(bin: string): Promise<PiExtensionStatus>;
}

const checkId = 'polyforge-extension-check';
const lineLimit = 1024 * 1024;

// A verdict as cached: timeouts carry `again` (V) and are dropped from the flights so the next caller checks again.
type Outcome = PiCheckVerdict & { again?: true; root?: string };

/** Whether a handshake speaks this host's protocol and registers exactly the tools the allowlist will name. */
function matches(hello: { protocol: unknown; tools: unknown }, extension: PiExtension): boolean {
  const { tools } = hello;
  return hello.protocol === PiExtensionProtocol && Array.isArray(tools) && tools.length === extension.tools.length &&
    extension.tools.every(tool => tools.includes(tool));
}

async function cleanEnv(home: string): Promise<NodeJS.ProcessEnv> {
  return {
    PATH: `${dirname(await realpath(process.execPath))}:/usr/local/bin:/usr/bin:/bin`, HOME: home, TMPDIR: home,
    LC_ALL: 'C.UTF-8', PI_OFFLINE: '1', PI_TELEMETRY: '0',
  };
}

/** Pi's own words for a failed load, with the set's root shortened to its name. */
function diagnostic(stderr: string, root: string): string | undefined {
  const lines = stderr.split('\n').map(line => line.trim()).filter(Boolean);
  const line = lines.find(text => text.includes('Failed to load extension')) ?? lines[0];
  return line?.replaceAll(`${root}/`, `${basename(root)}/`).replace(/^Error: /, '').slice(0, 300);
}

const entryOf = (extension: PiExtension) => extension.entry ?? `${extension.id}/index.ts`;

async function selfCheck(bin: string, set: PiExtensionSet, timeoutMs: number): Promise<Outcome> {
  let root: string;
  try {
    root = await realpath(set.root);
  } catch {
    return { reason: `缺少 ${set.label ?? basename(set.root)} 目录。`, kind: 'pi_resources' };
  }
  const entries: string[] = [];
  for (const extension of set.extensions) {
    const entry = join(root, entryOf(extension));
    if (!(await stat(entry).catch(() => undefined))?.isFile()) {
      return { reason: `缺少 ${basename(root)}/${entryOf(extension)}。`, kind: 'pi_resources' };
    }
    entries.push(entry);
  }
  const args = entries.flatMap(entry => ['-e', entry]);
  const launch: PiExtensionLaunch = { args, tools: set.extensions.flatMap(extension => [...extension.tools]) };
  // A private HOME: the check sees neither the operator's Pi configuration nor their extensions.
  const home = await mkdtemp(join(tmpdir(), 'pf-pi-extensions-'));
  try {
    const child = spawn(bin, ['--mode', 'rpc', '--no-session', '--offline', '--no-approve', '--no-mcp', '--no-skills',
      '--no-prompt-templates', '--no-context-files', '--no-extensions', ...args], {
      cwd: home, env: await cleanEnv(home), stdio: 'pipe', detached: true, windowsHide: true,
    });
    let outcome: Outcome | undefined;
    let startError: Error | undefined;
    let ended: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    const seen = new Set<string>();
    const kill = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    };
    child.once('error', err => { startError ??= err; });
    child.once('exit', (code, signal) => { ended = { code, signal }; });
    const pi = attachPi(child, record => {
      const hello = piExtensionHandshake(record.raw);
      const extension = hello && set.extensions.find(candidate => candidate.id === hello.id);
      if (extension && matches(hello, extension)) seen.add(extension.id);
      if (record.type === 'response' && record.raw.id === checkId) {
        const missing = set.extensions.filter(e => e.handshake !== false && !seen.has(e.id)).map(e => e.id);
        settle(missing.length
          ? { reason: `${missing.join('、')} 未发出协议 ${PiExtensionProtocol} 的握手，或声明的工具与主机清单不一致。`, kind: 'pi_tool_registration' }
          : { launch, root });
      }
    }, {
      maxLineBytes: lineLimit, stderrBytes: 8192, log: () => {},
      onOverlong: () => {
        settle({ reason: 'Pi 自检输出超出上限。', kind: 'pi_api' });
        kill();
      },
    });
    function settle(result: Outcome): void {
      if (outcome) return;
      outcome = result;
      pi.closeInput();
    }
    // Also bounds Pi's shutdown after the answer.
    const timer = setTimeout(() => {
      settle({ reason: `Pi 未在 ${Math.round(timeoutMs / 1000)} 秒内完成自检。`, kind: 'pi_timeout', again: true });
      kill();
    }, timeoutMs);
    void pi.send({ id: checkId, type: 'get_state' }).catch(() => {});
    const exit = await pi.exited;
    clearTimeout(timer);
    if (startError && child.pid === undefined) settle({ reason: `无法启动 Pi：${startError.message}`, kind: 'pi_version' });
    const status = ended ? String(ended.signal ?? ended.code) : String(exit.code);
    settle({ reason: diagnostic(exit.stderrTail, root) ?? `Pi 在自检中退出（${status}）。`, kind: 'pi_api' });
    return outcome!;
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
}

/** The handshake an extension sends from session_start: a notify whose text is `{polyforgeExtension, protocol, version, tools}`. */
export function piExtensionHandshake(event: Frame): { id: string; protocol: unknown; tools: unknown } | undefined {
  if (event.type !== 'extension_ui_request' || event.method !== 'notify' || typeof event.message !== 'string') return;
  let hello: Frame;
  try {
    hello = object(JSON.parse(event.message));
  } catch {
    return;
  }
  return typeof hello.polyforgeExtension === 'string'
    ? { id: hello.polyforgeExtension, protocol: hello.protocol, tools: hello.tools } : undefined;
}

/** bin's path: a name with a slash as it is, a bare name looked up on PATH (Go exec.LookPath); undefined when not found. */
async function lookPath(bin: string): Promise<string | undefined> {
  if (bin.includes('/')) return bin;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const path = join(dir || '.', bin);
    if (await access(path, constants.X_OK).then(() => true, () => false) && (await stat(path).catch(() => undefined))?.isFile()) return path;
  }
  return undefined;
}

/**
 * The installation identity of bin (V `installation`): its resolved path (a bare name looked up on PATH), inode and
 * modification and change times; bin itself when it cannot be resolved.
 */
export async function piInstallation(bin: string): Promise<string> {
  try {
    const found = await lookPath(bin);
    if (found === undefined) return bin;
    const path = await realpath(found);
    const info = await stat(path, { bigint: true });
    return `${path}\0${info.ino}\0${info.mtimeNs}\0${info.ctimeNs}`;
  } catch {
    return bin;
  }
}

export function createPiSelfCheck(o: PiSelfCheckOptions): PiSelfCheck {
  const { set } = o;
  const timeoutMs = o.timeoutMs ?? 15_000;
  const disabled = o.disabled ?? (() => []);
  const checks = new Map<string, Promise<Outcome>>();
  const results = new Map<string, Outcome>();

  /** The cache key: the installation and the set's tree digest ('' when the tree cannot be read). */
  async function keyOf(bin: string): Promise<string> {
    const digest = await extensionTreeDigest(set.root).catch(() => '');
    return `${await piInstallation(bin)}\0${digest}`;
  }

  const verdict = (outcome: Outcome): PiCheckVerdict =>
    'launch' in outcome ? { launch: outcome.launch } : { reason: outcome.reason, kind: outcome.kind };

  async function check(bin: string, signal?: AbortSignal): Promise<PiCheckVerdict> {
    const key = await keyOf(bin);
    let pending = checks.get(key);
    if (!pending) {
      pending = selfCheck(bin, set, timeoutMs).catch((err: unknown): Outcome => ({
        reason: `Pi 自检未能进行：${err instanceof Error ? err.message : String(err)}`, kind: 'pi_api', again: true,
      })).then(result => {
        results.set(key, result);
        // A timeout may be load, not the extensions: the next start checks again.
        if (result.again) checks.delete(key);
        return result;
      });
      checks.set(key, pending);
    }
    if (!signal) return verdict(await pending);
    if (signal.aborted) throw new Error(`pi compatibility check: ${abortText(signal)}`);
    return new Promise<PiCheckVerdict>((resolve, reject) => {
      const aborted = () => reject(new Error(`pi compatibility check: ${abortText(signal)}`));
      signal.addEventListener('abort', aborted, { once: true });
      pending.then(result => {
        signal.removeEventListener('abort', aborted);
        resolve(verdict(result));
      }, reject);
    });
  }

  async function launch(bin: string, signal?: AbortSignal): Promise<PiExtensionLaunch | undefined> {
    const result = await check(bin, signal);
    if (!('launch' in result)) return undefined;
    const off = disabled();
    if (!off.length) return result.launch;
    const kept = set.extensions.filter(extension => !off.includes(extension.id));
    const args = result.launch.args.filter((_, index) => !off.includes(set.extensions[Math.floor(index / 2)]!.id));
    return { args, tools: kept.flatMap(extension => [...extension.tools]) };
  }

  async function startFailed(bin: string, error: unknown): Promise<boolean> {
    const key = await keyOf(bin);
    const result = results.get(key);
    const message = error instanceof Error ? error.message : '';
    if (!result || !('launch' in result) || !message.includes('Failed to load extension')) return false;
    const entry = result.launch.args.find((arg, index) => index % 2 === 1 && message.includes(arg));
    if (!entry) return false;
    const failed: Outcome = {
      reason: diagnostic(message.slice(message.indexOf('Failed to load extension')), result.root ?? dirname(dirname(entry))) ?? message,
      kind: 'pi_api',
    };
    results.set(key, failed);
    checks.set(key, Promise.resolve(failed));
    return true;
  }

  async function status(bin: string): Promise<PiExtensionStatus> {
    const result = results.get(await keyOf(bin));
    return !result ? { state: 'pending' } : 'reason' in result ? { state: 'degraded', reason: result.reason } : { state: 'enabled' };
  }

  return { check, launch, startFailed, status };
}
