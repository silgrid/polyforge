import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { isCandidateHarness, secretLikeName, type CandidateHarness } from '@polyforge/contract';
import { claudeManagedSettingsEnv, claudeSignInEnv, claudeStepEnv } from '@polyforge/contract/host';
import { object as record } from '@polyforge/contract';
type Data = Record<string, unknown>;
import { PfError } from '@polyforge/kernel';
import { configObject, markerKey, readNative, writePrivate } from './model-connections.ts';
import type { NativeFile } from './model-connections.ts';

// 设置 › Harness › 环境变量: the variables every process of one harness the host starts carries, for the
// whole host (every workspace shares the station's HOME).
// - Claude Code: the `env` block of its own ~/.claude/settings.json, which Claude Code applies over its process
//   environment — the sessions, the steps (claudespawn.ts reads the same file) and a `claude` run in a terminal alike.
//   A write patches the one entry it names; every other key and entry (the owner's own, the gateway's pair that
//   model-connections.ts writes) stays as it is. The gateway's pair and the sign-in variables belong to 授权状态.
// - Pi: Pi has no file-level variables (its settings.json has no env block), so they live in the host state
//   (`<state>/harness-env.json`, 0600, `{"pi": {NAME: value}}`) and the host adds them when it starts a Pi: a session
//   (adapters/pi.ts), a step or a task (the engine's piEnv). A `pi` run in a terminal does not get them.
// A read lists every name and the value of each plain one; a value whose name looks like a secret (secretLikeName)
// leaves the host only on an explicit `reveal`, and a managed one never. The route needs the host login
// cookie, which a step agent never holds, so a step agent can neither read the list nor change it; the values
// themselves reach every session and step of the harness, as the page says.

export type EnvHarness = CandidateHarness;
/**
 * `gateway`: 授权状态's gateway pair; `signin`: a Claude sign-in variable the owner wrote by hand (授权状态 leaves that
 * file to the owner too), never revealed, set or deleted here; `reserved`: a name polyforge sets, which a hand edit may
 * have put there — it may be deleted, never set. `value`: only on a row neither managed nor named like a secret.
 */
export type HarnessEnvRow = { name: string; managed?: 'gateway' | 'signin' | 'reserved'; value?: string };
export type HarnessEnvSide = { version: string; rows: HarnessEnvRow[]; error?: string };
export type HarnessEnvRead = { claude: HarnessEnvSide; pi: HarnessEnvSide };

export const maxHarnessEnvRequestBytes = 16 * 1024;
const fileName = 'harness-env.json';
const maxEntries = 64;
const maxValueBytes = 8 * 1024;
const namePattern = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const actions = new Map([['set', ['harness', 'name', 'value', 'version']], ['delete', ['harness', 'name', 'version']],
  ['reveal', ['harness', 'name']]]);
