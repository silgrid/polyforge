import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { managedPiProvider, readCandidate } from '../../contract/src/index.ts';
import type { Catalog } from '../../contract/src/index.ts';
import { chainIssue, claudeFields, claudePublished, claudeRefusals, claudeSnapshot, claudeValues, defaultChainOption, needsClaudeCatalog,
  publishClaude, resolveClaudeModel } from './claude-subagent-settings.ts';
import { HttpError, record } from '../../../apps/workstation/service/http.ts';
import type { Data } from '../../../apps/workstation/service/http.ts';
import { readHostConfig } from '../../../apps/workstation/service/cells.ts';
import type { Pf } from '../../../apps/workstation/service/station-pf.ts';
import { SUBAGENT_LIMIT, isSubagentLimit, subagentSettingsFile } from '../../../apps/workstation/service/pi-extensions/subagents/settings.ts';
import type { SubagentModel } from '../../../apps/workstation/service/pi-extensions/subagents/settings.ts';
import { moveAside, readSmallFile, writeFileAtomic } from './state-file.ts';
import { compileClaudeAgents, publishClaudeAgents, readTypes, typesNameDefault, typesSnapshot, writeType } from '../../../apps/workstation/service/subagent-types.ts';
import type { TypesListing } from '../../../apps/workstation/service/subagent-types.ts';
import { isHarness } from '../../../apps/workstation/service/store.ts';
import type { Harness } from '../../../apps/workstation/service/store.ts';
import { errorText } from '@polyforge/kernel';

/**
 * 设置 → Harness → 子代理: the owner's subagent settings, one section per harness (`/api/settings/subagents`).
 *
 * Persistence: `<state>/subagent-settings.json`, next to the other Harness settings (session-defaults.json), one object
 * per harness key, each with that harness's own fields:
 *
 * ```json
 * {"pi": {"enabled": true, "limit": 8, "model": "parent"}, "claude": {…}}
 * ```
 *
 * A field that is absent has its default; a key this version does not know (one a newer version wrote, or a harness
 * section added later) is kept as it is on every save. A file that is not a JSON object is moved aside by the next save.
 *
 * Pi (the Bundle's subagents extension, pi-extensions/PROTOCOL.md §9):
 * - `enabled` (default true): off, native Pi sessions start without the subagents extension (pi-extensions.ts) and a
 *   session that loaded it earlier refuses new Agent calls.
 * - `limit` (1–32, default 20; owner 12-02): subagents one session runs at once.
 * - `model`: `parent` (default: the parent session's current model and thinking level) or `default`, the host default
 *   chain (`[step_tiers]` `default`, 设置 → Harness → 默认值): its first `pi:` candidate that Pi's model catalog lists.
 *   A chain with none (unconfigured, only other harnesses, or models Pi no longer lists) falls back to the parent's
 *   model, and the snapshot says so (`effective.kind: 'fallback'` with the reason). An older release's `tier:<id>`
 *   reads as the default, `parent` (polyforge#316: the capability tier is gone).
 * The station publishes Pi's effective values to the extensions' data root (`<data root>/settings.json`), which the
 * extension and pi-extensions.ts read: at start, before it reports a save, on every read of this route and after the
 * host default chain is written. A chain edited outside the page (`pf config set` in a terminal) applies at the next of
 * those.
 *
 * Custom types (subagent-types.ts, SA3): the Markdown files of `<data root>/agents/`, shared by both harnesses, listed
 * in the snapshot (`types`) and written by `writeType` (POST /api/settings/subagents/types). Publishing also resolves
 * the host default chain for the types that name it: Pi's in `settings.json` `subagents.default`, Claude's compiled into
 * `claude-agents.json`.
 *
 * Claude Code (claude-subagent-settings.ts): `enabled`, `limit` (null: Claude's own) and `model` (`native`, `parent` or
 * `default`), published to `<data root>/claude-subagents.json`, which each native Claude start reads
 * (adapters/claude-subagents.ts); a running Claude process keeps what it started with.
 */

const fileName = 'subagent-settings.json';
const readFailure = '无法读取主机的子代理设置。';
const saveFailure = '无法保存主机的子代理设置。';
const unsupported = '当前主机版本不支持修改子代理设置，请先升级主机。';

type Stored = { rows: Partial<Record<Harness, Data>>; damaged: boolean };
export type PiModelChoice = 'parent' | 'default';
export type PiSubagentValues = { enabled: boolean; limit: number; model: PiModelChoice };
type Effective =
  | { kind: 'parent' }
  | { kind: 'chain'; model: string; label: string; thinking?: string }
  | { kind: 'fallback'; reason: string };

