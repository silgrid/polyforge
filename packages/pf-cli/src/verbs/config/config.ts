// config.ts — `pf config`: the single shipped writer/validator of cli.toml
// and the Cell files (polyforge#286 dev.29 C4; Go:
// internal/polyforge/cli/verbs_config.go). Subcommands: get, set, unset,
// list, validate. The verb loads its file itself (NoConfigLoad): an
// unloadable file is the subject.
//
// Not ported: `config workspace` (TS-SPLIT §9.1 K-2: only pi-web read it —
// `pf workflows --cwd` is the read of a workspace's chains), `config reload`
// (cut-list M5) and `config migrate` (D6); --expect-state (K-3).

import { statSync } from 'node:fs';
import { cli as wire, decode, go, GoTyped } from '@polyforge/pf-core/contract';
import { WrappedError } from '@polyforge/pf-core/errors';
import {
  ConfigCLIOnly, ConfigLines, configKeyDefs, configSchema, ConfigSectionClass, classOfKey, configClassOf, configSetValue, DefaultKey,
  DefaultLanguage, DefaultProfile, editConfigFile, gotext, HostSet, isWorkspaceKey, MemoryPolicyClass, MemoryPolicyLabel, parseConfigKey,
  parseConfigText, projectTakenError, quoteList, readConfigText, StepTiersClass, StepTiersLabel, StepTiersSection, validateConfigForDaemon,
  type Config, type ConfigClass, type ConfigKey, type Plan,
} from '@polyforge/pf-core/config';
import type { Verb } from '../../kernel/command.ts';
import type { CliContext } from '../../kernel/context.ts';
import type { EngineTransport } from '../../kernel/op.ts';
import { goQuote } from '../../kernel/flag.ts';
import { callEngine, noStationAnswer } from '../../transport/index.ts';
import { checkFileExpectation, parseConfigWriteArgs, type ConfigExpectation } from './cas.ts';
import { emitJSON, orUnset, put, readAPIKey } from './common.ts';
import { checkKeyScope, configDaemon, listedInScope, scopePath, selectConfigScope, type ConfigScope } from './scope.ts';
import {
  daemonDefault, daemonListValue, daemonValue, fileFact, flatValue, hasDaemonKey, loadConfigView, memoryPolicyList, summarizeValueOf,
} from './view.ts';
import { resolveWorkspaceTarget, runWorkspaceWrite } from './yaml.ts';

/** Go cmdConfig.Usage, less the subcommands dev.29 does not carry (workspace: K-2; reload: M5; migrate: D6). */
export const configUsage =
  'pf [--profile NAME] config get <key> | set <key> <value> [--workspace <path>|--cwd <dir>] | unset <key> [--workspace <path>|--cwd <dir>] | list | validate   [--host: the Host scope, cli.toml\'s Host-only keys]';

const SUBCOMMANDS = 'get, set, unset, list, validate';

export const configVerb: Verb = {
  usage: configUsage,
  setup() {},
  async run(cli, _fs, args) {
    const { rest, scope } = await selectConfigScope(cli, args);
    if (rest.length === 0) throw new Error(`config: expected a subcommand (${SUBCOMMANDS}); see \`pf help config\``);
    switch (rest[0]) {
      case 'get':
        return runConfigGet(cli, scope, rest.slice(1));
      case 'set':
        return runConfigWrite(cli, scope, true, rest.slice(1));
      case 'unset':
        return runConfigWrite(cli, scope, false, rest.slice(1));
      case 'list':
        return runConfigList(cli, scope);
      case 'validate':
        return runConfigValidate(cli, scope);
    }
    throw new Error(`config: unknown subcommand ${goQuote(rest[0]!)} (${SUBCOMMANDS})`);
  },
};

// ---------------------------------------------------------------------------
// get / list.

/** Go displayFlat: api_key is never emitted. */
function displayFlat(key: string, value: string): string {
  if (key === 'api_key') return value === '' ? '<unset>' : '<set>';
  return value === '' ? '<unset>' : value;
}

