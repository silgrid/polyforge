import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, open, realpath, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultBarLoadThreshold, defaultMaxConcurrentBars, defaultMaxConcurrentJobs, hostResources } from '@polyforge/pf-core/config';
import { releaseVersion, nameProviders, piEfforts } from '@polyforge/shared';
import type { Catalog } from '@polyforge/shared';
import { piCatalog } from './adapters/pi-options.ts';
import { versionJSON } from '@polyforge/pf-cli/kernel';
import { cellAdd, cellRemove, cellRotateKey, cellSetServer } from '@polyforge/pf-cli/verbs/config';
import { workflowsList, WorkflowsDocT } from '@polyforge/pf-cli/verbs/workflows';
import { cellRows, count, fileHash, readCellConfig, readHostConfig, readRegistry, registryTimeoutMs, serverUrl, writeConfig } from './cells.ts';
import { profileName as profilePattern } from './data-scope.ts';
import { engineTextPrefix } from './engine-state.ts';
import { defaultCellFacts, defaultCellIdentity, readBuiltinRecord } from './host-aihub.ts';
import { HttpError, record } from './http.ts';
import type { Data } from './http.ts';
import { failureReport, jsonOf, pfEnv, PfRefusal, pfStatus, readFailure, settled, wire } from './station-pf.ts';
import type { Pf } from './station-pf.ts';
import { updateChannels } from './host-info.ts';
import { bundleBootstrap } from './supervisor.ts';

const maxBytes = 4 * 1024 * 1024;
const tierPattern = /^step_tiers\.([a-z][a-z0-9-]{0,39})$/;
const lanePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const cellLimitKey = 'cell_max_concurrent_jobs';
/** The Host's capacity keys 设置 › 此主机 › 运行容量 edits (docs/reference/config.md). */
const capacityKeys = ['max_concurrent_jobs', 'max_concurrent_bars', 'bar_load_threshold'] as const;
type CapacityKey = typeof capacityKeys[number];
/** A read's time limit; a write's is editTimeoutMs. */
const readTimeoutMs = 5000;
/** A config write waits for the running daemon's reload (pf's own client gives that 120 s), so allow more. */
const editTimeoutMs = 150_000;
// Cell-scoped [daemon] durations (docs/reference/config.md): step_timeout > 0; stall_window non-zero, negative disables.
const cellTimeoutKeys = { step_timeout: 'stepTimeout', stall_window: 'stallWindow' } as const;
type CellTimeoutKey = keyof typeof cellTimeoutKeys;
const durationPattern = /^-?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:ns|us|µs|ms|s|m|h))+$/;
const durationUnits: Record<string, number> = { ns: 1, us: 1e3, 'µs': 1e3, ms: 1e6, s: 1e9, m: 6e10, h: 3.6e12 };
// `<harness>:<model>[:<effort>]`: the model ID may hold colons, pf reads an effort only from an effort word (ParseCandidate).
const candidatePattern = /^(pi|claude|codex):\S+$/;
const registryUnavailable = '无法连接 Polyforge 服务，AIHub 列表不可用。';
const cellConfigUnavailable = 'Polyforge 服务与主机须共享可写的 AIHub 配置目录。';
const bundleIDPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function text(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value);
}

function strings(value: unknown, max = 256): string[] | undefined {
  if (value === null) return []; // Go nil slices are serialized as null.
  if (Array.isArray(value) && value.every(item => text(item, max))) return value;
}

function valueOrUndefined(value: unknown, max?: number): string | undefined {
  return text(value, max) ? value : undefined;
}

function publicAddress(value: unknown): string | undefined {
  if (!text(value, 4096)) return;
  try {
    const url = new URL(serverUrl(value));
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch { /* Invalid address. */ }
}

function hubOrigin(value: unknown): string | undefined {
  if (!text(value, 512) || /\s/.test(value)) return;
  const match = /^https?:\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([1-9]\d{0,4}))?\/?$/i.exec(value);
  if (!match || (match[2] && Number(match[2]) > 65535)) return;
  const host = match[1].toLowerCase();
  if (host.startsWith('[')) {
    if (isIP(host.slice(1, -1)) !== 6) return;
  } else if (host.length > 253 || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return;
  }
  try {
    const url = new URL(value);
    // Reject alternative IPv4 spellings that Go and WHATWG may resolve differently.
    if (host.startsWith('[') || url.hostname === host) return url.origin;
  } catch { /* Invalid origin. */ }
}

async function fileAt(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return undefined;
  }
}

function parseJson(bytes: Buffer) {
  try {
    return record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } catch { return undefined; }
}

/** Go time.ParseDuration's grammar, in nanoseconds. */
export function durationNs(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length > 64 || !durationPattern.test(value)) return;
  let total = 0;
  for (const [, amount, unit] of value.matchAll(/(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|ms|s|m|h)/g)) total += Number(amount) * durationUnits[unit];
  return value.startsWith('-') ? -total : total;
}

function validTimeout(key: CellTimeoutKey, value: unknown): value is string {
  const ns = durationNs(value);
  return ns !== undefined && ns !== 0 && (key === 'stall_window' || ns > 0);
}

/** A Cell file's timeout: the Go duration it sets, null when it inherits the default, undefined when unreadable. */
function cellTimeout(doc: ReturnType<typeof record>, key: CellTimeoutKey): string | null | undefined {
  const row = Array.isArray(doc?.items) ? doc.items.map(record).find(item => item?.key === key) : undefined;
  if (!row || (row.source !== 'file' && row.source !== 'default')) return;
  if (row.source === 'default') return null;
  return validTimeout(key, row.value) ? row.value : undefined;
}

function sameDuration(a: string | null, b: string | null) {
  return a === null || b === null ? a === b : durationNs(a) === durationNs(b);
}

/**
 * Why pf keeps a Cell's execution plane closed, by how its reason begins: a fixed code the page words and pairs with the fix. pf's text never reaches the page; a reason
 * this station does not know has no code (the page shows 已禁用 alone).
 */
function executionDisabledReason(value: unknown) {
  if (typeof value !== 'string') return;
  // The station's own registry while its engine does not run (engine-state.ts localRegistry).
  if (value.startsWith(engineTextPrefix)) return 'engine-down' as const;
  if (value.startsWith('no workspace configured')) return 'no-workspace' as const;
}

