import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, open, realpath, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { piCatalog } from './adapters/pi-options.ts';
import { cellRows, count, fileHash, readCellConfig, readRegistry, registryTimeoutMs, serverUrl } from './cells.ts';
import { profileName as profilePattern } from './data-scope.ts';
import { nameProviders, piEfforts } from './harness-options.ts';
import { defaultCellFacts, defaultCellIdentity, readBuiltinRecord } from './host-aihub.ts';
import type { Catalog } from './harness-options.ts';
import { HttpError, record } from './http.ts';
import { failureReport, readFailure } from './pf-failure.ts';
import { declined, pfEnv, pfMissing, runPf } from './pf-run.ts';
import type { PfResult } from './pf-run.ts';
import { bundleBootstrap, bundleVersionPattern, homePage, hostKind, linuxUpgradeCommand, macInstallCommand } from './supervisor.ts';

const maxBytes = 4 * 1024 * 1024;
const tierPattern = /^step_tiers\.([a-z][a-z0-9-]{0,39})$/;
const lanePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const cellLimitKey = 'cell_max_concurrent_jobs';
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
 * The tier names the page always lists: the conventional mainline `default`, then every tier the Bundle's own lanes
 * name. pf checks a step's model_tier against its lane's defaults.tiers, and `pf workflows` reports the step's tier,
 * not that table: a declared tier no step names is not listed.
 */
function builtinTierNames(workflows: ReturnType<typeof workflowsFrom>) {
  const named = new Set(workflows?.filter(workflow => !workflow.workspace).flatMap(workflow =>
    workflow.steps.flatMap(step => step.tier && step.tier !== 'default' ? [step.tier] : [])));
  return ['default', ...[...named].sort()];
}

/**
 * The catalog as the page lists it: the built-in names first, each with its stored row or, without one, an empty
 * placeholder (未配置) that is never written — pf stores no empty tier — then the other stored tiers in pf's order.
 */
function tierRows(stored: NonNullable<ReturnType<typeof tiersFrom>>, builtin: readonly string[]) {
  return [...builtin.map(id => ({ ...(stored.find(tier => tier.id === id) ?? { id, name: id, candidates: [] }), builtin: true })),
    ...stored.filter(tier => !builtin.includes(tier.id))];
}

function candidateList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 40 || !value.every(item => text(item) && candidatePattern.test(item))) return;
  if (new Set(value).size === value.length) return value;
}