function isModelChoice(value: unknown): value is PiModelChoice {
  return value === 'parent' || value === 'default';
}

/** Each harness's fields: how a stored value is read and how a written string becomes one. */
const FIELDS: Record<Harness, Record<string, { read(value: unknown): boolean; parse(value: string): unknown }>> = {
  pi: {
    enabled: { read: value => typeof value === 'boolean', parse: value => value === 'true' ? true : value === 'false' ? false : undefined },
    limit: { read: isSubagentLimit, parse: value => /^\d{1,3}$/.test(value) && isSubagentLimit(Number(value)) ? Number(value) : undefined },
    model: { read: isModelChoice, parse: value => isModelChoice(value) ? value : undefined },
  },
  claude: claudeFields,
};

const refusals: Record<string, string> = {
  'pi.enabled': '启用子代理须为开或关。',
  'pi.limit': `子代理数量须为 ${SUBAGENT_LIMIT.min}–${SUBAGENT_LIMIT.max} 之间的整数。`,
  'pi.model': '子代理模型须为「跟随父会话」或「主机默认回退链」。',
  ...claudeRefusals,
};

function load(path: string): Stored {
  const file = readSmallFile(path, 64 * 1024);
  if (file.kind === 'missing') return { rows: {}, damaged: false };
  if (file.kind !== 'file' && file.kind !== 'too-large') throw new HttpError(503, readFailure);
  let data: Data | undefined;
  if (file.kind === 'file') {
    try { data = record(JSON.parse(file.bytes.toString('utf8'))); } catch { /* not JSON */ }
  }
  if (!data) return { rows: {}, damaged: true };
  const rows: Stored['rows'] = {};
  for (const [key, value] of Object.entries(data)) {
    // Every key is kept; a harness key this version knows must hold an object.
    if (isHarness(key)) {
      const row = record(value);
      if (row) rows[key] = row;
    } else (rows as Record<string, Data>)[key] = value as Data;
  }
  return { rows, damaged: false };
}

export function piValues(row: Data | undefined): PiSubagentValues {
  const field = <T>(name: string, fallback: T): T => FIELDS.pi[name].read(row?.[name]) ? row![name] as T : fallback;
  return { enabled: field('enabled', true), limit: field('limit', SUBAGENT_LIMIT.default), model: field<PiModelChoice>('model', 'parent') };
}

/**
 * The host default chain, the `[step_tiers]` `default` row of the host's pf config (empty: no row; an older release's
 * other rows are never read, polyforge#316); undefined when pf cannot be read.
 */
async function readDefaultChain(pf: Pf | undefined, cwd: string): Promise<string[] | undefined> {
  if (!pf) return;
  const items = (await readHostConfig(pf, cwd).catch(() => undefined))?.items;
  if (!Array.isArray(items)) return;
  for (const item of items) {
    const row = record(item);
    if (row?.key === 'step_tiers.default' && Array.isArray(row.value)) return row.value.filter((value): value is string => typeof value === 'string');
  }
  return [];
}

/** `pi:<provider>/<model>[:<effort>]` as pf splits it, a model Pi takes as one argument; undefined for another harness. */
export function piCandidate(candidate: string): { model: string; thinking?: string } | undefined {
  const read = readCandidate(candidate, { strict: false });
  if (!read.ok || read.harness !== 'pi' || /\s/.test(read.model) || read.model.startsWith('-')) return;
  return { model: read.model, ...(read.effort ? { thinking: read.effort } : {}) };
}

/** How a model reads in the page: its name and its connection, never a managed connection's internal key. */
function modelLabel(model: string, catalog: Catalog | null): { found: boolean; label: string } {
  const slash = model.indexOf('/');
  const provider = slash > 0 ? model.slice(0, slash) : undefined;
  const id = slash > 0 ? model.slice(slash + 1) : model;
  const row = catalog?.models.find(entry => entry.id === id && (provider === undefined || entry.provider === provider));
  if (!row) return { found: false, label: provider && managedPiProvider.test(provider) ? `${id} · 第三方网关` : model };
  const connection = row.providerName ?? (row.provider && !managedPiProvider.test(row.provider) ? row.provider : row.provider ? '第三方网关' : undefined);
  return { found: true, label: `${row.name || row.id}${connection ? ` · ${connection}` : ''}` };
}

/**
 * What `choice` means now: the parent's model, the host default chain's first usable Pi model (`chain`: that row's
 * candidates, undefined when pf cannot be read), or the fallback with why.
 */