function namedCell(sc: ConfigScope): boolean {
  return sc.profile !== '' && sc.profile !== DefaultProfile;
}

async function runConfigGet(cli: CliContext, sc: ConfigScope, args: readonly string[]): Promise<void> {
  if (args.length !== 1) throw new Error('config get: expected exactly one key');
  const k = parseConfigKey(args[0]!);
  if (k.kind === 'summarize' || k.kind === 'policy' || k.kind === 'step_tiers') {
    throw new Error(`config get ${k.raw}: read it via \`pf config list\` (the one read face of the [summarize] table, the memory_policy family and the [step_tiers] catalog)`);
  }
  checkKeyScope(cli, sc, 'get', k);
  const v = loadConfigView(cli, sc);
  const w = (line: string): void => {
    put(cli.stdout, line + '\n');
  };
  if (k.kind === 'model') {
    const src = v.file.modelSource !== '' ? 'file' : 'default';
    if (cli.json) return emitJSON(cli, { key: k.name, value: v.file.modelSource, source: src });
    return w(`${k.name} = ${orUnset(v.file.modelSource)} (source: ${src})`);
  }
  if (k.kind === 'workspace') {
    const projects = v.eff.mapping.projectsOf(k.name);
    if (projects === null) {
      if (cli.json) return emitJSON(cli, { key: k.raw, value: null, source: 'default' });
      return w(`${k.raw} = <unset> (source: default)`);
    }
    if (cli.json) return emitJSON(cli, { key: k.raw, projects, source: 'file' });
    return w(`${k.raw} projects = [${quoteList(projects)}] (source: file)`);
  }
  if (k.kind === 'daemon' && configSchema(k.name)?.kind === 'regex-list') {
    // a pattern list (polyforge#51) reads back as written: an array under --json
    const list = daemonListValue(v.eff.daemon, k.name);
    const src = hasDaemonKey(v, k.name) ? 'file' : 'default';
    if (cli.json) return emitJSON(cli, { key: k.name, value: list, source: src });
    return w(`${k.name} = [${quoteList(list ?? [])}] (source: ${src})`);
  }
  if (k.kind === 'daemon') {
    let val = daemonValue(v.eff.daemon, k.name);
    let src = 'default';
    if (hasDaemonKey(v, k.name)) src = 'file';
    else if (k.name === 'agent_language' && namedCell(sc) && v.defaultAgentLanguage !== '') {
      // a named Cell's unset agent_language is a live projection of the default Cell (polyforge#21, #47 AC4)
      val = v.defaultAgentLanguage;
      src = 'default Cell';
    }
    if (val === '') val = daemonDefault(k.name);
    if (val === '') val = '<unset>';
    if (cli.json) return emitJSON(cli, { key: k.name, value: val, source: src });
    return w(`${k.name} = ${val} (source: ${src})`);
  }
  const [val, src] = flatValue(cli, v, k.name);
  if (cli.json) {
    if (k.name === 'api_key') return emitJSON(cli, { key: k.name, source: src, value: '', set: val !== '' });
    return emitJSON(cli, { key: k.name, source: src, value: val });
  }
  w(`${k.name} = ${displayFlat(k.name, val)} (source: ${src})`);
}

/** One row of `pf config list` (Go configListItem). */
interface ListItem {
  key: string;
  /** the effective value; undefined = omitted (unset), null = a typed nil (an unset pattern list) */
  value?: unknown;
  set?: boolean;
  source: string;
  section?: boolean;
  class: ConfigClass;
  schema?: Record<string, unknown> | null;
}

const listItemType = go.struct<ListItem>('cli.configListItem', () => [
  go.field('key', go.string),
  go.field('value', go.any, 'omitempty'),
  go.field('set', go.bool, 'omitempty'),
  go.field('source', go.string),
  go.field('section', go.bool, 'omitempty'),
  go.field('class', go.string),
  go.field('schema', go.map(go.any), 'omitempty'),
]);

