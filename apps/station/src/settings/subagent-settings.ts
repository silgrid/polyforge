import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { isCandidateHarness as isHarness, object as record, type Catalog, type Harness } from '@polyforge/contract';
import type { Pf } from '@polyforge/contract/host';
import { errorText, PfError } from '@polyforge/kernel';
import { readHostConfig } from '@polyforge/hub/host';
import { CLAUDE_SUBAGENT_LIMIT, claudeSubagentsFile, isClaudeModelId, isClaudeSubagentLimit,
  SUBAGENT_LIMIT, isSubagentLimit, subagentSettingsFile, compileClaudeAgents, publishClaudeAgents, readTypes,
  typesNameDefault, typesSnapshot, writeType } from '@polyforge/session/service';
import { chainIssue, defaultChainOption, claudeSubagentSettings, resolvePiModel, publishedModel, loadSubagentSettings,
  saveSubagentSettings, type PiModelChoice, type PiSubagentValues } from '@polyforge/settings/service';
import { writeFileAtomic } from '@polyforge/settings';
import { HttpError, type Data } from '../http.ts';

type Effective = ReturnType<typeof resolvePiModel>;
type Stored = ReturnType<typeof loadSubagentSettings>;
type SubagentModel = NonNullable<ReturnType<typeof publishedModel>>;
type TypesListing = ReturnType<typeof readTypes>;

export const claudeSettings = claudeSubagentSettings({ CLAUDE_SUBAGENT_LIMIT, claudeSubagentsFile, isClaudeModelId, isClaudeSubagentLimit });
const { claudeFields, claudePublished, claudeRefusals, claudeSnapshot, claudeValues, needsClaudeCatalog,
  publishClaude, resolveClaudeModel } = claudeSettings;

const saveFailure = '无法保存主机的子代理设置。';
const unsupported = '当前主机版本不支持修改子代理设置，请先升级主机。';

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

function piValues(row: Data | undefined): PiSubagentValues {
  const field = <T>(name: string, fallback: T): T => FIELDS.pi[name].read(row?.[name]) ? row![name] as T : fallback;
  return { enabled: field('enabled', true), limit: field('limit', SUBAGENT_LIMIT.default), model: field<PiModelChoice>('model', 'parent') };
}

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

/**
 * `dataRoot`: the Pi extensions' data root (`~/.pi/agent/polyforge`); none: nothing is published and changes are refused. `pf`: the
 * station's pf, whose Host config holds the default chain; `catalog`: Pi's model catalog (named connections).
 */
export function createSubagentSettings({ state, dataRoot, pf, cwd, catalog, claudeCatalog }: {
  state: string; dataRoot?: string; pf?: Pf; cwd: string; catalog: () => Promise<Catalog | null>;
  /** Claude Code's model catalog, read only when its subagent model (or a type's) is the host default chain. */
  claudeCatalog?: () => Promise<Catalog | null>;
}) {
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
    // A null default tells the extension to fall back to the parent and say so.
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
    const { rows } = loadSubagentSettings(state);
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
        const { rows } = loadSubagentSettings(state);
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
        const { rows, damaged } = loadSubagentSettings(state);
        const next: Stored['rows'] = { ...rows, [harness]: { ...rows[harness], [field]: parsed } };
        const { chain, effective, claudeEffective, publishAll, types } = await resolveAndPublish(next, { pi: harness === 'pi', claude: harness === 'claude' }, verify);
        // Published first: a setting the extension (or a Claude start) cannot read is not reported as saved.
        try {
          publishAll();
        } catch { throw new HttpError(503, saveFailure); }
        saveSubagentSettings(state, next, damaged);
        return { ...snapshot(next, chain, effective, claudeEffective, types), saved: { harness, field, value } };
      });
      writing = result.catch(() => undefined);
      return result;
    },
    async writeType(input: Record<string, unknown>, verify: () => void) {
      verify();
      if (!dataRoot) throw new PfError('HTTP-409', unsupported);
      const result = writing.then(async () => {
        verify();
        let done: ReturnType<typeof writeType>;
        try {
          done = writeType(dataRoot, input);
        } catch (error) {
          if (error instanceof PfError) throw error;
          throw new HttpError(503, '无法保存自定义类型。');
        }
        const { rows } = loadSubagentSettings(state);
        const { chain, effective, claudeEffective, publishAll, types } = await resolveAndPublish(rows, {});
        try { publishAll(); } catch { throw new HttpError(503, '自定义类型已写入，但无法发布给 Harness，请重新打开此页。'); }
        return { ...snapshot(rows, chain, effective, claudeEffective, types), ...done };
      });
      writing = result.catch(() => undefined);
      return result;
    },
  };
}