export function resolvePiModel(choice: PiModelChoice, chain: readonly string[] | undefined, catalog: Catalog | null): Effective {
  if (choice === 'parent') return { kind: 'parent' };
  if (!chain) return { kind: 'fallback', reason: '无法读取主机默认回退链，子代理沿用父会话的模型。' };
  if (!chain.length) return { kind: 'fallback', reason: '主机默认回退链未配置，子代理沿用父会话的模型。' };
  const pi = chain.map(piCandidate).filter(candidate => candidate !== undefined);
  if (!pi.length) return { kind: 'fallback', reason: '主机默认回退链里没有 Pi 模型，子代理沿用父会话的模型。' };
  for (const candidate of pi) {
    const { found, label } = modelLabel(candidate.model, catalog);
    // Without a catalog nothing can be checked: the first Pi candidate goes, as pf's own chain would try it first.
    if (found || !catalog) return { kind: 'chain', model: candidate.model, label, ...(candidate.thinking ? { thinking: candidate.thinking } : {}) };
  }
  return { kind: 'fallback', reason: '主机默认回退链里的 Pi 模型都不在 Pi 的模型目录里，子代理沿用父会话的模型。' };
}

function publishedModel(effective: Effective): SubagentModel | null {
  return effective.kind === 'chain' ? { model: effective.model, ...(effective.thinking ? { thinking: effective.thinking } : {}) } : null;
}

/**
 * `dataRoot`: the Pi extensions' data root (`~/.pi/agent/polyforge`); none: nothing is published and changes are refused. `pf`: the
 * station's pf, whose Host config holds the default chain; `catalog`: Pi's model catalog (named connections).
 */