// The names the host sets for its own work on every harness process it starts.
const hostNames = new Set(['PATH', 'HOME', 'PWD', 'NODE_COMPILE_CACHE', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR']);
const hostPrefixes = ['PF_', 'POLYFORGE_'];
// Claude: the switches every Claude step carries (its settings.json env block would win over them), and the sign-in
// with the settings sources. The switch for nonessential traffic is the owner's: only steps and tasks carry it, so an
// ordinary session has it from here.
const claudeSwitches = new Set(Object.keys(claudeStepEnv()));
claudeSwitches.delete('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC');
const claudeSignIn = new Set([...claudeSignInEnv, ...claudeManagedSettingsEnv]);
const piNames = new Set(['PI_CODING_AGENT_SESSION_DIR']);

const invalid = (message: string) => new PfError('HTTP-400', message);
const changed = () => new PfError('HTTP-409', '环境变量已变更，请刷新后重试。');
const isHarness = (value: unknown): value is EnvHarness => isCandidateHarness(value);

/** Why `name` cannot be set for `harness` here; undefined when it can. */
export function refusedName(harness: EnvHarness, name: string): string | undefined {
  if (harness === 'claude' && claudeSignIn.has(name)) return `${name} 是认证变量，请在「授权状态」或直接在 ~/.claude/settings.json 里管理。`;
  if (hostNames.has(name) || hostPrefixes.some(prefix => name.startsWith(prefix)) ||
      (harness === 'claude' ? claudeSwitches.has(name) : piNames.has(name))) {
    return `${name} 由 polyforge 设置，不能在这里修改。`;
  }
  return undefined;
}

const claudePath = () => join(homedir(), '.claude', 'settings.json');
const piPath = (state: string) => join(state, fileName);

/** The string map at `key` of a file; a member that is not a string makes the whole file unsupported. */
function variables(file: NativeFile, key: string): Record<string, string> {
  const block = configObject(file.value, key);
  if (Object.values(block).some(value => typeof value !== 'string')) throw new PfError('HTTP-409', '原生配置结构不受支持。');
  return block as Record<string, string>;
}

type Side = { file: NativeFile; vars: Record<string, string>; key: string };

function load(harness: EnvHarness, state: string): Side {
  let file: NativeFile;
  let key: string;
  switch (harness) {
    case 'claude': file = readNative(claudePath()); key = 'env'; break;
    case 'pi': file = readNative(piPath(state)); key = 'pi'; break;
    case 'antigravity': throw invalid('Antigravity 暂不支持在主机环境变量中配置。');
    default: {
      const unhandled: never = harness;
      throw invalid(`不支持的 Harness：${String(unhandled)}`);
    }
  }
  return { file, key, vars: variables(file, key) };
}

function rowsOf(harness: EnvHarness, side: Side): HarnessEnvRow[] {
  const gateway = harness === 'claude' && record(side.file.value[markerKey]) !== undefined;
  return Object.keys(side.vars).map(name => {
    if (gateway && (name === 'ANTHROPIC_BASE_URL' || name === 'ANTHROPIC_AUTH_TOKEN')) return { name, managed: 'gateway' as const };
    if (harness === 'claude' && claudeSignIn.has(name)) return { name, managed: 'signin' as const };
    if (refusedName(harness, name)) return { name, managed: 'reserved' as const };
    return secretLikeName(name) ? { name } : { name, value: side.vars[name]! };
  });
}

/**
 * The Pi variables the host adds to every Pi it starts; a name refused here never goes,
 * and a missing or unreadable file gives none (the page shows why).
 */
export function piVariables(state: string): Record<string, string> {
  try {
    const { vars } = load('pi', state);
    return Object.fromEntries(Object.entries(vars).filter(([name]) => namePattern.test(name) && !refusedName('pi', name)));
  } catch { return {}; }
}

export function createHarnessEnv({ state }: { state: string }) {
  function side(harness: EnvHarness): HarnessEnvSide {
    try {
      const loaded = load(harness, state);
      return { version: loaded.file.version, rows: rowsOf(harness, loaded) };
    } catch (error) {
      if (!(error instanceof PfError)) throw error;
      return { version: '', rows: [], error: error.detail };
    }
  }

  function read(verify: () => void = () => {}): HarnessEnvRead {
    verify();
    return { claude: side('claude'), pi: side('pi') };
  }

  /** One entry set, deleted or revealed; a set or delete answers the read after it, a reveal `{value}`. */
  function write(input: Data, verify: () => void = () => {}): HarnessEnvRead | { value: string } {
    verify();
    const { action, harness, name, value, version } = input;
    const fields = typeof action === 'string' ? actions.get(action) : undefined;
    if (!fields || !isHarness(harness) || Object.keys(input).some(key => key !== 'action' && !fields.includes(key)) ||
        (action !== 'reveal' && typeof version !== 'string')) {
      throw invalid('不支持此环境变量操作。');
    }
    if (typeof name !== 'string' || !namePattern.test(name)) throw invalid('变量名只能包含字母、数字和下划线，不能以数字开头，最长 128 个字符。');
    const current = load(harness, state);
    const managed = rowsOf(harness, current).find(row => row.name === name)?.managed;
    if (action === 'reveal') {
      if (managed === 'gateway' || managed === 'signin' || (harness === 'claude' && claudeSignIn.has(name))) throw invalid('此变量由「授权状态」管理，不在这里显示。');
      if (!Object.hasOwn(current.vars, name)) throw new PfError('HTTP-404', '没有这个环境变量。');
      return { value: current.vars[name]! };
    }
    const refusal = refusedName(harness, name);
    // A reserved name a hand edit put there may still be taken out; it is never set. A sign-in stays the owner's to
    // edit in the file (the page offers no button for it).
    if (refusal && (action === 'set' || managed === 'gateway' || managed === 'signin' || claudeSignIn.has(name))) throw invalid(refusal);
    if (action === 'set' && (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > maxValueBytes)) {
      throw invalid('变量值不能包含空字符，最长 8 KiB。');
    }
    if (current.file.version !== version) throw changed();
    if (action === 'set') {
      if (!Object.hasOwn(current.vars, name) && Object.keys(current.vars).length >= maxEntries) throw invalid(`每个 Harness 最多 ${maxEntries} 个环境变量。`);
      current.vars[name] = value as string;
      current.file.value[current.key] = current.vars;
    } else {
      if (!Object.hasOwn(current.vars, name)) return read(verify);
      delete current.vars[name];
      if (Object.keys(current.vars).length) current.file.value[current.key] = current.vars;
      else delete current.file.value[current.key];
    }
    mkdirSync(dirname(current.file.target), { recursive: true, mode: 0o700 });
    writePrivate(current.file.target, current.file.value, () => {
      verify();
      const latest = readNative(current.file.path);
      if (latest.target !== current.file.target || latest.version !== current.file.version) throw changed();
    });
    return read(verify);
  }

  return { read, write };
}