/** A list value Go holds as a typed nil slice in an interface: not omitted, encoded null. */
const typedNil = new GoTyped(go.slice(go.string), null);

const namesOfKind = (kind: ConfigKey['kind']) => configKeyDefs.filter((d) => d.kind === kind).map((d) => d.name);
const mustClass = (name: string): ConfigClass => configClassOf(name) ?? ('' as ConfigClass);

/** What `pf config list` reports of one scope: the file view, its key rows, its [workspace] rows and memory policy. */
function listParts(cli: CliContext, sc: ConfigScope) {
  const v = loadConfigView(cli, sc);
  const strValue = (s: string): unknown => (s === '' ? undefined : s);
  const items: ListItem[] = [];
  for (const key of namesOfKind('flat')) {
    if (!listedInScope(sc, '', key)) continue;
    const [val, src] = flatValue(cli, v, key);
    const it: ListItem = { key, source: src, class: mustClass(key), schema: configSchema(key) };
    if (key === 'api_key') it.set = val !== '';
    else it.value = strValue(val);
    items.push(it);
  }
  for (const key of namesOfKind('daemon')) {
    if (!listedInScope(sc, 'daemon', key)) continue;
    let val = daemonValue(v.eff.daemon, key);
    let src = 'default';
    if (hasDaemonKey(v, key)) src = 'file';
    else if (key === 'agent_language' && namedCell(sc)) {
      if (v.defaultAgentLanguage !== '') {
        val = v.defaultAgentLanguage;
        src = 'default Cell';
      } else {
        val = DefaultLanguage;
      }
    }
    let value: unknown = strValue(val);
    const schema = configSchema(key);
    if (schema?.kind === 'int' && /^[+-]?\d+$/.test(val) && Number.isSafeInteger(Number(val))) value = Number(val); // a JSON number
    if (schema?.kind === 'regex-list') value = daemonListValue(v.eff.daemon, key) ?? typedNil; // a JSON array (null when unset)
    items.push({ key, value, source: src, class: mustClass(key), schema });
  }
  for (const key of namesOfKind('summarize')) {
    if (!listedInScope(sc, 'summarize', key)) continue;
    const { value, source } = summarizeValueOf(v.file.summarize, key);
    items.push({ key, value: value ?? undefined, source, class: mustClass(key), schema: configSchema(key) });
  }
  // the [step_tiers] catalog: one item per tier (polyforge#143)
  for (const tier of [...(v.file.stepTiers?.keys() ?? [])].sort(gotext.compareGo)) {
    if (!listedInScope(sc, StepTiersSection, tier)) continue;
    const name = StepTiersSection + '.' + tier;
    items.push({ key: name, value: v.file.stepTiers!.get(tier), source: 'file', class: StepTiersClass, schema: configSchema(name) });
  }
  if (listedInScope(sc, 'model', 'source')) {
    const src = v.file.modelSource !== '' ? 'file' : 'default';
    items.push({ key: 'model.source', value: v.file.modelSource !== '' ? v.file.modelSource : undefined, source: src, class: mustClass('model.source'), schema: configSchema('model.source') });
  }
  const wsItems: ListItem[] = [];
  if (!sc.host) {
    for (const ws of v.eff.mapping.workspaces()) {
      wsItems.push({ key: `[workspace."${ws}"]`, value: (v.eff.mapping.projectsOf(ws) ?? []).join(','), source: 'file', section: true, class: ConfigSectionClass });
    }
  }
  return { v, items, wsItems, policy: memoryPolicyList(v.file) };
}

/** The `pf config list --json` document of one scope (go.any marshals it): what the station reads (F1). */
export function configList(cli: CliContext, sc: ConfigScope): unknown {
  return listDoc(listParts(cli, sc));
}

function listDoc({ v, items, wsItems, policy }: ReturnType<typeof listParts>): unknown {
  return { file: fileFact(v), items: [...items, ...wsItems].map((it) => new GoTyped(listItemType, it)), memory_policy: policy };
}