function sameList(actual: readonly string[] | null, expected: readonly string[] | null) {
  return actual === null || expected === null ? actual === expected :
    actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

function tierOutcome(doc: ReturnType<typeof record>) {
  const outcome = Array.isArray(doc?.outcomes) && doc.outcomes.map(record).find(item => item?.key === '[step_tiers]');
  return outcome && outcome.status === 'applied';
}

function workflowsFrom(doc: ReturnType<typeof record>) {
  if (doc?.daemon_reachable !== true || !Array.isArray(doc.bundles) || !text(doc.workflows_dir, 4096) || !isAbsolute(doc.workflows_dir)) return;
  const workspace = valueOrUndefined(doc.workspace, 4096);
  const ids = new Set<string>();
  const workflows = [];
  for (const entry of doc.bundles) {
    const row = record(entry);
    if (!row || !text(row.name) || !lanePattern.test(row.name) || ids.has(row.name) || !Array.isArray(row.steps)) return;
    const source = row.source;
    if (source !== 'builtin' && (source !== 'workspace' || !workspace || !isAbsolute(workspace))) return;
    ids.add(row.name);
    const steps = [];
    const stepIds = new Set<string>();
    for (const entry of row.steps) {
      const step = record(entry);
      if (!step || !text(step.id) || stepIds.has(step.id)) return;
      const candidates = strings(step.model_candidates);
      const effective = [];
      for (const [project, raw] of Object.entries(record(step.effective) ?? {})) {
        const chain = record(raw);
        const models = strings(chain?.models);
        if (text(project) && models && text(chain?.from, 512)) effective.push({ project, models, from: chain.from });
      }
      stepIds.add(step.id);
      const tier = text(step.model_tier, 40) && /^[a-z][a-z0-9-]*$/.test(step.model_tier) ? step.model_tier : undefined;
      steps.push({ id: step.id, candidates, skippable: step.skippable === true, effective, ...(tier ? { tier } : {}),
        ...(step.gate === true ? { gate: true } : {}), ...(step.rewind_only === true ? { rewindOnly: true } : {}),
        ...(text(step.on_fail) && stepIds.has(step.on_fail) && step.on_fail !== step.id ? { onFail: step.on_fail } : {}) });
    }
    const description = valueOrUndefined(row.description, 4096);
    const rewind = steps.flatMap(({ id, onFail }) => onFail ? [{ from: id, to: onFail }] : []);
    const resumeReset = text(row.resume_reset) && stepIds.has(row.resume_reset) ? row.resume_reset : undefined;
    const maxRewinds = count(row.max_rewinds);
    workflows.push({ id: row.name, name: row.name, steps: steps.map(({ onFail: _target, ...step }) => step),
      ...(description ? { description } : {}), rewind, ...(resumeReset ? { resumeReset } : {}),
      ...(maxRewinds ? { maxRewinds } : {}),
      ...(source === 'workspace' && workspace ? { workspace: basename(workspace) } : {}),
      configPath: join(source === 'workspace' && workspace ? join(workspace, '.polyforge', 'workflows') : doc.workflows_dir, row.name, 'workflow.yaml') });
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
 * Where the Host's capability tiers and the workspace's lane steps (their own candidates and every project's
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
    for (const tier of tiers) if (names(tier.candidates)) references.add(`能力档 ${tier.id}`);
    for (const workflow of workflows) {
      for (const step of workflow.steps) {
        if (names(step.candidates) || step.effective.some(chain => names(chain.models))) references.add(`Workflow ${workflow.id} · 步骤 ${step.id}`);
      }
    }
    return [id, [...references]] as const;
  }));
}