/** Every Cell the registry lists; undefined when one of them is not readable. */
function cellsFrom(doc: ReturnType<typeof record>) {
  const rows = cellRows(doc);
  if (!rows || rows.length !== (doc!.profiles as unknown[]).length) return;
  const cells = [];
  for (const { profile: id, state, row } of rows) {
    const workspaces = strings(row.workspaces, 4096);
    if (!workspaces) return;
    cells.push({ id, name: id, state, server: publicAddress(row.server), configPath: valueOrUndefined(row.file, 4096),
      workspaces, machineId: valueOrUndefined(row.machine_id), running: count(row.running), pending: count(row.pending),
      limit: count(row.cell_max_concurrent_jobs) ?? 0, effectiveLimit: count(row.max_concurrent) ?? 0,
      draining: row.draining === true, executionDisabled: Boolean(row.execution_disabled),
      executionDisabledReason: executionDisabledReason(row.execution_disabled),
      heartbeat: row.heartbeat === 'ok' ? 'ok' : text(row.heartbeat) ? 'error' : undefined });
  }
  return cells;
}

function tiersFrom(doc: ReturnType<typeof record>) {
  if (!Array.isArray(doc?.items)) return;
  const tiers = [];
  const seen = new Set<string>();
  for (const entry of doc.items) {
    const row = record(entry);
    const id = text(row?.key) ? tierPattern.exec(row.key)?.[1] : undefined;
    if (!id || !row) continue;
    const candidates = strings(row.value);
    if (!candidates || seen.has(id) || row.source !== 'file') return;
    seen.add(id);
    tiers.push({ id, name: id, candidates });
  }
  return tiers;
}

/**
 * The host default chain as the page lists it (polyforge#316: the capability tier is gone and pf reads only the
 * `[step_tiers]` `default` row): that row, or an empty placeholder (未配置) that is never written — pf stores no empty
 * row. An older release's other rows are not listed (doctor names them).
 */
function tierRows(stored: NonNullable<ReturnType<typeof tiersFrom>>) {
  return [{ ...(stored.find(tier => tier.id === 'default') ?? { id: 'default', name: 'default', candidates: [] }), builtin: true }];
}

function candidateList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 40 || !value.every(item => text(item) && candidatePattern.test(item))) return;
  if (new Set(value).size === value.length) return value;
}

function sameList(actual: readonly string[] | null, expected: readonly string[] | null) {
  return actual === null || expected === null ? actual === expected :
    actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

/** A capacity value pf accepts: an integer >= 1, the load gate any number > 0 (bounded so a typo is not stored). */
function validCapacity(key: CapacityKey, value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 100_000 &&
    (key === 'bar_load_threshold' || Number.isSafeInteger(value));
}

/** A capacity key's value in the Host file, from pf's Host config list: null when unset, undefined when unreadable. */
function capacityValue(doc: ReturnType<typeof record>, key: CapacityKey): number | null | undefined {
  const row = Array.isArray(doc?.items) ? doc.items.map(record).find(item => item?.key === key) : undefined;
  if (!row || (row.source !== 'file' && row.source !== 'default')) return;
  if (row.source === 'default') return null;
  // pf lists an int key as a JSON number and the load gate as its text.
  const value = typeof row.value === 'string' && row.value.trim() ? Number(row.value) : row.value;
  return validCapacity(key, value) ? value : undefined;
}

/**
 * The Host's capacity: each key's file value and the default an unset one takes. The defaults are computed here from
 * this process's CPUs and memory, which are the station's: both run in the same host container.
 */
function capacityFrom(doc: ReturnType<typeof record>) {
  const resources = hostResources();
  const defaults: Record<CapacityKey, number> = {
    max_concurrent_jobs: defaultMaxConcurrentJobs(resources),
    max_concurrent_bars: defaultMaxConcurrentBars(resources),
    bar_load_threshold: defaultBarLoadThreshold(resources),
  };
  const rows = capacityKeys.map(key => ({ key, value: capacityValue(doc, key), default: defaults[key] }));
  if (rows.some(row => row.value === undefined)) return;
  return { cpus: resources.cpus, memoryMiB: resources.memoryMiB, rows: rows as { key: CapacityKey; value: number | null; default: number }[] };
}

function keyOutcome(doc: ReturnType<typeof record>, key: string) {
  const outcome = Array.isArray(doc?.outcomes) && doc.outcomes.map(record).find(item => item?.key === key);
  return outcome && outcome.status === 'applied';
}

function tierOutcome(doc: ReturnType<typeof record>) {
  const outcome = Array.isArray(doc?.outcomes) && doc.outcomes.map(record).find(item => item?.key === '[step_tiers]');
  return outcome && outcome.status === 'applied';
}

/**
 * Each lane's steps as the model references read them (`pf workflows --cwd`): a step's own candidates and every
 * project's effective chain, except a chain that is the host default chain itself (`from: step_tiers.default`): that
 * one is referenced once, as 主机默认回退链, not once per step that falls back to it (polyforge#316). Undefined when pf
 * did not report the lanes. (The lanes themselves are the 工作流 page's, workflows.ts.)
 */
function workflowsFrom(doc: ReturnType<typeof record>) {
  if (doc?.daemon_reachable !== true || !Array.isArray(doc.bundles)) return;
  const workflows = [];
  for (const entry of doc.bundles) {
    const row = record(entry);
    if (!row || !text(row.name) || !lanePattern.test(row.name) || !Array.isArray(row.steps) || (row.source !== 'installed' && row.source !== 'workspace')) return;
    const steps = [];
    for (const entry of row.steps) {
      const step = record(entry);
      if (!step || !text(step.id)) return;
      const effective = [];
      for (const raw of Object.values(record(step.effective) ?? {})) {
        if (record(raw)?.from === 'step_tiers.default') continue;
        const models = strings(record(raw)?.models);
        if (models) effective.push(models);
      }
      steps.push({ id: step.id, candidates: strings(step.model_candidates), effective });
    }
    workflows.push({ id: row.name, steps });
  }
  return workflows;
}

/** The harness and model of one `<harness>:<model>[:<effort>]` candidate, split as pf's harness.ParseCandidate does. */
function candidateModel(candidate: string) {
  const [harness, ...parts] = candidate.split(':');
  if (parts.length > 1 && piEfforts.includes(parts.at(-1)!.trim())) parts.pop();
  return { harness: harness.trim(), model: parts.join(':').trim() };
}

/**
 * Where the host default chain and the workspace's lane steps (their own candidates and every project's
 * effective chain) name each of one provider's Pi models, as `pi:<provider>/<id>` or the bare `pi:<id>`, by model ID.
 * Undefined when either is unreadable.
 */
function modelReferencesFrom(tierDoc: ReturnType<typeof record>, workflowDoc: ReturnType<typeof record>, provider: string,
  ids: readonly string[]) {
  const tiers = tiersFrom(tierDoc);
  const workflows = workflowsFrom(workflowDoc);
  if (!tiers || !workflows) return;
  return new Map(ids.map(id => {
    const names = (list: readonly string[] | undefined) => list?.some(candidate => {
      const { harness, model } = candidateModel(candidate);
      return harness === 'pi' && (model === `${provider}/${id}` || model === id);
    });
    const references = new Set<string>();
    if (names(tiers.find(tier => tier.id === 'default')?.candidates)) references.add('主机默认回退链');
    for (const workflow of workflows) {
      for (const step of workflow.steps) {
        if (names(step.candidates) || step.effective.some(models => names(models))) references.add(`Workflow ${workflow.id} · 步骤 ${step.id}`);
      }
    }
    return [id, [...references]] as const;
  }));
}

// Queries only the native Pi catalog and startup state. This probe does not
// load project extensions, create a session, send a prompt or test providers.
export function readPi(cwd: string, piBin: string | undefined) {
  if (!piBin) return Promise.resolve(undefined);
  return new Promise<{ models: unknown; state: unknown } | undefined>(resolveResult => {
    const env = { ...process.env };
    delete env.PF_STATION_PASSWORD;
    delete env.PI_WEB_PASSWORD;
    const child = spawn(piBin, ['--mode', 'rpc', '--no-session', '--offline', '--no-extensions',
      '--no-approve', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-tools'], { cwd, env, windowsHide: true });
    let remaining = maxBytes;
    let pending = '';
    const data = new Map<string, unknown>();
    let done = false;
    const finish = (result?: { models: unknown; state: unknown }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolveResult(result);
    };
    const timer = setTimeout(finish, 5000);
    child.on('error', () => finish());
    child.on('close', () => finish());
    child.stdin.on('error', () => finish());
    child.stdout.on('error', () => finish());
    child.stderr.on('error', () => finish());
    child.stderr.resume();
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (done) return;
      remaining -= Buffer.byteLength(chunk);
      if (remaining < 0) return finish();
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let row: ReturnType<typeof record>;
        try { row = record(JSON.parse(line)); } catch { return finish(); }
        const command = row?.command;
        if (!row || row.type !== 'response' || (command !== 'get_state' && command !== 'get_available_models')) continue;
        if (row.id !== command || row.success !== true || data.has(command)) return finish();
        data.set(command, row.data);
      }
      if (data.size === 2) finish({ models: record(data.get('get_available_models'))?.models, state: data.get('get_state') });
    });
    for (const command of ['get_state', 'get_available_models']) child.stdin.write(`${JSON.stringify({ type: command, id: command })}\n`);
  });
}

