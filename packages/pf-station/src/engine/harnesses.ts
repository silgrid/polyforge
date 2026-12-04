// harnesses.ts — the station's view of the step harnesses, reported on GET /status?harnesses=1 (`pf doctor` runs
// CLI-side and cannot see the station's environment): whether each binary resolves, claude's version (cached per
// binary path + mtime), whether the credential variables are SET, the harness dirs' existence, and the facts of the
// operator's ~/.claude/settings.json the claude steps run on, with its warnings. Values are never reported; no login
// is attempted, no model is called. Also piModelsEnvRefs (GET /status's pi_models_env_refs).
// Go: internal/polyforge/daemon/harnesses.go (polyforge#286 dev.29 E6).

import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { ModelSourceShared } from '@polyforge/pf-core/config';
import type { cli } from '@polyforge/pf-core/contract';
import { claudeConfigDir, claudeStepEnv, readClaudeSettingsEnv } from '@polyforge/pf-engine/runtime/spawn';

/** Go minClaudeVersion: the oldest Claude Code version the adapter's argv/stream contract was verified against. */
export const minClaudeVersion = '2.1.296';

/** Go settingsEnvKeys: the env block keys the doctor reports facts about (set/unset only). */
const settingsEnvKeys = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR',
  'BASH_DEFAULT_TIMEOUT_MS', 'BASH_MAX_TIMEOUT_MS'];

/** Go settingsTokenPrefix: the OAuth setup-token prefix Claude Code mints. */
const settingsTokenPrefix = 'sk-ant-oat01-';

/** Go parseDotted. */
function parseDotted(v: string): number[] | null {
  const out: number[] = [];
  for (const p of v.split('.')) {
    if (!/^[+-]?[0-9]+$/.test(p)) return null;
    const n = Number(p);
    if (n < 0) return null;
    out.push(n);
  }
  return out;
}

/** Go claudeVersionAtLeast: the dotted numeric v is >= min (unparsable = false). */
export function claudeVersionAtLeast(v: string, min: string): boolean {
  const a = parseDotted(v);
  const b = parseDotted(min);
  if (!a || !b) return false;
  while (a.length < b.length) a.push(0);
  while (b.length < a.length) b.push(0);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return true;
}