export function createSubagentSettings({ state, dataRoot, pf, cwd, catalog, claudeCatalog }: {
  state: string; dataRoot?: string; pf?: Pf; cwd: string; catalog: () => Promise<Catalog | null>;
  /** Claude Code's model catalog, read only when its subagent model (or a type's) is the host default chain. */
  claudeCatalog?: () => Promise<Catalog | null>;
}) {
  const path = join(state, fileName);
  let writing: Promise<unknown> = Promise.resolve();

  /** The default chain, and Pi's catalog only when that chain is chosen (a catalog read starts a Pi probe); likewise Claude's. */
  async function context(choice: PiModelChoice, claude?: Data, types?: TypesListing) {
    const piTypes = types ? typesNameDefault(types, 'pi') : false;
    const claudeTypes = types ? typesNameDefault(types, 'claude') : false;
    const [chain, models, claudeModels] = await Promise.all([readDefaultChain(pf, cwd), choice === 'parent' && !piTypes ? null : catalog().catch(() => null),
      (needsClaudeCatalog(claude) || claudeTypes) && claudeCatalog ? claudeCatalog().catch(() => null) : null]);
    return { chain, models, claudeModels };
  }

  /**
   * Writes Pi's effective values where the extension reads them, unless the file already says so. With nothing saved
   * and no copy there, the defaults apply already and nothing is written under HOME. Throws what the write throws.
   */
  function publish(rows: Stored['rows'], effective: Effective, force = false, typeModel?: SubagentModel | null): void {
    if (!dataRoot) return;
    const file = subagentSettingsFile(dataRoot);
    const values = piValues(rows.pi);
    // SA3: the default chain's Pi model when a custom type names it (null: none usable; the extension falls back and says so).
    const chain = typeModel === undefined ? {} : { default: typeModel };
    const text = `${JSON.stringify({ subagents: { enabled: values.enabled, limit: values.limit, model: publishedModel(effective), ...chain } })}\n`;
    const present = existsSync(file);
    if (!force && !present && !Object.keys(rows.pi ?? {}).length && typeModel === undefined) return;
    if (present) {
      try { if (readFileSync(file, 'utf8') === text) return; } catch { /* rewritten below */ }
    }
    mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
    writeFileAtomic(file, text);
  }

  function snapshot(rows: Stored['rows'], chain: string[] | undefined, effective: Effective,
    claudeEffective: ReturnType<typeof resolveClaudeModel>, types: ReturnType<typeof typesSnapshot>) {
    const values = piValues(rows.pi);
    return {
      ...(dataRoot ? {} : { issue: unsupported }),
      harnesses: {
        pi: {
          enabled: values.enabled,
          limit: { value: values.limit, ...SUBAGENT_LIMIT },
          model: {
            value: values.model,
            options: [{ value: 'parent', label: '跟随父会话' }, defaultChainOption(chain)],
            effective,
            ...(chain ? {} : { chainIssue }),
          },
        },
        claude: claudeSnapshot(rows.claude, chain, claudeEffective),
      },
      types,
    };
  }

  /**
   * Publishes everything the extension and Claude starts read, from `rows` and the types on disk; the snapshot.
   * `force`: write Pi's (or Claude's) file even with nothing saved. Throws what a write throws.
   */
  async function resolveAndPublish(rows: Stored['rows'], force: { pi?: boolean; claude?: boolean }, verify?: () => void) {
    const types = readTypes(dataRoot);
    const { chain, models, claudeModels } = await context(piValues(rows.pi).model, rows.claude, types);
    verify?.();
    const effective = resolvePiModel(piValues(rows.pi).model, chain, models);
    const claudeEffective = resolveClaudeModel(claudeValues(rows.claude).model, chain, claudeModels);
    const piType = typesNameDefault(types, 'pi') ? publishedModel(resolvePiModel('default', chain, models)) : undefined;
    const claudeChain = () => resolveClaudeModel('default', chain, claudeModels);
    const publishAll = () => {
      publish(rows, effective, force.pi, piType);
      if (dataRoot) {
        publishClaude(dataRoot, rows.claude, claudeEffective, force.claude);
        publishClaudeAgents(dataRoot, compileClaudeAgents(types, claudeChain));
      }
    };
    return { chain, effective, claudeEffective, publishAll, types: typesSnapshot(types, piType ?? null, claudeChain) };
  }

  /** Reads, resolves and republishes; the snapshot the page shows. */
  async function current() {
    const { rows } = load(path);
    const { chain, effective, claudeEffective, publishAll, types } = await resolveAndPublish(rows, {});
    try {
      publishAll();
    } catch (error) { process.stderr.write(`Could not publish the subagent settings to ${dataRoot}: ${errorText(error)}\n`); }
    return snapshot(rows, chain, effective, claudeEffective, types);
  }

  return {
    async read(verify: () => void) {
      verify();
      const result = await current();
      verify();
      return result;
    },
    /** At start and after the host default chain changed: republishes; failures go to stderr. */
    refresh(): Promise<void> {
      const done = writing.then(() => {
        // Nothing saved and nothing published: the defaults apply already; no pf or Pi is asked.
        const { rows } = load(path);
        if (!dataRoot || (!Object.keys(rows.pi ?? {}).length && !existsSync(subagentSettingsFile(dataRoot)) &&
          !claudePublished(dataRoot, rows.claude) && !readTypes(dataRoot).files.length)) return;
        return current();
      }).then(() => {}, error => {
        process.stderr.write(`Could not refresh the subagent settings: ${errorText(error)}\n`);
      });
      writing = done;
      return done;
    },
    async write(input: Record<string, unknown>, verify: () => void) {
      const { harness, field, value } = input;
      if (Object.keys(input).length !== 3 || !isHarness(harness) || typeof field !== 'string' || !Object.hasOwn(FIELDS[harness], field) ||
          typeof value !== 'string' || value.length > 64) throw new HttpError(400, '子代理设置请求无效。');
      const parsed = FIELDS[harness][field].parse(value);
      if (parsed === undefined) throw new HttpError(400, refusals[`${harness}.${field}`] ?? '子代理设置请求无效。');
      verify();
      if (!dataRoot) throw new HttpError(409, unsupported);
      const result = writing.then(async () => {
        const { rows, damaged } = load(path);
        const next: Stored['rows'] = { ...rows, [harness]: { ...rows[harness], [field]: parsed } };
        const { chain, effective, claudeEffective, publishAll, types } = await resolveAndPublish(next, { pi: harness === 'pi', claude: harness === 'claude' }, verify);
        // Published first: a setting the extension (or a Claude start) cannot read is not reported as saved.
        try {
          publishAll();
        } catch { throw new HttpError(503, saveFailure); }
        try {
          if (damaged) moveAside(path);
          writeFileAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
        } catch { throw new HttpError(503, saveFailure); }
        return { ...snapshot(next, chain, effective, claudeEffective, types), saved: { harness, field, value } };
      });
      writing = result.catch(() => undefined);
      return result;
    },
    /** SA3: saves or deletes a custom type (subagent-types.ts `writeType`), then republishes; the snapshot. */
    async writeType(input: Record<string, unknown>, verify: () => void) {
      verify();
      if (!dataRoot) throw new HttpError(409, unsupported);
      const result = writing.then(async () => {
        verify();
        let done: ReturnType<typeof writeType>;
        try {
          done = writeType(dataRoot, input);
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(503, '无法保存自定义类型。');
        }
        const { rows } = load(path);
        const { chain, effective, claudeEffective, publishAll, types } = await resolveAndPublish(rows, {});
        try { publishAll(); } catch { throw new HttpError(503, '自定义类型已写入，但无法发布给 Harness，请重新打开此页。'); }
        return { ...snapshot(rows, chain, effective, claudeEffective, types), ...done };
      });
      writing = result.catch(() => undefined);
      return result;
    },
  };
}