async function runConfigList(cli: CliContext, sc: ConfigScope): Promise<void> {
  const parts = listParts(cli, sc);
  if (cli.json) return emitJSON(cli, listDoc(parts));
  const { v, items, wsItems, policy } = parts;
  const w = (line: string): void => {
    put(cli.stdout, line + '\n');
  };
  for (const it of items) {
    let val = '<unset>';
    if (it.key === 'api_key') {
      if (it.set) val = '<set>';
    } else if (it.value === undefined) {
      // unset
    } else if (it.value === typedNil) {
      val = '[]';
    } else if (Array.isArray(it.value)) {
      val = '[' + quoteList(it.value as string[]) + ']';
    } else {
      val = String(it.value);
    }
    w(`${it.key} = ${val} (source: ${it.source}, class: ${it.class})`);
  }
  for (const it of wsItems) w(`${it.key} projects = [${it.value as string}] (source: file, class: ${it.class})`);
  for (const ws of v.eff.mapping.workspaces()) {
    const entries = policy.get(ws);
    for (const name of [DefaultKey, ...(v.eff.mapping.projectsOf(ws) ?? [])]) {
      const e = entries?.get(name);
      const src = e?.declared ? 'file' : 'default';
      w(`[memory_policy.${goQuote(ws)}.${name}] record = [${quoteList(e?.record ?? [])}] skip = [${quoteList(e?.skip ?? [])}] (source: ${src}, class: ${MemoryPolicyClass})`);
    }
  }
}

// ---------------------------------------------------------------------------
// validate.

const validateRowType = go.struct<{ profile: string; path: string; valid: boolean; reason: string }>('cli.validateRow', () => [
  go.field('profile', go.string),
  go.field('path', go.string),
  go.field('valid', go.bool),
  go.field('reason', go.string, 'omitempty'),
]);

async function runConfigValidate(cli: CliContext, sc: ConfigScope): Promise<void> {
  if (cli.configPath === '') return runConfigValidateSet(cli);
  const path = scopePath(cli, sc);
  const cur = readConfigText(path);
  if (!cur.exists) throw new Error(`config validate: ${path} does not exist`);
  const cfg = parseConfigText(path, cur.text);
  try {
    validateConfigForDaemon(cfg);
  } catch (err) {
    throw new WrappedError('config validate: ', err);
  }
  if (cli.json) return emitJSON(cli, { valid: true, path });
  put(cli.stdout, `config ok: ${path} is daemon-acceptable\n`);
}

/**
 * Go runConfigValidateSet: the whole Host set — the Host file (it must be
 * daemon-acceptable) and every named Cell file, each on its own. Exit 1
 * when any file is invalid.
 */
async function runConfigValidateSet(cli: CliContext): Promise<void> {
  let set: HostSet;
  try {
    set = HostSet.load('');
  } catch (err) {
    throw new WrappedError('config validate: ', err);
  }
  let hostReason = '';
  try {
    statSync(gotext.fsPath(set.hostPath));
    try {
      validateConfigForDaemon(set.host);
    } catch (err) {
      hostReason = (err as Error).message;
    }
  } catch {
    hostReason = set.hostPath + ' does not exist';
  }
  const rows = [{ profile: DefaultProfile, path: set.hostPath, valid: hostReason === '', reason: hostReason }];
  for (const c of set.cells) rows.push({ profile: c.profile, path: c.path, valid: c.invalid === '', reason: c.invalid });
  const bad = rows.filter((r) => !r.valid).length;
  if (cli.json) {
    emitJSON(cli, { valid: bad === 0, path: set.hostPath, cells: rows.map((r) => new GoTyped(validateRowType, r)) });
  } else {
    for (const r of rows) {
      put(cli.stdout, r.valid ? `config ok: ${r.path} (Cell ${r.profile})\n` : `config INVALID: ${r.path} (Cell ${r.profile}): ${r.reason}\n`);
    }
  }
  if (bad > 0) throw new Error(`config validate: ${bad} of ${rows.length} files invalid`);
}

// ---------------------------------------------------------------------------
// set / unset.