function validationFrom(doc: ReturnType<typeof record>) {
  const contract = count(doc?.contract);
  if (!doc || typeof doc.ok !== 'boolean' || !contract || !Array.isArray(doc.lanes) || !doc.lanes.length) return;
  const lanes = [];
  for (const entry of doc.lanes) {
    const lane = record(entry);
    if (!lane || !text(lane.name) || typeof lane.ok !== 'boolean') return;
    const errors = [];
    if (!(lane.errors === null && lane.ok) && !Array.isArray(lane.errors)) return;
    for (const raw of lane.errors ?? []) {
      const error = record(raw);
      if (!error || !text(error.code) || !/^WFC-\d+$/.test(error.code)) return;
      errors.push({ code: error.code, line: count(error.line), path: valueOrUndefined(error.path, 512) });
    }
    lanes.push({ name: lane.name, ok: lane.ok, errors });
  }
  if (doc.ok !== lanes.every(lane => lane.ok)) return;
  return { ok: doc.ok, contract, lanes };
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
  return text(value, 80) && bundleVersionPattern.test(value);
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
export function createSettingsService({ bin, cwd, selectPi, catalogClaude, piConnectionNames, state, skillIssue,
  stationIssue, onCellsChanged, bootstrap = bundleBootstrap, host = {} }: {
  /** `selectPi`: the Pi to probe (harnesses.ts); undefined when there is none. */
  bin: string; cwd: string; selectPi: () => string | undefined;
  catalogClaude?: (cwd: string) => Promise<Catalog | null> | undefined; state?: string;
  /** Each managed Pi connection's name by its provider key (polyforge-<uuid>), so the Pi catalog names it. */
  piConnectionNames?: () => ReadonlyMap<string, string>;
  /** Why the Bundle's polyforge skill is not linked for the harness sessions (session-skills.ts), if it is not. */
  skillIssue?: () => Promise<string | undefined>;
  /** The station's failed start precondition (an outdated Mac app or workstation image), shown as issues.station. */
  stationIssue?: string;
  /** Called after pf added a Cell, replaced its token or removed it, so the workspace index reads pf's Cells again. */
  onCellsChanged?: () => void;
  /** The Bundle bootstrap whose `check` the update check runs; tests point it at a fake. */
  bootstrap?: string;
  /** PF_STATION_STATE_HOST and PF_STATION_WORKSPACE_HOST (config.ts): a refused update names the Mac's or Linux's way on. */
  host?: { stateHost?: string | null; workspaceHost?: string | null };
}) {
  const configured = isAbsolute(cwd) && !cwd.includes('\0');
  const env = pfEnv();

  const configBase = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME :
    env.HOME && isAbsolute(env.HOME) ? join(env.HOME, '.config') : undefined;
  const cliConfigDir = configBase && join(configBase, 'polyforge');

  /** A pf JSON document, or undefined on any failure; pf's diagnostics stay private. `reportsFailure`: exit 1 with `ok:false` is a document too. */
  async function pf(args: string[], reportsFailure = false, secretStdin?: string, timeoutMs = readTimeoutMs) {
    if (!configured) return undefined;
    const result = await runPf(bin, ['--json', ...args], { cwd, stdin: secretStdin, secret: secretStdin, timeoutMs });
    if (result.kind === 'json') {
      const doc = record(result.value);
      return reportsFailure && doc?.ok !== true ? undefined : doc;
    }
    if (reportsFailure && declined(result)) {
      const doc = record(result.value);
      return doc?.ok === false ? doc : undefined;
    }
    return undefined;
  }

  /** pf's answer to one of the page's reads (`missing` without a usable pf), its registry and Cell configs shared (cells.ts). */
  const missing = Promise.resolve<PfResult>({ kind: 'missing' });
  const pfRead = (args: string[]) => configured ? runPf(bin, ['--json', ...args], { cwd, timeoutMs: readTimeoutMs }) : missing;
  const docOf = (result: PfResult) => result.kind === 'json' ? record(result.value) : undefined;

  const listCells = () => pf(['cell', 'list']);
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
      configured ? readRegistry(bin, cwd) : missing, pfRead(['config', 'list', '--host']), pfRead(['workflows', '--cwd', cwd]),
      pfRead(['version']), readPi(cwd, selectPi()),
      Promise.resolve().then(() => catalogClaude?.(cwd) ?? null).catch(() => null),
      readPiAuthorizations(), installedBundle(state, bin), skillIssue?.(),
    ]);
    const [cellDoc, tierDoc, workflowDoc, versionDoc] = [cellRead, tierRead, workflowRead, versionRead].map(docOf);
    const listed = cellsFrom(cellDoc);
    const [cellAdd, cellConfigs] = await Promise.all([cellAddCapability(cellDoc, listed),
      Promise.all((listed ?? []).map(async cell => writableCell(cell) ? docOf(await readCellConfig(bin, cwd, cell.id)) : undefined))]);
    // The default Cell names its identity when it is the built-in AIHub or pf's unset placeholder (host-aihub.ts): the
    // page shows the built-in AIHub in its place, and no row for the placeholder. Any other Cell reads as before.
    const builtinRecord = readBuiltinRecord(state);
    const cells = listed?.map((cell, index) => {
      const identity = cell.id === 'default' ? defaultCellIdentity(builtinRecord, defaultCellFacts(cellConfigs[index], cell.server)) : undefined;
      return { ...cell, ...timeoutsOf(cellConfigs[index]), ...(identity && identity !== 'foreign' ? { identity } : {}) };
    });
    const workflows = workflowsFrom(workflowDoc);
    const stored = tiersFrom(tierDoc);
    const tiers = stored && tierRows(stored, builtinTierNames(workflows));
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
      cells: cells ? undefined : '无法读取 AIHub 列表。',
      cellAdd: cellAdd.issue,
      tiers: tiers ? undefined : '无法读取能力档。',
      workflows: !workflows ? '无法读取工作流。' : workflowDoc?.reason ||
        (Array.isArray(workflowDoc?.bundle_errors) && workflowDoc.bundle_errors.length) ? '部分工作流无法加载，可校验查看原因。' : undefined,
      version: version ? undefined : '无法读取 Polyforge 版本。',
      models: piModels ? '模型来自 Pi 目录，可用性需单独核验。' : '无法读取 Pi 模型目录。',
      skill,
    };
    // Each pf read the page got nothing from: pf's cause on one line, and what 「复制详情」 copies (pf-failure.ts).
    const failure = (what: string, read: PfResult, args: string[], timeout: number, shape: string) => {
      const { reason, detail } = failureReport([readFailure(what, `读取 ${what}`, { cwd }, args, read, timeout, shape)], `无法读取${what}。`,
        'settings');
      return { reason: reason!, detail: detail! };
    };
    const failures = {
      ...(!cells && { cells: failure('AIHub 列表', cellRead, ['cell', 'list'], registryTimeoutMs, '可读的 AIHub 列表（profiles）') }),
      ...(!tiers && { tiers: failure('能力档', tierRead, ['config', 'list', '--host'], readTimeoutMs, '可读的能力档（items）') }),
      ...(!workflows && { workflows: failure('工作流', workflowRead, ['workflows', '--cwd', cwd], readTimeoutMs, '可读的工作流（bundles）') }),
      ...(!version && { version: failure('Polyforge 版本', versionRead, ['version'], readTimeoutMs, '版本号（version）') }),
    };
    return { cells, tiers, workflows, version, ...(bundle && { bundleVersion: bundle.current, bundlePreviousVersion: bundle.previous }), issues,
      ...(Object.keys(failures).length && { failures }),
      canWriteTiers: Boolean(tiers && fileHash(tierDoc)), canWriteCells: Boolean(cells), canAddCells: Boolean(cellAdd.dir),
      ...native, harnessCatalogs, piAuthorizations };
  }

  // Concurrent view refreshes share bounded probes. Logout/request authorization
  // is checked per caller after the shared subprocesses finish.
  let reading: ReturnType<typeof read> | undefined;
  let validating: Promise<ReturnType<typeof validationFrom>> | undefined;
  let checking: ReturnType<typeof readComponents> | undefined;

  /**
   * The Bundle channel's newest version (`bundle.mjs check`); undefined on a host the Bundle does not run. From M stage 1
   * answers it (launcher/README.md, M-design I4) and may refuse the newest release with `blocked`: `base-required` when
   * it needs a newer base image than this one (`requiredBase`, its level), which no in-app update brings — the Mac gets
   * it with a new app, a Linux host with the new installer's --upgrade (plan-v2 §3.2 step 2). `blockedMessage` says so.
   */
  async function readComponents() {
    const bundle = await installedBundle(state, bin);
    if (!bundle || !state) return;
    const result = await new Promise<ReturnType<typeof record>>(resolveResult => {
      execFile(process.execPath, [bootstrap, 'check'], {
        cwd, env: { ...env, PF_STATION_STATE: state }, timeout: 12_000, maxBuffer: 8192, killSignal: 'SIGKILL', encoding: 'buffer',
      }, (error, stdout) => resolveResult(error ? undefined : parseJson(stdout)));
    });
    if (result?.current !== bundle.current || !bundleVersion(result.latest) || typeof result.upgradable !== 'boolean') return;
    const answer = { ...bundle, latest: result.latest, upgradable: result.upgradable, kind: 'bundle' as const };
    // Stage 1 always names `blocked` (null when the release fits) and `requiredBase`; the dev.22–25 launcher neither.
    const { blocked, requiredBase } = result;
    if (blocked === undefined || blocked === null) return answer;
    if (result.upgradable || typeof blocked !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(blocked)) return;
    if (blocked !== 'base-required') {
      return { ...answer, blocked, blockedMessage: `${result.latest} 暂时不能在应用内更新（${blocked}）。` };
    }
    if (typeof requiredBase !== 'number' || !Number.isSafeInteger(requiredBase) || requiredBase < 1) return;
    const { platform, dataDir } = hostKind(host);
    const way = platform === 'mac' ? `请安装新版 Polyforge 应用（${homePage}），或在 Mac 的「终端」运行：${macInstallCommand}`
      : `请从 ${homePage} 下载新的主机安装包，解压后在服务器上运行：${linuxUpgradeCommand(dataDir)}`;
    return { ...answer, blocked, requiredBase, blockedMessage: `${result.latest} 需要更新的主机镜像，不能在应用内更新。${way}` };
  }
  /**
   * Writes one tier's whole candidate list against the list last read (`expected`, null for no row). pf stores no empty
   * tier: an empty list unsets the tier's row (`pf config unset`), so it needs a row to remove.
   */
  async function writeTier(input: Record<string, unknown>, verify: () => void) {
    const { id, expected, candidates } = input;
    const before = expected === null ? null : candidateList(expected);
    const next = candidateList(candidates);
    const key = typeof id === 'string' ? `step_tiers.${id}` : '';
    if (Object.keys(input).length !== 4 || !tierPattern.test(key) || before === undefined || before?.length === 0 || !next ||
        sameList(before, next)) {
      throw new HttpError(400, '能力档名称或候选列表无效。');
    }
    if (!next.length && !before) throw new HttpError(400, '能力档至少需要一个模型。');
    const list = () => pf(['config', 'list', '--host']);
    const current = await list();
    const hash = fileHash(current);
    const tiers = tiersFrom(current);
    verify();
    if (!hash || !tiers) throw new HttpError(503, '无法读取主机配置。');
    if (!sameList(tiers.find(tier => tier.id === id)?.candidates ?? null, before)) {
      throw new HttpError(409, '能力档配置已变化，请刷新后重试。');
    }
    const edit = next.length ? ['set', key, JSON.stringify(next)] : ['unset', key];
    const receipt = await pf(['config', ...edit, '--host', '--expect-hash', hash], false, undefined, editTimeoutMs);
    const after = tiersFrom(await list());
    verify();
    // A set reads back the same list; an unset reads back no row.
    if (!receipt || !after || !sameList(after.find(tier => tier.id === id)?.candidates ?? [], next)) {
      throw new HttpError(409, '无法确认能力档写入结果，请刷新配置后核对。');
    }
    if (!tierOutcome(receipt)) throw new HttpError(409, '能力档已写入，但无法确认已生效。');
    return { kind: 'tier' as const, tier: { id, name: id, candidates: next } };
  }

  async function writeCell(input: Record<string, unknown>, verify: () => void) {
    const { id, limit, expected } = input;
    if (Object.keys(input).length !== 4 || typeof id !== 'string' || !profilePattern.test(id) ||
        typeof limit !== 'number' || count(limit) === undefined || count(expected) === undefined || limit === expected) {
      throw new HttpError(400, 'AIHub 或并发上限无效。');
    }
    const [registry, config] = await Promise.all([listCells(), pf(['--profile', id, 'config', 'list'])]);
    verify();
    const hash = fileHash(config);
    const cell = cellsFrom(registry)?.find(row => row.id === id);
    if (!cell || !writableCell(cell) || !hash || hash === 'absent') {
      throw new HttpError(409, '当前无法修改此 AIHub 配置。');
    }
    // Refuse if the file differs from the effective value shown to the operator.
    const row = Array.isArray(config?.items) && config.items.map(record).find(item => item?.key === cellLimitKey);
    if (!row || cell.limit !== expected || (row.value === undefined ? 0 : row.value) !== expected) {
      throw new HttpError(409, 'AIHub 并发上限已变化，请刷新后重试。');
    }
    const edit = limit === 0 ? ['unset', cellLimitKey] : ['set', cellLimitKey, String(limit)];
    const receipt = await pf(['--profile', id, 'config', ...edit, '--expect-hash', hash], false, undefined, editTimeoutMs);
    const confirmed = cellsFrom(await listCells())?.find(row => row.id === id);
    verify();
    if (!receipt || !confirmed || confirmed.limit !== limit) {
      throw new HttpError(409, '无法确认 AIHub 并发上限已应用，请刷新配置后核对。');
    }
    return { kind: 'cell-limit' as const, cell: confirmed };
  }

  async function writeCellTimeout(input: Record<string, unknown>, verify: () => void) {
    const { id, key, value, expected } = input;
    const valid = (item: unknown) => item === null || validTimeout(key as CellTimeoutKey, item);
    if (Object.keys(input).length !== 5 || typeof id !== 'string' || !profilePattern.test(id) || !Object.hasOwn(cellTimeoutKeys, key as string) ||
        !valid(value) || !valid(expected)) {
      throw new HttpError(400, key === 'step_timeout' ? '单步超时须为正时长，例如 45m 或 1h30m。' : '停滞／空闲超时须为非零时长，例如 10m；负值关闭停滞检测。');
    }
    if (sameDuration(value as string | null, expected as string | null)) throw new HttpError(400, '时长未变化，无需保存。');
    const timeoutKey = key as CellTimeoutKey;
    const [registry, config] = await Promise.all([listCells(), pf(['--profile', id, 'config', 'list'])]);
    verify();
    const hash = fileHash(config);
    const cell = cellsFrom(registry)?.find(row => row.id === id);
    if (!cell || !writableCell(cell) || !hash || hash === 'absent') throw new HttpError(409, '当前无法修改此 AIHub 配置。');
    const current = cellTimeout(config, timeoutKey);
    if (current === undefined || !sameDuration(current, expected as string | null)) {
      throw new HttpError(409, 'AIHub 超时设置已变化，请刷新后重试。');
    }
    const edit = value === null ? ['unset', timeoutKey] : ['set', timeoutKey, value as string];
    const receipt = await pf(['--profile', id, 'config', ...edit, '--expect-hash', hash], false, undefined, editTimeoutMs);
    const confirmed = cellTimeout(await pf(['--profile', id, 'config', 'list']), timeoutKey);
    verify();
    if (!receipt || confirmed === undefined || !sameDuration(confirmed, value as string | null)) {
      throw new HttpError(409, '无法确认 AIHub 超时设置已保存，请刷新配置后核对。');
    }
    return { kind: 'cell-timeout' as const, id, key: timeoutKey, value: confirmed };
  }

  async function addCell(input: Record<string, unknown>, verify: () => void) {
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
    if (cells?.some(cell => cell.id === id || (cell.state !== 'removed' && cell.server === `${origin}/`))) {
      throw new HttpError(409, '此 AIHub 名称或地址已在注册表中。');
    }
    const file = `cli-${id}.toml`;
    const path = join(capability.localDir, file);
    const existing = await fileAt(path);
    verify();
    if (existing) throw new HttpError(409, '此 AIHub 的配置已存在，请刷新列表核对。');
    if (existing === undefined) throw new HttpError(503, cellConfigUnavailable);

    const receipt = await pf(['cell', 'add', id, '--server', origin], false, `${apiKey}\n`, 12_000);
    const applied = Array.isArray(receipt?.outcomes) && receipt.outcomes.some(entry => {
      const row = record(entry);
      return row?.key === `cell ${id}` && row.status === 'applied';
    });
    const written = (await fileAt(path))?.isFile() === true;
    const deadline = performance.now() + 4000;
    do {
      verify();
      const readback = await pf(['cell', 'list'], false, undefined, Math.max(1, Math.floor(deadline - performance.now())));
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

  /** Replaces a Cell's AIHub token through `pf cell rotate-key` (polyforge#289): the token travels on stdin only. */
  async function rotateKey(input: Record<string, unknown>, verify: () => void) {
    const { id, apiKey } = input;
    if (Object.keys(input).length !== 3 || typeof id !== 'string' || !profilePattern.test(id) ||
        typeof apiKey !== 'string' || apiKey.length < 1 || apiKey.length > 512 || /[^A-Za-z0-9_.~+\/=-]/.test(apiKey)) {
      throw new HttpError(400, 'AIHub 名称或 API 密钥无效。');
    }
    // The built-in AIHub's key is the host's own (issued at its first start, never shown): it is not replaced here.
    const builtinRecord = id === 'default' ? readBuiltinRecord(state) : undefined;
    if (builtinRecord?.identity) {
      const [registry, config] = await Promise.all([listCells(), pf(['--profile', 'default', 'config', 'list'])]);
      const server = cellsFrom(registry)?.find(cell => cell.id === 'default')?.server;
      verify();
      if (defaultCellIdentity(builtinRecord, defaultCellFacts(config, server)) === 'builtin') {
        throw new HttpError(400, '内置 AIHub 的密钥由主机管理，不能更换。');
      }
    }
    const result = await runPf(bin, ['--json', 'cell', 'rotate-key', id], { cwd, stdin: `${apiKey}\n`, secret: apiKey, timeoutMs: 20_000 });
    verify();
    if (result.kind === 'missing') throw new HttpError(503, pfMissing);
    if (result.kind === 'refused') {
      const extra = result.code ? { code: result.code } : {};
      // DAEMON-410: no daemon answers, so the token could not be verified and nothing was written.
      throw new HttpError(result.code === 'DAEMON-410' ? 503 : 409, result.detail, extra);
    }
    const doc = record(result.value);
    if (!text(doc?.status, 64)) throw new HttpError(502, 'pf 返回了无法识别的更换结果。');
    const detail = valueOrUndefined(doc.detail, 2048)?.replaceAll(apiKey, '[redacted]') ?? '';
    return { kind: 'cell-rotate-key' as const, id, status: doc.status, detail };
  }

  /**
   * Removes a Cell through `pf cell remove`: the Host stops it and pf deletes its file (its workspace mappings with it);
   * its state dir stays. pf refuses one that still holds work; any pf refusal is passed on as is.
   */
  async function removeCell(input: Record<string, unknown>, verify: () => void) {
    const { id } = input;
    if (Object.keys(input).length !== 2 || typeof id !== 'string' || !profilePattern.test(id)) throw new HttpError(400, 'AIHub 名称无效。');
    if (id === 'default') throw new HttpError(400, '默认 AIHub 不能移除。');
    const result = await runPf(bin, ['--json', 'cell', 'remove', id], { cwd, timeoutMs: 20_000 });
    verify();
    if (result.kind === 'missing') throw new HttpError(503, pfMissing);
    if (result.kind === 'refused') throw new HttpError(409, result.detail, { source: 'pf', ...(result.code ? { code: result.code } : {}) });
    const doc = record(result.value);
    if (doc?.profile !== id || doc.state !== 'removed') throw new HttpError(502, '无法确认 AIHub 是否已移除，请刷新列表核对。');
    return { kind: 'cell-remove' as const, id };
  }

  let writing = false;
  return {
    async write(input: Record<string, unknown>, verify: () => void) {
      if (input.kind !== 'tier' && input.kind !== 'cell-limit' && input.kind !== 'cell-add' && input.kind !== 'cell-timeout' &&
          input.kind !== 'cell-rotate-key' && input.kind !== 'cell-remove') {
        throw new HttpError(400, '未提供可编辑的设置类型。');
      }
      if (writing) throw new HttpError(409, '已有一项主机设置正在写入。');
      writing = true;
      try {
        if (input.kind === 'cell-add' || input.kind === 'cell-rotate-key' || input.kind === 'cell-remove') {
          // Even a refused or unconfirmed attempt may have changed the registry: the workspace index reads it again.
          try {
            return input.kind === 'cell-add' ? await addCell(input, verify) :
              input.kind === 'cell-rotate-key' ? await rotateKey(input, verify) : await removeCell(input, verify);
          } finally { onCellsChanged?.(); }
        }
        if (input.kind === 'cell-timeout') return await writeCellTimeout(input, verify);
        return await (input.kind === 'tier' ? writeTier(input, verify) : writeCell(input, verify));
      } finally { writing = false; }
    },
    async read(verify: () => void) {
      reading ??= read().finally(() => { reading = undefined; });
      const result = await reading;
      verify();
      return result;
    },
    async checkComponents(verify: () => void) {
      checking ??= readComponents().finally(() => { checking = undefined; });
      const result = await checking;
      verify();
      if (!result) throw new HttpError(502, '无法读取主机版本或频道。');
      return result;
    },
    /**
     * Tiers and lane steps that name each of a provider's Pi models, from one pf read whatever the number of models;
     * undefined when pf cannot report them. Callers check auth again.
     */
    async modelReferences(provider: string, modelIds: readonly string[]) {
      const [tierDoc, workflowDoc] = await Promise.all([pf(['config', 'list', '--host']), pf(['workflows', '--cwd', cwd])]);
      return modelReferencesFrom(tierDoc, workflowDoc, provider, modelIds);
    },
    async validate(verify: () => void) {
      validating ??= pf(['workflows', 'validate'], true).then(validationFrom).finally(() => { validating = undefined; });
      const result = await validating;
      verify();
      if (!result) throw new HttpError(502, '无法取得工作流校验报告。');
      return result;
    },
  };
}