function setOrUnset(v: string | undefined): string {
  return v ? 'set' : 'unset';
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Go exec.LookPath over the station's PATH (async; null = not found). */
export async function lookPath(name: string, pathValue: string): Promise<string | null> {
  const ok = async (p: string): Promise<boolean> => {
    try {
      if (!(await stat(p)).isFile()) return false;
      await access(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (name.includes('/')) return (await ok(name)) ? name : null;
  for (let dir of pathValue.split(delimiter)) {
    if (dir === '') dir = '.';
    const p = join(dir, name);
    if (await ok(p)) return dir === '.' ? `./${name}` : p;
  }
  return null;
}

/** Go versionCache: `claude --version` per binary path + mtime. */
export class VersionCache {
  #key = '';
  #ver = '';
  #error = '';

  /** Go claudeVersion: runs `<path> --version` (bounded, 10 s), cached per path+mtime. */
  async version(path: string): Promise<[string, string]> {
    let key: string;
    try {
      key = `${path}@${(await stat(path)).mtime.toISOString()}`;
    } catch (err) {
      return ['', err instanceof Error ? err.message : String(err)];
    }
    if (this.#key === key) return [this.#ver, this.#error];
    const [ver, verr] = await new Promise<[string, string]>((resolve) => {
      execFile(path, ['--version'], { timeout: 10_000, encoding: 'utf8' }, (err, stdout) => {
        if (err) resolve(['', `claude --version: ${err.message}`]);
        else resolve([stdout.trim().split(/\s+/)[0] ?? '', '']);
      });
    });
    this.#key = key;
    this.#ver = ver;
    this.#error = verr;
    return [ver, verr];
  }
}

/** What harnessStatuses reads off its Cell. */
export interface HarnessFacts {
  /** Go cfg.PiBin ("" = pi) */
  piBin: string;
  /** Go d.live.ClaudeBin(): the live value ("" = claude) */
  claudeBin: string;
  /** Go cfg.HarnessRoot (filled) */
  harnessRoot: string;
  /** Go cfg.OperatorAgentDir */
  operatorAgentDir: string;
  /** the Cell is the default one */
  isDefault: boolean;
  /** Go cfg.StartupFile.ModelSource */
  modelSource: string;
  /** the station's environment (credential variables: set/unset only) */
  env: Readonly<Record<string, string | undefined>>;
  versions: VersionCache;
}

/** Go modelSourceFacts: the Cell's model-credential source directory and its kind. */
function modelSourceFacts(f: HarnessFacts): [string, string] {
  const src = f.operatorAgentDir;
  if (f.isDefault) return [src, 'operator'];
  if (f.modelSource === '') return [src, 'none'];
  if (f.modelSource === ModelSourceShared) return [src, 'shared-default'];
  return [src, 'directory'];
}

/** Go claudeSettingsRules: the permission rule counts and sandbox.enabled, leniently. */
async function claudeSettingsRules(path: string): Promise<[Record<string, number> | null, boolean]> {
  let doc: unknown;
  try {
    doc = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return [null, false];
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return [null, false];
  const d = doc as Record<string, unknown>;
  const list = (v: unknown, k: string): number => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return 0;
    const l = (v as Record<string, unknown>)[k];
    return Array.isArray(l) ? l.length : 0;
  };
  const sb = d['sandbox'];
  const sandbox = typeof sb === 'object' && sb !== null && !Array.isArray(sb) && (sb as Record<string, unknown>)['enabled'] === true;
  return [{ deny: list(d['permissions'], 'deny'), ask: list(d['permissions'], 'ask') }, sandbox];
}

/** Go claudeConfigFacts: the claude entry's settings facts from ccDir/settings.json (never a value). */
async function claudeConfigFacts(f: HarnessFacts, ccDir: string, cl: cli.HarnessStatus): Promise<void> {
  const root = f.harnessRoot;
  const dirs: Record<string, string> = {
    step_agent: join(root, 'step-agent'),
    step_agent_sessions: join(root, 'step-agent-sessions'),
    claude_config: ccDir,
  };
  cl.harness_dirs = {};
  for (const [k, p] of Object.entries(dirs)) cl.harness_dirs[k] = { path: p, exists: p !== '' && (await isDir(p)) };
  let env: Record<string, string> | null;
  try {
    env = await readClaudeSettingsEnv(ccDir);
  } catch (err) {
    cl.settings_warning = `${err instanceof Error ? err.message : String(err)} — claude steps are refused until it is fixed`;
    return;
  }
  if (env === null) return;
  cl.settings_env = {};
  for (const k of settingsEnvKeys) cl.settings_env[k] = setOrUnset(env[k]);
  const warns: string[] = [];
  const token = env['ANTHROPIC_AUTH_TOKEN'] ?? '';
  if (token.startsWith(settingsTokenPrefix) && (env['ANTHROPIC_BASE_URL'] ?? '') !== '') {
    warns.push('OAuth token (sk-ant-oat01-, a `claude setup-token` mint) paired with a gateway BASE_URL — that combination is rejected by Claude Code: use either the official API with no BASE_URL, or a gateway token; this is the doctor\'s pairing clause');
  }
  const settings = join(ccDir, 'settings.json');
  if ((env['CLAUDE_CONFIG_DIR'] ?? '') !== '') {
    warns.push(`the env block of ${settings} sets CLAUDE_CONFIG_DIR: remove it — claude steps run on ${ccDir} and the daemon reads their sessions there, while the env block value would move them`);
  }
  const overrides: string[] = [];
  for (const [name, want] of Object.entries(claudeStepEnv())) {
    if (Object.hasOwn(env, name) && env[name] !== want) overrides.push(name);
  }
  if (overrides.length > 0) {
    warns.push(`the env block of ${settings} sets ${overrides.join(', ')} to another value than the claude adapter's: the env block wins over the step's environment, so claude steps lose that switch — remove the key or give it the adapter's value`);
  }
  const [rules, sandbox] = await claudeSettingsRules(settings);
  if (rules) cl.settings_permissions = rules;
  if (sandbox) {
    warns.push(`${settings} turns sandbox.enabled on: claude steps' Bash then runs in Claude Code's sandbox too, which may refuse a step's writes or network`);
  }
  if (warns.length > 0) cl.settings_warning = warns.join('; ');
}

/** Go harnessStatuses: the /status harnesses section. */
export async function harnessStatuses(f: HarnessFacts): Promise<Record<string, cli.HarnessStatus>> {
  const pathValue = f.env['PATH'] ?? '';
  const pi: cli.HarnessStatus = { bin: f.piBin || 'pi', found: false };
  const piPath = await lookPath(pi.bin, pathValue);
  if (piPath !== null) {
    pi.found = true;
    pi.path = piPath;
  }
  pi.config_root = join(f.harnessRoot, 'step-agent');
  pi.credential = (await exists(join(f.harnessRoot, 'step-agent', 'auth.json'))) ? 'set' : 'unset';
  [pi.source, pi.source_kind] = modelSourceFacts(f);
  const cl: cli.HarnessStatus = {
    bin: f.claudeBin || 'claude',
    found: false,
    auth_token_env: setOrUnset(f.env['ANTHROPIC_AUTH_TOKEN']),
    api_key_env: setOrUnset(f.env['ANTHROPIC_API_KEY']),
    base_url_env: setOrUnset(f.env['ANTHROPIC_BASE_URL']),
    background_tasks: 'disabled by the adapter (CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1, --tools allowlist)',
  };
  const ccDir = claudeConfigDir();
  await claudeConfigFacts(f, ccDir, cl);
  cl.config_root = ccDir;
  cl.credentials_file = ccDir !== '' && (await exists(join(ccDir, '.credentials.json'))) ? 'present' : 'absent';
  cl.source = ccDir;
  cl.source_kind = 'operator';
  const clPath = await lookPath(cl.bin, pathValue);
  if (clPath !== null) {
    cl.found = true;
    cl.path = clPath;
    const [ver, verr] = await f.versions.version(clPath);
    if (ver) cl.version = ver;
    if (verr) cl.version_error = verr;
    cl.min_version = minClaudeVersion;
    cl.verified = claudeVersionAtLeast(ver, minClaudeVersion);
  }
  return { pi, claude: cl };
}

/** Go modelsEnvRefRe: pi's models.json environment interpolation, `$NAME` or `${NAME}`. */
const modelsEnvRefRe = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * Go piModelsEnvRefs: the variable NAMES the step agent dir's models.json references in an apiKey or header value,
 * sorted and deduplicated; never a value. Absent or unparsable file: null.
 */
export async function piModelsEnvRefs(harnessRoot: string): Promise<string[] | null> {
  let doc: unknown;
  try {
    doc = JSON.parse(await readFile(join(harnessRoot, 'step-agent', 'models.json'), 'utf8'));
  } catch {
    return null;
  }
  const seen = new Set<string>();
  const walk = (v: unknown, key: string, inHeaders: boolean): void => {
    if (Array.isArray(v)) for (const c of v) walk(c, key, inHeaders);
    else if (typeof v === 'object' && v !== null) {
      for (const [k, c] of Object.entries(v)) walk(c, k, inHeaders || k === 'headers');
    } else if (typeof v === 'string') {
      if ((key !== 'apiKey' && !inHeaders) || v.startsWith('!')) return;
      for (const m of v.matchAll(modelsEnvRefRe)) seen.add((m[1] ?? '') + (m[2] ?? ''));
    }
  };
  walk(doc, '', false);
  return [...seen].sort();
}
