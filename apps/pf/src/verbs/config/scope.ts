// scope.ts — the file one `pf config` invocation addresses (polyforge#286
// dev.29 C4; Go: internal/polyforge/cli/verbs_config.go configScope,
// selectConfigScope, configKeyProject, checkKeyScope, keySection,
// listedInScope, configPath).

import { dirname, join } from 'node:path';
import { DefaultKey, StepTiersSection } from '@polyforge/kernel';
import { hubFileName, DefaultProfile, HostFileName, hostOnly, hostOnlyKeyNames } from '@polyforge/settings';
import { defaultConfigPath, parseConfigKey, type ConfigKey } from '../../../../../packages/settings/src/index.ts';
import { parseStepKey } from '../../../../../packages/workspace/src/index.ts';
import { diagnosticString } from '@polyforge/kernel';
import type { CliContext } from '../../kernel/context.ts';
import type { EngineTransport } from '../../kernel/op.ts';
import { parseConfigWriteArgs } from './cas.ts';

/**
 * The file one `pf config` invocation addresses: the Host scope (--host:
 * cli.toml's Host-only keys), or one Cell's file chosen by the profile
 * resolver — cli.toml for default, cli-<profile>.toml for a named Cell.
 * --config PATH addresses exactly that one file (its role comes from its
 * name) and never selects a Cell. path "" = no scope was selected (an
 * ambiguous cwd for `config validate`): the --config/default path.
 */
export interface ConfigScope {
  path: string;
  host: boolean;
  /** the Cell of a Cell scope ("" with --host or --config) */
  profile: string;
}

/** Go configPath: the scope's file, else --config, else the default cli.toml. */
export function scopePath(cli: CliContext, sc: ConfigScope): string {
  if (sc.path !== '') return sc.path;
  if (cli.configPath !== '') return cli.configPath;
  return defaultConfigPath();
}

/**
 * Go selectConfigScope: strips --host from the subcommand's argv and fixes
 * the scope. --host with an explicit --profile is a contradictory scope.
 */
export async function selectConfigScope(cli: CliContext, args: readonly string[]): Promise<{ rest: string[]; scope: ConfigScope }> {
  const rest: string[] = [];
  let host = false;
  for (const a of args) {
    if (a === '--host' || a === '-host') {
      host = true;
      continue;
    }
    rest.push(a);
  }
  return { rest, scope: await configScope(cli, { host, project: configKeyProject(rest), validate: rest[0] === 'validate' }) };
}

/**
 * The scope of one config call without argv (the station's, F1; selectConfigScope's after --host is stripped): the
 * Host scope (host), or the Cell the invocation routes to (--profile, else the resolver, `project` its hint — the
 * project a project-keyed key names). `validate` needs no cwd Cell.
 */
export async function configScope(cli: CliContext, opts: { host?: boolean; project?: string; validate?: boolean }): Promise<ConfigScope> {
  const host = opts.host === true;
  if (host && cli.flagProfile !== '') {
    throw new Error('config: --host and --profile select contradictory scopes — the Host scope is cli.toml\'s Host-only keys, a profile selects one Cell\'s file');
  }
  if (cli.configPath !== '') return { path: cli.configPath, host, profile: '' };
  if (host) return { path: defaultConfigPath(), host: true, profile: '' };
  // a project-keyed key names its Cell in a directory several Cells map
  // (polyforge#291); any other key there needs --profile or --host
  cli.bindProject(opts.project ?? '');
  let profile: string;
  try {
    profile = (await cli.resolveProfile(true)).profile;
  } catch (err) {
    // validate judges every Cell file: it needs no cwd Cell
    if (cli.ambiguity !== null && opts.validate === true) return { path: '', host: false, profile: '' };
    throw err;
  }
  return { path: join(dirname(defaultConfigPath()), hubFileName(profile)), host: false, profile };
}

/**
 * Go configKeyProject: the project a `pf config get|set|unset` key names —
 * steps.<project>.… and memory_policy.<project>.… ("" for
 * memory_policy.default.… and every other key): the resolver's hint.
 */
export function configKeyProject(args: readonly string[]): string {
  if (args.length < 2) return '';
  let key: string;
  switch (args[0]) {
    case 'get':
      key = args[1]!;
      break;
    case 'set':
    case 'unset': {
      let pos: string[];
      try {
        pos = parseConfigWriteArgs(args.slice(1)).pos;
      } catch {
        return '';
      }
      if (pos.length === 0) return '';
      key = pos[0]!;
      break;
    }
    default:
      return '';
  }
  const sk = parseStepKey(key);
  if (sk !== null) return sk.project;
  let k: ConfigKey;
  try {
    k = parseConfigKey(key);
  } catch {
    return '';
  }
  if (k.kind === 'policy' && k.name !== DefaultKey) return k.name;
  return '';
}

/** Go keySection: a parsed key onto the cellcfg partition's (section, name). */
export function keySection(k: ConfigKey): [string, string] {
  switch (k.kind) {
    case 'daemon':
      return ['daemon', k.name];
    case 'workspace':
      return ['workspace', k.name];
    case 'policy':
      return ['memory_policy', k.name];
    case 'model':
      return ['model', k.name.replace(/^model\./, '')];
    case 'step_tiers':
      return [StepTiersSection, k.name];
  }
  return ['', k.name];
}

/**
 * Go checkKeyScope: refuses a key the selected scope does not own — a Cell
 * key under --host, a Host-only key while a named Cell is selected.
 */
export function checkKeyScope(cli: CliContext, sc: ConfigScope, verb: string, k: ConfigKey): void {
  // the retired [model] source is read nowhere, so any file may delete its row
  if (k.kind === 'model') return;
  let [section, name] = keySection(k);
  // the refusal names the family key (step_tiers.<tier>), not the tier alone
  if (k.kind === 'step_tiers') name = StepTiersSection + '.' + name;
  const isHostOnly = hostOnly(section, k.name);
  if (sc.host && !isHostOnly) {
    throw new Error(`config ${verb} ${k.raw}: a Cell key, not a Host key — drop --host to write the default Cell (cli.toml) or select a Cell with --profile (the Host-only keys are ${hostOnlyKeyNames().join(', ')})`);
  }
  if (isHostOnly && sc.profile !== '' && sc.profile !== DefaultProfile) {
    throw new Error(`config ${verb} ${k.raw}: ${name} is a Host-only key and Cell ${diagnosticString(sc.profile)} is selected (file ${scopePath(cli, sc)}) — Host keys live in ${HostFileName} only: use \`pf config ${verb} ${k.raw} --host\``);
  }
}

/** Go listedInScope: whether a key belongs in the selected scope's list. */
export function listedInScope(sc: ConfigScope, section: string, name: string): boolean {
  const isHostOnly = hostOnly(section, name);
  if (sc.host) return isHostOnly;
  if (sc.profile !== '' && sc.profile !== DefaultProfile) return !isHostOnly;
  return true;
}

/** Go ctx.configDaemon: the station transport the config verbs use (the scope's Cell; none under --host). */
export function configDaemon(cli: CliContext, sc: ConfigScope): EngineTransport {
  return cli.engineFor(sc.host ? '' : sc.profile, cli.hostSocket());
}