function piSettings(catalog: ReturnType<typeof piCatalog>, state: unknown) {
  if (!catalog) return;
  type Model = Omit<(typeof catalog.models)[number], 'provider' | 'providerName'>;
  // A managed connection's provider key reads as the connection's name (providerName).
  const groups = new Map<string, { name: string; models: Model[] }>();
  for (const { provider, providerName, ...row } of catalog.models) {
    const group = groups.get(provider) ?? { name: providerName ?? provider, models: [] };
    if (!groups.has(provider)) groups.set(provider, group);
    group.models.push(row);
  }
  const native = catalog.defaultModel;
  const model = native?.provider ? `${native.provider} / ${native.id}` : undefined;
  const modelOptions = [...groups].flatMap(([provider, { name, models }]) => models.map(row => ({ value: `${provider} / ${row.id}`,
    label: `${row.name} · ${name}` })));
  const effort = valueOrUndefined(record(state)?.thinkingLevel);
  return {
    harnessDefaults: [{ harness: 'pi' as const, model, modelOptions, effort,
      effortDescription: '可用档位由模型决定。' }],
  };
}

type PiAuthorization = { provider: string; method: 'api-key' | 'oauth' | 'unknown' };

function publicClaudeModels(catalog: Catalog | null) {
  return catalog?.models.map(({ id, name, provider, efforts }) => ({ id, name,
    ...(provider === undefined ? {} : { provider }), ...(efforts === undefined ? {} : { efforts }) }));
}

/** Pi's configuration is its default directory, ~/.pi/agent (HOME is on the state volume in the image). */
async function readPiAuthorizations(): Promise<PiAuthorization[] | undefined> {
  try {
    const target = await realpath(join(homedir(), '.pi', 'agent', 'auth.json'));
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.size > BigInt(maxBytes)) return;
      const bytes = Buffer.alloc(Number(before.size));
      for (let offset = 0; offset < bytes.length;) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return;
        offset += bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs || after.size !== before.size) return;
      const data = parseJson(bytes);
      if (!data) return;
      return Object.entries(data).flatMap(([provider, value]): PiAuthorization[] => {
        const entry = record(value);
        if (!entry || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(provider)) return [];
        const method = entry.type === 'api_key' ? 'api-key' : entry.type === 'oauth' ? 'oauth' : 'unknown';
        return [{ provider, method }];
      });
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
  }
}

function bundleVersion(value: unknown): value is string {
  return text(value, 80) && releaseVersion.test(value);
}