async function runConfigWrite(cli: CliContext, sc: ConfigScope, set: boolean, args: readonly string[]): Promise<void> {
  const { pos, exp, workspace, cwd } = parseConfigWriteArgs(args);
  if (set && pos.length < 1) throw new Error('config set: expected <key> <value>');
  if (!set && pos.length !== 1) throw new Error('config unset: expected exactly one key');
  const res = await writeConfig(cli, sc, set, pos, exp, workspace, cwd);
  if (res === null) return;
  for (const note of res.notes) put(cli.stderr, note + '\n');
  renderConfigWrite(cli, res);
}

/** One `pf config set|unset` as a library call (the station's, F1): the key, its value (set), the CAS hash, the memory_policy workspace. */
export interface ConfigWriteInput {
  set: boolean;
  key: string;
  value?: string;
  /** --workspace: the mapped workspace path a memory_policy entry belongs to */
  workspace?: string;
  /** --expect-hash: the file's sha256, or "absent" */
  expectHash?: string;
}

/**
 * `pf config set|unset` without argv: the write and the station's reload (the --json document is configWriteDoc), or
 * null for a workspace .polyforge.yaml step key, whose write prints nothing.
 */
export function configWrite(cli: CliContext, sc: ConfigScope, input: ConfigWriteInput): Promise<ConfigWriteResult | null> {
  const exp: ConfigExpectation = input.expectHash !== undefined ? { hash: input.expectHash, hashSet: true } : { hash: '', hashSet: false };
  const pos = input.set ? [input.key, ...(input.value !== undefined ? [input.value] : [])] : [input.key];
  return writeConfig(cli, sc, input.set, pos, exp, input.workspace ?? '', '');
}

async function writeConfig(cli: CliContext, sc: ConfigScope, set: boolean, pos: readonly string[], exp: ConfigExpectation, wsFlag: string,
  cwdFlag: string): Promise<ConfigWriteResult | null> {
  const verb = set ? 'set' : 'unset';
  if (isWorkspaceKey(pos[0]!)) {
    await runWorkspaceWrite(cli, sc, set, pos, exp, wsFlag, cwdFlag);
    return null;
  }
  const k = parseConfigKey(pos[0]!);
  checkKeyScope(cli, sc, verb, k);
  const ws = configWritePath(cli, sc, verb, k, wsFlag, cwdFlag);
  let apply: (text: string) => string;
  let note: string | undefined;
  if (set) {
    const values = pos.slice(1);
    // api_key never comes from argv: stdin only
    const apiKey = k.kind === 'flat' && k.name === 'api_key' && values.length === 0 ? readAPIKey(cli.stdin, cli.stderr) : undefined;
    const { value, items, note: setNote } = configSetValue(k, values, apiKey);
    note = setNote;
    apply = (text) => {
      const c = new ConfigLines(text);
      switch (k.kind) {
        case 'workspace': c.setWorkspace(k.name, items); break;
        case 'daemon': c.setDaemon(k.name, value); break;
        case 'summarize': c.setSummarize(k.name.slice('summarize.'.length), value); break;
        case 'model': c.setModel(k.name.slice('model.'.length), value); break;
        case 'step_tiers': c.setStepTiers(k.name, value); break;
        case 'policy': c.setPolicyList(ws, k.name, k.list, items); break;
        default: c.setFlat(k.name, value);
      }
      return c.toString();
    };
  } else {
    apply = (text) => {
      const c = new ConfigLines(text);
      switch (k.kind) {
        case 'workspace': c.unsetWorkspace(k.name); break;
        case 'daemon': c.unsetDaemon(k.name); break;
        case 'summarize': c.unsetSummarize(k.name.slice('summarize.'.length)); break;
        case 'model': c.unsetModel(k.name.slice('model.'.length)); break;
        case 'step_tiers': c.unsetStepTiers(k.name); break;
        case 'policy': c.unsetPolicyList(ws, k.name, k.list); break;
        default: c.unsetFlat(k.name);
      }
      return c.toString();
    };
  }
  const res = await applyConfigEdit(cli, sc, k, apply, exp);
  return note === undefined ? res : { ...res, notes: [...res.notes, note] };
}