async function installedBundle(state: string | undefined, bin: string) {
  if (!state) return;
  const root = join(state, 'components');
  try {
    const file = await open(join(root, 'selection.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 8192) return;
      const selection = parseJson(await file.readFile());
      const current = record(selection?.current);
      if (!bundleVersion(current?.version) || typeof current.id !== 'string' || !bundleIDPattern.test(current.id) ||
          bin !== join(root, 'releases', current.id, 'bin/pf')) return;
      const previous = record(selection?.previous)?.version;
      return { current: current.version, previous: selection?.previous === null ? null : bundleVersion(previous) ? previous : undefined };
    } finally { await file.close(); }
  } catch { return; }
}

/** Only the authenticated workstation operator can read these management projections. */
export function createSettingsService({ pf: pfCalls, bin, cwd, selectPi, catalogClaude, piConnectionNames, state, skillIssue,
  stationIssue, engineIssue, onCellsChanged, bootstrap = bundleBootstrap }: {
  /**
   * `pf`: the station's pf; `bin`: the Bundle's pf path, which tells the installed Bundle (installedBundle); `selectPi`:
   * the Pi to probe (harnesses.ts), undefined when there is none.
   */
  pf: Pf; bin: string; cwd: string; selectPi: () => string | undefined;
  catalogClaude?: (cwd: string) => Promise<Catalog | null> | undefined; state?: string;
  /** Each managed Pi connection's name by its provider key (polyforge-<uuid>), so the Pi catalog names it. */
  piConnectionNames?: () => ReadonlyMap<string, string>;
  /** Why the Bundle's polyforge skill is not linked for the harness sessions (session-skills.ts), if it is not. */
  skillIssue?: () => Promise<string | undefined>;
  /** The station's failed start precondition (an outdated Mac app or workstation image), shown as issues.station. */
  stationIssue?: string;
  /** While the engine does not run, why (engine-state.ts), shown as issues.engine. */
  engineIssue?: () => string | undefined;
  /** Called after pf added a Cell, replaced its token or removed it, so the workspace index reads pf's Cells again. */
  onCellsChanged?: () => void;
  /** The Bundle bootstrap whose `check` the update check runs; tests point it at a fake. */
  bootstrap?: string;
}) {
  const configured = isAbsolute(cwd) && !cwd.includes('\0');
  const env = pfEnv();

  const configBase = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME :
    env.HOME && isAbsolute(env.HOME) ? join(env.HOME, '.config') : undefined;
  const cliConfigDir = configBase && join(configBase, 'polyforge');

  /**
   * pf's answer to one of the page's reads (refused without a usable workspace): the registry and the Host's and each
   * Cell's configuration shared (cells.ts), the lane listing and pf's version.
   */
  const ready = <R>(read: () => Promise<R>): Promise<R> => configured ? read()
    : Promise.reject(new PfRefusal('settings', { detail: 'pf 的工作目录无效。', declined: false }));
  const registry = (fresh = false) => ready(() => readRegistry(pfCalls, cwd, fresh));
  const hostConfig = (fresh = false) => ready(() => readHostConfig(pfCalls, cwd, fresh));
  const cellConfig = (id: string, fresh = false) => ready(() => readCellConfig(pfCalls, cwd, id, fresh));
  const lanes = () => ready(() => pfCalls.local('workflows', { cwd }, async cli => record(wire(WorkflowsDocT, await workflowsList(cli, cwd))) ?? {},
    { timeoutMs: readTimeoutMs }));
  const pfVersion = () => ready(() => pfCalls.local('version', { cwd }, async () => record(JSON.parse(versionJSON())) ?? {}, { timeoutMs: readTimeoutMs }));
  /** A read's document, or undefined on any failure: pf's diagnostics stay private. */
  const orNone = (read: Promise<Data>) => read.catch(() => undefined);
  const docOf = (read: Data | PfRefusal) => read instanceof PfRefusal ? undefined : read;
  /**
   * A configuration write: its --json document, or undefined on any refusal. `signal`: the request's end (requestAborted),
   * which takes the write out of pf's queue before it starts (nothing written) and ends the request's work.
   */
  const configWrite = (at: Parameters<typeof writeConfig>[1], input: Parameters<typeof writeConfig>[2], signal?: AbortSignal) =>
    ready(() => writeConfig(pfCalls, at, input, { timeoutMs: editTimeoutMs, signal })).catch(error => {
      if (signal?.aborted && error === signal.reason) throw error;
      return undefined;
    });

  const listCells = () => orNone(registry(true));
  const writableCell = (cell: { state: string }) => cell.state === 'serving' || cell.state === 'degraded';
  const timeoutsOf = (config: ReturnType<typeof record>) => Object.fromEntries(Object.entries(cellTimeoutKeys).flatMap(([key, field]) => {
    const value = config ? cellTimeout(config, key as CellTimeoutKey) : undefined;
    return value === undefined ? [] : [[field, value]];
  })) as { stepTimeout?: string | null; stallWindow?: string | null };

  async function cellAddCapability(registry: ReturnType<typeof record>, cells: ReturnType<typeof cellsFrom>) {
    if (!cells) return { issue: registryUnavailable };
    const dir = registry?.dir;
    if (cliConfigDir && text(dir, 4096) && isAbsolute(dir)) {
      try {
        const localDir = await realpath(cliConfigDir);
        if (localDir === await realpath(dir) && (await stat(localDir)).isDirectory()) {
          await access(localDir, constants.W_OK | constants.X_OK);
          return { dir, localDir };
        }
      } catch { /* Missing or inaccessible config directory. */ }
    }
    return { issue: cellConfigUnavailable };
  }

  async function read() {
    const [cellRead, tierRead, workflowRead, versionRead, piResult, claudeResult, piAuthorizations, bundle, skill] = await Promise.all([
      settled(registry()), settled(hostConfig()), settled(lanes()), settled(pfVersion()), readPi(cwd, selectPi()),
      Promise.resolve().then(() => catalogClaude?.(cwd) ?? null).catch(() => null),
      readPiAuthorizations(), installedBundle(state, bin), skillIssue?.(),
    ]);
    const [cellDoc, tierDoc, workflowDoc, versionDoc] = [cellRead, tierRead, workflowRead, versionRead].map(docOf);
    const listed = cellsFrom(cellDoc);
    const [cellAdd, cellConfigs] = await Promise.all([cellAddCapability(cellDoc, listed),
      Promise.all((listed ?? []).map(async cell => writableCell(cell) ? orNone(cellConfig(cell.id)) : undefined))]);
    // The default Cell names its identity when it is the built-in AIHub or pf's unset placeholder (host-aihub.ts): the
    // page shows the built-in AIHub in its place, and no row for the placeholder. Any other Cell reads as before.
    const builtinRecord = readBuiltinRecord(state);
    const cells = listed?.map((cell, index) => {
      const identity = cell.id === 'default' ? defaultCellIdentity(builtinRecord, defaultCellFacts(cellConfigs[index], cell.server)) : undefined;
      return { ...cell, ...timeoutsOf(cellConfigs[index]), ...(identity && identity !== 'foreign' ? { identity } : {}) };
    });
    const workflows = workflowsFrom(workflowDoc);
    const stored = tiersFrom(tierDoc);
    const capacity = capacityFrom(tierDoc);
    const tiers = stored && tierRows(stored);
    const version = valueOrUndefined(versionDoc?.version);
    const catalog = nameProviders(piCatalog(piResult), piConnectionNames?.() ?? new Map());
    const native = piSettings(catalog, piResult?.state);
    const piModels = catalog?.models;
    const claudeModels = publicClaudeModels(claudeResult);
    const harnessCatalogs = piModels || claudeModels ? {
      ...(piModels && { pi: piModels }), ...(claudeModels && { claude: claudeModels }),
    } : undefined;
    const issues = {
      station: stationIssue,
      engine: engineIssue?.(),
      cells: cells ? undefined : '无法读取 AIHub 列表。',
      cellAdd: cellAdd.issue,
      tiers: tiers ? undefined : '无法读取主机默认回退链。',
      capacity: capacity ? undefined : '无法读取运行容量。',
      version: version ? undefined : '无法读取 Polyforge 版本。',
      models: piModels ? '模型来自 Pi 目录，可用性需单独核验。' : '无法读取 Pi 模型目录。',
      skill,
    };
    // Each pf read the page got nothing from: pf's cause on one line, and what 「复制详情」 copies (station-pf.ts).
    const failure = (what: string, read: unknown, op: string, timeout: number, shape: string) => {
      const { reason, detail } = failureReport([readFailure(what, `读取 ${what}`, op, { cwd }, timeout, read, shape)], `无法读取${what}。`, 'settings');
      return { reason: reason!, detail: detail! };
    };
    const failures = {
      ...(!cells && { cells: failure('AIHub 列表', cellRead, 'cell list', registryTimeoutMs, '可读的 AIHub 列表（profiles）') }),
      ...(!tiers && { tiers: failure('主机默认回退链', tierRead, 'config list', registryTimeoutMs, '可读的主机默认回退链（items）') }),
      ...(!version && { version: failure('Polyforge 版本', versionRead, 'version', readTimeoutMs, '版本号（version）') }),
    };
    return { cells, tiers, capacity, version, ...(bundle && { bundleVersion: bundle.current, bundlePreviousVersion: bundle.previous }), issues,
      ...(Object.keys(failures).length && { failures }),
      canWriteTiers: Boolean(tiers && fileHash(tierDoc)), canWriteCapacity: Boolean(capacity && fileHash(tierDoc)), canWriteCells: Boolean(cells), canAddCells: Boolean(cellAdd.dir),
      ...native, harnessCatalogs, piAuthorizations };
  }

  // Concurrent view refreshes share bounded probes. Logout/request authorization
  // is checked per caller after the shared subprocesses finish.
  let reading: ReturnType<typeof read> | undefined;
  let checking: ReturnType<typeof readComponents> | undefined;
  let checkingNow: ReturnType<typeof readComponents> | undefined;

  /**
   * The Bundle channel's newest version (`bootloader check`); undefined on a host the Bundle does not run. From M stage 1
   * answers it (launcher/README.md, M-design I4) and may refuse the newest release with `blocked`: `base-required` when
   * it needs a newer base image than this one (`requiredBase`, its level), which no Bundle update brings: the image
   * layer does (host-image.ts; the Mac's new app, a Linux host's installer --upgrade). `blockedMessage` says where.
   */
  const roomOf = (value: unknown) => {
    const room = record(value);
    return room && Number.isSafeInteger(room.needBytes) && Number.isSafeInteger(room.availableBytes) && (room.needBytes as number) > 0 &&
      (room.availableBytes as number) >= 0 ? { needBytes: room.needBytes as number, availableBytes: room.availableBytes as number } : undefined;
  };

  async function readComponents(now: boolean) {
    const bundle = await installedBundle(state, bin);
    if (!bundle || !state) return;
    const result = await new Promise<ReturnType<typeof record>>(resolveResult => {
      execFile(bootstrap, now ? ['check', '--now'] : ['check'], {
        cwd, env: { ...env, PF_STATION_STATE: state }, timeout: 42_000, maxBuffer: 8192, killSignal: 'SIGKILL', encoding: 'buffer',
      }, (error, stdout) => resolveResult(error ? undefined : parseJson(stdout)));
    });
    if (result?.current !== bundle.current || !bundleVersion(result.latest) || typeof result.upgradable !== 'boolean') return;
    // `channel`: the one `latest` is on; `staged`: stage 1's download of it (going on, or installed); `space`: the state
    // volume had no room for it, so it is not downloaded (the health check says so too).
    const answer = { ...bundle, latest: result.latest, upgradable: result.upgradable, kind: 'bundle' as const,
      ...(typeof result.channel === 'string' && (updateChannels as readonly string[]).includes(result.channel) && { channel: result.channel }),
      ...(result.upgradable === true && (result.staged === 'downloading' || result.staged === 'ready') && { staged: result.staged }),
      ...(result.upgradable === true && roomOf(result.space) && { space: roomOf(result.space) }) };
    // Stage 1 always names `blocked` (null when the release fits) and `requiredBase`; the dev.22–25 launcher neither.
    const { blocked, requiredBase } = result;
    if (blocked === undefined || blocked === null) return answer;
    if (result.upgradable || typeof blocked !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(blocked)) return;
    if (blocked !== 'base-required') {
      return { ...answer, blocked, blockedMessage: `${result.latest} 暂时不能在应用内更新（${blocked}）。` };
    }
    if (typeof requiredBase !== 'number' || !Number.isSafeInteger(requiredBase) || requiredBase < 1) return;
    // The image layer (host-image.ts, 设置 › 主机 › 此主机 ›「镜像版本」) brings a newer base; the page links there.
    return { ...answer, blocked, requiredBase,
      blockedMessage: `${result.latest} 需要 base level ${requiredBase} 的主机镜像，请先在 设置 › 主机 › 此主机 ›「镜像版本」更新镜像。` };
  }
  /**
   * Writes the host default chain's whole candidate list (`[step_tiers]` `default`, the only row pf reads since
   * polyforge#316) against the list last read (`expected`, null for no row). pf stores no empty row: an empty list
   * unsets it (`pf config unset`), so it needs a row to remove.
   */
  async function writeTier(input: Record<string, unknown>, verify: () => void, signal?: AbortSignal) {
    const { id, expected, candidates } = input;
    const before = expected === null ? null : candidateList(expected);
    const next = candidateList(candidates);
    const key = typeof id === 'string' ? `step_tiers.${id}` : '';
    if (Object.keys(input).length !== 4 || id !== 'default' || !tierPattern.test(key) || before === undefined || before?.length === 0 || !next ||
        sameList(before, next)) {
      throw new HttpError(400, '主机默认回退链的候选列表无效。');
    }
    if (!next.length && !before) throw new HttpError(400, '主机默认回退链至少需要一个模型。');
    const list = () => orNone(hostConfig(true));
    const current = await list();
    const hash = fileHash(current);
    const tiers = tiersFrom(current);
    verify();
    if (!hash || !tiers) throw new HttpError(503, '无法读取主机配置。');
    if (!sameList(tiers.find(tier => tier.id === id)?.candidates ?? null, before)) {
      throw new HttpError(409, '主机默认回退链已变化，请刷新后重试。');
    }
    const receipt = await configWrite({ host: true, cwd }, next.length ? { set: true, key, value: JSON.stringify(next), expectHash: hash }
      : { set: false, key, expectHash: hash }, signal);
    const after = tiersFrom(await list());
    verify();
    // A set reads back the same list; an unset reads back no row.
    if (!receipt || !after || !sameList(after.find(tier => tier.id === id)?.candidates ?? [], next)) {
      throw new HttpError(409, '无法确认主机默认回退链的写入结果，请刷新配置后核对。');
    }
    if (!tierOutcome(receipt)) throw new HttpError(409, '主机默认回退链已写入，但无法确认已生效。');
    return { kind: 'tier' as const, tier: { id, name: id, candidates: next } };
  }

  /**
   * Writes one Host capacity key against the value last read (`expected`, null for unset); null unsets it, so the
   * resource default applies again. The running station applies it live (the keys are live).
   */
  async function writeCapacity(input: Record<string, unknown>, verify: () => void, signal?: AbortSignal) {
    const { key, value, expected } = input;
    const known = capacityKeys.find(item => item === key);
    if (Object.keys(input).length !== 4 || !known || !(value === null || validCapacity(known, value)) ||
        !(expected === null || validCapacity(known, expected)) || value === expected) {
      throw new HttpError(400, known === 'bar_load_threshold' ? '负载闸门须为正数。' : '运行容量须为正整数。');
    }
    const current = await orNone(hostConfig(true));
    verify();
    const hash = fileHash(current);
    const before = capacityValue(current, known);
    if (!hash || before === undefined) throw new HttpError(503, '无法读取主机配置。');
    if (before !== expected) throw new HttpError(409, '运行容量已变化，请刷新后重试。');
    const receipt = await configWrite({ host: true, cwd }, value === null ? { set: false, key: known, expectHash: hash }
      : { set: true, key: known, value: String(value), expectHash: hash }, signal);
    const capacity = capacityFrom(await orNone(hostConfig(true)));
    verify();
    if (!receipt || !capacity || capacity.rows.find(row => row.key === known)?.value !== value) {
      throw new HttpError(409, '无法确认运行容量的写入结果，请刷新配置后核对。');
    }
    if (!keyOutcome(receipt, known)) throw new HttpError(409, '运行容量已写入，但无法确认已生效。');
    return { kind: 'host-capacity' as const, capacity };
  }

  async function writeCell(input: Record<string, unknown>, verify: () => void, signal?: AbortSignal) {
    const { id, limit, expected } = input;
    if (Object.keys(input).length !== 4 || typeof id !== 'string' || !profilePattern.test(id) ||
        typeof limit !== 'number' || count(limit) === undefined || count(expected) === undefined || limit === expected) {
      throw new HttpError(400, 'AIHub 或并发上限无效。');
    }
    const [listed, config] = await Promise.all([listCells(), orNone(cellConfig(id, true))]);
    verify();
    const hash = fileHash(config);
    const cell = cellsFrom(listed)?.find(row => row.id === id);
    if (!cell || !writableCell(cell) || !hash || hash === 'absent') {
      throw new HttpError(409, '当前无法修改此 AIHub 配置。');
    }
    // Refuse if the file differs from the effective value shown to the operator.
    const row = Array.isArray(config?.items) && config.items.map(record).find(item => item?.key === cellLimitKey);
    if (!row || cell.limit !== expected || (row.value === undefined ? 0 : row.value) !== expected) {
      throw new HttpError(409, 'AIHub 并发上限已变化，请刷新后重试。');
    }
    const receipt = await configWrite({ profile: id, cwd }, limit === 0 ? { set: false, key: cellLimitKey, expectHash: hash }
      : { set: true, key: cellLimitKey, value: String(limit), expectHash: hash }, signal);
    const confirmed = cellsFrom(await listCells())?.find(row => row.id === id);
    verify();
    if (!receipt || !confirmed || confirmed.limit !== limit) {
      throw new HttpError(409, '无法确认 AIHub 并发上限已应用，请刷新配置后核对。');
    }
    return { kind: 'cell-limit' as const, cell: confirmed };
  }

  async function writeCellTimeout(input: Record<string, unknown>, verify: () => void, signal?: AbortSignal) {
    const { id, key, value, expected } = input;
    const valid = (item: unknown) => item === null || validTimeout(key as CellTimeoutKey, item);
    if (Object.keys(input).length !== 5 || typeof id !== 'string' || !profilePattern.test(id) || !Object.hasOwn(cellTimeoutKeys, key as string) ||
        !valid(value) || !valid(expected)) {
      throw new HttpError(400, key === 'step_timeout' ? '单步超时须为正时长，例如 45m 或 1h30m。' : '停滞／空闲超时须为非零时长，例如 10m；负值关闭停滞检测。');
    }
    if (sameDuration(value as string | null, expected as string | null)) throw new HttpError(400, '时长未变化，无需保存。');
    const timeoutKey = key as CellTimeoutKey;
    const [listed, config] = await Promise.all([listCells(), orNone(cellConfig(id, true))]);
    verify();
    const hash = fileHash(config);
    const cell = cellsFrom(listed)?.find(row => row.id === id);
    if (!cell || !writableCell(cell) || !hash || hash === 'absent') throw new HttpError(409, '当前无法修改此 AIHub 配置。');
    const current = cellTimeout(config, timeoutKey);
    if (current === undefined || !sameDuration(current, expected as string | null)) {
      throw new HttpError(409, 'AIHub 超时设置已变化，请刷新后重试。');
    }
    const receipt = await configWrite({ profile: id, cwd }, value === null ? { set: false, key: timeoutKey, expectHash: hash }
      : { set: true, key: timeoutKey, value: value as string, expectHash: hash }, signal);
    const confirmed = cellTimeout(await orNone(cellConfig(id, true)), timeoutKey);
    verify();
    if (!receipt || confirmed === undefined || !sameDuration(confirmed, value as string | null)) {
      throw new HttpError(409, '无法确认 AIHub 超时设置已保存，请刷新配置后核对。');
    }
    return { kind: 'cell-timeout' as const, id, key: timeoutKey, value: confirmed };
  }

  async function addCell(input: Record<string, unknown>, verify: () => void, signal?: AbortSignal) {
    const { id, server, apiKey } = input;
    const origin = hubOrigin(server);
    if (Object.keys(input).length !== 4 || typeof id !== 'string' || !profilePattern.test(id) || id === 'default' || !origin ||
        typeof apiKey !== 'string' || apiKey.length < 1 || apiKey.length > 512 || /[^A-Za-z0-9_.~+\/=-]/.test(apiKey)) {
      throw new HttpError(400, 'AIHub 名称、地址或 API 密钥无效。');
    }

    const registry = await listCells();
    const cells = cellsFrom(registry);
    const capability = await cellAddCapability(registry, cells);
    verify();
    if (!capability.dir) throw new HttpError(503, capability.issue ?? cellConfigUnavailable);
    // A removed Cell keeps only its state dir: its name may be added again (pf restores it), its address is free.
    if (cells?.some(cell => cell.state !== 'removed' && (cell.id === id || cell.server === `${origin}/`))) {
      throw new HttpError(409, '此 AIHub 名称或地址已在注册表中。');
    }
    const file = `cli-${id}.toml`;
    const path = join(capability.localDir, file);
    const existing = await fileAt(path);
    verify();
    if (existing) throw new HttpError(409, '此 AIHub 的配置已存在，请刷新列表核对。');
    if (existing === undefined) throw new HttpError(503, cellConfigUnavailable);

    const added = await settled(ready(() => pfCalls.local('cell add', { cwd }, cli => cellAdd(cli.hostContext(),
      { profile: id, server: origin, apiKey }), { timeoutMs: 12_000, secret: apiKey, signal })));
    const receipt = added instanceof PfRefusal ? undefined : record(jsonOf(added.applied));
    const applied = Array.isArray(receipt?.outcomes) && receipt.outcomes.some(entry => {
      const row = record(entry);
      return row?.key === `cell ${id}` && row.status === 'applied';
    });
    const written = (await fileAt(path))?.isFile() === true;
    const deadline = performance.now() + 4000;
    do {
      verify();
      const readback = await orNone(ready(() => readRegistry(pfCalls, cwd, true)));
      verify();
      const cell = cellsFrom(readback)?.find(row => row.id === id);
      const observed = Array.isArray(readback?.profiles) && readback.profiles.map(record).find(row => row?.profile === id);
      if (applied && written && observed && observed.valid === true && readback?.dir === capability.dir &&
          cell?.configPath === join(capability.dir, file) && cell.server === `${origin}/` && cell.machineId &&
          cell.state === 'serving' && cell.heartbeat === 'ok') {
        return { kind: 'cell-add' as const, cell };
      }
      // A new runtime can appear before the first heartbeat completes.
      if (!applied || !written || !readback || cell?.state === 'invalid' || cell?.state === 'removed' || cell?.heartbeat === 'error' ||
          performance.now() + 250 >= deadline) break;
      await delay(250);
    } while (performance.now() < deadline);
    if (written) throw new HttpError(409, 'AIHub 配置已写入，但未能确认已在 AIHub 注册，请刷新并核对地址与密钥。');
    throw new HttpError(409, '无法确认 AIHub 配置已写入，请刷新核对。');
  }

  /** Replaces a Cell's AIHub token through the cell rotate-key op (polyforge#289): the token never reaches a detail. */
  async function rotateKey(input: Record<string, unknown>, verify: () => void, signal?: AbortSignal) {
    const { id, apiKey } = input;
    if (Object.keys(input).length !== 3 || typeof id !== 'string' || !profilePattern.test(id) ||
        typeof apiKey !== 'string' || apiKey.length < 1 || apiKey.length > 512 || /[^A-Za-z0-9_.~+\/=-]/.test(apiKey)) {
      throw new HttpError(400, 'AIHub 名称或 API 密钥无效。');
    }
    // The built-in AIHub's key is the host's own (issued at its first start, never shown): it is not replaced here.
    const builtinRecord = id === 'default' ? readBuiltinRecord(state) : undefined;
    if (builtinRecord?.identity) {
      const [listed, config] = await Promise.all([listCells(), orNone(cellConfig('default', true))]);
      const server = cellsFrom(listed)?.find(cell => cell.id === 'default')?.server;
      verify();
      if (defaultCellIdentity(builtinRecord, defaultCellFacts(config, server)) === 'builtin') {
        throw new HttpError(400, '内置 AIHub 的密钥由主机管理，不能更换。');
      }
    }
    const result = await settled(ready(() => pfCalls.local('cell rotate-key', { cwd }, cli => cellRotateKey(cli.hostContext(), { profile: id, apiKey }),
      { timeoutMs: 20_000, secret: apiKey, signal })));
    verify();
    // DAEMON-410: no daemon answers, so the token could not be verified and nothing was written.
    if (result instanceof PfRefusal) throw new HttpError(pfStatus(result), result.detail, result.code ? { code: result.code } : {});
    return { kind: 'cell-rotate-key' as const, id, status: result.status, detail: result.detail?.replaceAll(apiKey, '[redacted]') ?? '' };
  }

  /**
   * Moves a named Cell to another address of its AIHub through the cell set-server op: the Host takes it only when the
   * address answers the Cell's key for the same AIHub user, and switches once the Cell holds no work. The readback
   * tells a Cell already serving there (switched) from one still draining (pending).
   */
  async function setCellServer(input: Record<string, unknown>, verify: () => void, signal?: AbortSignal) {
    const { id, server } = input;
    const origin = hubOrigin(server);
    if (Object.keys(input).length !== 3 || typeof id !== 'string' || !profilePattern.test(id) || !origin) {
      throw new HttpError(400, 'AIHub 名称或地址无效。');
    }
    if (id === 'default') throw new HttpError(400, '默认 AIHub 的地址由主机管理，不能修改。');
    const result = await settled(ready(() => pfCalls.local('cell set-server', { cwd }, cli => cellSetServer(cli.hostContext(), { profile: id, server: origin }),
      { timeoutMs: 20_000, signal })));
    verify();
    if (result instanceof PfRefusal) throw new HttpError(pfStatus(result), result.detail, { source: 'pf', ...(result.code ? { code: result.code } : {}) });
    if (result.status === 'unchanged' || result.status === 'saved') return { kind: 'cell-server' as const, id, status: result.status };
    const deadline = performance.now() + 8000;
    do {
      verify();
      const cell = cellsFrom(await orNone(ready(() => readRegistry(pfCalls, cwd, true))))?.find(row => row.id === id);
      verify();
      if (cell?.server === `${origin}/` && cell.state === 'serving' && !cell.draining) return { kind: 'cell-server' as const, id, status: 'switched' as const };
      // draining while it holds work: it switches by itself once idle, long after this request
      if (cell?.draining && cell.state === 'serving' && ((cell.running ?? 0) > 0 || (cell.pending ?? 0) > 0)) break;
      await delay(250);
    } while (performance.now() < deadline);
    return { kind: 'cell-server' as const, id, status: 'pending' as const };
  }

  /**
   * Removes a Cell through the cell remove op: pf deletes its file (its workspace mappings with it) and the Host applies
   * that by stopping the Cell; its state dir stays. The Host refuses one that still holds work (the file is put back);
   * any refusal is passed on as is.
   */
  async function removeCell(input: Record<string, unknown>, verify: () => void, signal?: AbortSignal) {
    const { id } = input;
    if (Object.keys(input).length !== 2 || typeof id !== 'string' || !profilePattern.test(id)) throw new HttpError(400, 'AIHub 名称无效。');
    if (id === 'default') throw new HttpError(400, '默认 AIHub 不能移除。');
    const result = await settled(ready(() => pfCalls.local('cell remove', { cwd }, cli => cellRemove(cli.hostContext(), { profile: id }),
      { timeoutMs: 20_000, signal })));
    verify();
    if (result instanceof PfRefusal) throw new HttpError(pfStatus(result), result.detail, { source: 'pf', ...(result.code ? { code: result.code } : {}) });
    const outcomes = record(jsonOf(result.raw))?.outcomes;
    const removed = Array.isArray(outcomes) && outcomes.some(entry => record(entry)?.key === `cell ${id}` && record(entry)?.status === 'removed');
    if (!removed) throw new HttpError(502, '无法确认 AIHub 是否已移除，请刷新列表核对。');
    return { kind: 'cell-remove' as const, id };
  }

  let writing = false;
  return {
    /**
     * One settings write; `signal` (requestAborted): its pf write still waiting in pf's queue when the request ends
     * leaves it and never runs, and the write rejects with the abort. The shared reads before and after never take it.
     */
    async write(input: Record<string, unknown>, verify: () => void, signal?: AbortSignal) {
      if (input.kind !== 'tier' && input.kind !== 'cell-limit' && input.kind !== 'cell-add' && input.kind !== 'cell-timeout' &&
          input.kind !== 'cell-rotate-key' && input.kind !== 'cell-server' && input.kind !== 'cell-remove' && input.kind !== 'host-capacity') {
        throw new HttpError(400, '未提供可编辑的设置类型。');
      }
      if (writing) throw new HttpError(409, '已有一项主机设置正在写入。');
      writing = true;
      try {
        if (input.kind === 'cell-add' || input.kind === 'cell-rotate-key' || input.kind === 'cell-server' || input.kind === 'cell-remove') {
          // Even a refused or unconfirmed attempt may have changed the registry: the workspace index reads it again.
          try {
            return input.kind === 'cell-add' ? await addCell(input, verify, signal) :
              input.kind === 'cell-rotate-key' ? await rotateKey(input, verify, signal) :
                input.kind === 'cell-server' ? await setCellServer(input, verify, signal) : await removeCell(input, verify, signal);
          } finally { onCellsChanged?.(); }
        }
        if (input.kind === 'cell-timeout') return await writeCellTimeout(input, verify, signal);
        if (input.kind === 'host-capacity') return await writeCapacity(input, verify, signal);
        return await (input.kind === 'tier' ? writeTier(input, verify, signal) : writeCell(input, verify, signal));
      } finally { writing = false; }
    },
    async read(verify: () => void) {
      reading ??= read().finally(() => { reading = undefined; });
      const result = await reading;
      verify();
      return result;
    },
    /** `now`: stage 1 checks the channels now instead of answering its last check (the page's 「检查更新」, a changed channel). */
    async checkComponents(verify: () => void, { now = false }: { now?: boolean } = {}) {
      let result;
      if (now) {
        checkingNow ??= readComponents(true).finally(() => { checkingNow = undefined; });
        result = await checkingNow;
      } else {
        checking ??= readComponents(false).finally(() => { checking = undefined; });
        result = await checking;
      }
      verify();
      if (!result) throw new HttpError(502, '无法读取主机版本或频道。');
      return result;
    },
    /**
     * Tiers and lane steps that name each of a provider's Pi models, from one pf read whatever the number of models;
     * undefined when pf cannot report them. Callers check auth again.
     */
    async modelReferences(provider: string, modelIds: readonly string[]) {
      const [tierDoc, workflowDoc] = await Promise.all([orNone(hostConfig()), orNone(lanes())]);
      return modelReferencesFrom(tierDoc, workflowDoc, provider, modelIds);
    },
  };
}