/**
 * Go configWritePath: a memory_policy key needs --workspace <mapped path>
 * or --cwd <dir> (the one path whose entry it writes); every other
 * cli.toml key refuses either flag.
 */
function configWritePath(cli: CliContext, sc: ConfigScope, verb: string, k: ConfigKey, wsFlag: string, cwdFlag: string): string {
  if (k.kind === 'policy') {
    if (wsFlag === '' && cwdFlag === '') {
      throw new Error(`config ${verb} ${k.raw}: --workspace <path> or --cwd <dir> is required (a memory_policy entry belongs to one mapped workspace path)`);
    }
    return resolveWorkspaceTarget(cli, sc, k.raw, wsFlag, cwdFlag);
  }
  if (wsFlag !== '' || cwdFlag !== '') {
    throw new Error(`config ${verb} ${k.raw}: --workspace/--cwd apply only to memory_policy.<entry>.record|skip and the workspace .polyforge.yaml keys (steps.<project>.<step-id>.models|skip|by, or steps.<project>.<step-id>.params.<name>); ${k.raw} is one machine-level cli.toml key`);
  }
  return '';
}

/** One cli.toml write's result, before its rendering. */
export interface ConfigWriteResult {
  /** the lines the write says on stderr (the unbound-Cell note) */
  notes: string[];
  /** the key's outcome label ([workspace], [memory_policy], [step_tiers] or the key) */
  label: string;
  cls: ConfigClass;
  /** a whole [workspace] section or a memory_policy key (a missing outcome reads next-claim) */
  nextClaim: boolean;
  /** the station's reload answer; null = no station answered (the write applies at its next start) */
  reload: wire.ConfigReloadResponse | null;
}

/** Go configKeyLabel. */
function configKeyLabel(k: ConfigKey): string {
  if (k.kind === 'workspace') return '[workspace]';
  if (k.kind === 'policy') return MemoryPolicyLabel;
  if (k.kind === 'step_tiers') return StepTiersLabel;
  return k.name;
}

/**
 * Go applyConfigEdit: preflight the proposed text (parse, the shared
 * validator, the mapping-removal check with the station), then in the
 * writer section (F16) re-run the edit against the current file — the
 * --expect-hash check first — and land it atomically. A refusal writes
 * nothing. The station is asked to reload after the writer section is left.
 */
export async function applyConfigEdit(cli: CliContext, sc: ConfigScope, k: ConfigKey, apply: (text: string) => string, exp: ConfigExpectation): Promise<ConfigWriteResult> {
  const path = scopePath(cli, sc);
  const wsKey = k.kind === 'workspace' ? k.name : null;
  const old = readConfigText(path);
  const proposed = apply(old.text);
  let proposedCfg: Config;
  try {
    proposedCfg = parseConfigText(path, proposed);
  } catch (err) {
    throw projectTakenError(path, wsKey, err);
  }
  validateConfigForDaemon(proposedCfg);
  if (old.exists) await preflightMapping(cli, sc, path, old.text, proposedCfg);
  let finalCfg: Config;
  try {
    finalCfg = await editConfigFile(path, apply, {
      touchesMapping: wsKey !== null,
      workspaceKey: wsKey ?? undefined,
      check: (cur, exists) => checkFileExpectation(exp, cur, exists),
    });
  } catch (err) {
    throw projectTakenError(path, wsKey, err);
  }
  const notes: string[] = [];
  if (finalCfg.mapping.isEmpty()) {
    notes.push(`note: no [workspace] mapping is configured in ${path}: this Cell is unbound — its reads are served, it executes no work item — bind one with \`pf config set '[workspace."<path>"]' projects=...\``);
  }
  const reload = await configReload(configDaemon(cli, sc));
  return { notes, label: configKeyLabel(k), cls: classOfKey(k), nextClaim: k.kind === 'workspace' || k.kind === 'policy', reload };
}

/** Go DaemonClient.ConfigReload: POST /config/reload; null when no station answers (noStationAnswer; a typed refusal throws). */
export async function configReload(d: EngineTransport): Promise<wire.ConfigReloadResponse | null> {
  try {
    const raw = await callEngine(d, 'POST', '/config/reload', { body: {} });
    try {
      return decode(wire.ConfigReloadResponse, raw.toString('utf8'));
    } catch {
      return null; // Go: an undecodable answer is no typed refusal — the write stands, "not running"
    }
  } catch (err) {
    if (!noStationAnswer(err)) throw err;
    return null;
  }
}

const mappingEntryType = go.struct<{ workspace: string; projects: string[] }>('cli.ConfigMappingEntry', () => [
  go.field('workspace', go.string),
  go.field('projects', go.slice(go.string)),
]);

/**
 * Go preflightMapping: refuses a mapping removal/re-route that would strand
 * a held job (POST /config/check), before the writer section and any write;
 * no station answering is nothing to strand.
 */
async function preflightMapping(cli: CliContext, sc: ConfigScope, path: string, oldText: string, proposed: Config): Promise<void> {
  let oldCfg: Config;
  try {
    oldCfg = parseConfigText(path, oldText);
  } catch {
    return; // a broken baseline has no mapping to compare against
  }
  if (oldCfg.mapping.equal(proposed.mapping)) return;
  try {
    await callEngine(configDaemon(cli, sc), 'POST', '/config/check', { body: { mapping: mappingEntries(proposed.mapping) } });
  } catch (err) {
    if (!noStationAnswer(err)) throw err;
  }
}

function mappingEntries(p: Plan): GoTyped[] {
  return p.workspaces().map((ws) => new GoTyped(mappingEntryType, { workspace: ws, projects: p.projectsOf(ws) ?? [] }));
}

const reloadType = wire.ConfigReloadResponse;

/** A write's --json document: the station's reload answer, or the one not-running outcome when none answered. */
export function configWriteDoc(r: ConfigWriteResult): GoTyped {
  return new GoTyped(reloadType, r.reload ?? { outcomes: [{ key: r.label, class: r.cls, status: 'not-running', detail: 'no daemon is running; the change takes effect at the next daemon start' }] });
}

/** Go notifyConfigWrite's rendering: the station's outcomes, or "saved" when none answered. */
export function renderConfigWrite(cli: CliContext, r: ConfigWriteResult): void {
  if (cli.json) return emitJSON(cli, configWriteDoc(r));
  if (r.reload === null) {
    if (r.cls === ConfigCLIOnly) put(cli.stdout, `${r.label}: saved (cli-only); applies to the next pf invocation\n`);
    else put(cli.stdout, `${r.label}: saved; takes effect at the next daemon start\n`);
    return;
  }
  let found = (r.reload.outcomes ?? []).find((o) => o.key === r.label);
  if (found === undefined) found = { key: r.label, class: r.cls, status: r.nextClaim ? 'next-claim' : 'saved' };
  put(cli.stdout, renderConfigOutcome(found) + '\n');
}

/** Go renderConfigOutcome. */
export function renderConfigOutcome(o: wire.ConfigKeyOutcome): string {
  const detail = o.detail ?? '';
  switch (o.status) {
    case 'applied':
      return o.key + ': applied' + ((o.class ?? '') !== '' ? ` (${o.class})` : '');
    case 'next-claim':
      return o.key + ': next-claim (applies to the next claim; no restart needed)' + (detail !== '' ? ' — ' + detail : '');
    case 'pending-restart':
      return o.key + ': pending restart (the running daemon keeps its current value)';
    case 'overridden':
      return o.key + ': overridden by flag (' + detail + ')';
    case 'not-running':
      return o.key + ': saves; takes effect at the next daemon start';
    case 'cli-only':
      return o.key + ': saved (cli-only)';
  }
  if (detail !== '') return o.key + ': ' + o.status + ' (' + detail + ')';
  return o.key + ': ' + o.status;
}

