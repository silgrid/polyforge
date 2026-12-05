import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { claudeAgentsFile } from './adapters/claude-subagents.ts';
import type { ClaudeEffective } from './claude-subagent-settings.ts';
import { HttpError, record } from './http.ts';
import type { Data } from './http.ts';
import { AGENTS_DIR, PI_AGENT_TOOLS, PI_THINKING_LEVELS, RESERVED_TYPE_NAMES, listAgentFiles, parseAgentFile, serializeAgent, validateAgent }
  from './pi-extensions/subagents/agent-files.ts';
import type { AgentFile, AgentInput, AgentType } from './pi-extensions/subagents/agent-files.ts';
import { BUILTIN_PROFILES } from './pi-extensions/subagents/profiles.ts';
import type { SubagentModel } from './pi-extensions/subagents/settings.ts';
import { writeFileAtomic } from './state-file.ts';

/**
 * 设置 → Harness → 子代理 → 自定义类型: the custom subagent types both harnesses share, one Markdown file each in
 * `<data root>/agents/` (format and validation: pi-extensions/subagents/agent-files.ts, PROTOCOL.md §10).
 *
 * - Pi reads the directory itself on every Agent call; the host publishes what Pi cannot resolve alone, the capability
 *   tiers the types name (`settings.json` `subagents.tiers`, subagent-settings.ts).
 * - Claude Code gets them compiled into `<data root>/claude-agents.json`, the `--agents` file of every native Claude
 *   start (adapters/claude-subagents.ts): `{"<name>": {description, prompt, tools, model?, isolation?}}`, only the types
 *   with `claude-tools`; `model: parent` → `inherit`, a tier → its first usable Claude model (none: `inherit`).
 *   No Claude type: the file is removed.
 * Both are rewritten whenever the settings are published: at start, on every read of the settings route, after a
 * type or a tier was saved.
 */

const PIECE = { pi: 'Pi', claude: 'Claude Code' } as const;

export interface TypesListing { dir: string; files: AgentFile[]; truncated: boolean }

export function readTypes(dataRoot: string | undefined): TypesListing {
  if (!dataRoot) return { dir: '', files: [], truncated: false };
  return listAgentFiles(dataRoot);
}

/** The tiers the valid types name for `harness` (a harness-specific model wins over `model`). */
export function typeTiers(listing: TypesListing, harness: 'pi' | 'claude'): string[] {
  const tiers = new Set<string>();
  for (const { type } of listing.files) {
    if (!type || !type.model.startsWith('tier:')) continue;
    if (harness === 'pi' ? type.piTools && !type.piModel : type.claudeTools && !type.claudeModel) tiers.add(type.model.slice(5));
  }
  return [...tiers].sort();
}

export type ClaudeAgent = { description: string; prompt: string; tools: string[]; model?: string; isolation?: 'worktree' };

/** Claude Code's `--agents` value for the valid types with `claude-tools`. */
export function compileClaudeAgents(listing: TypesListing, resolve: (tier: string) => ClaudeEffective): Record<string, ClaudeAgent> {
  const agents: Record<string, ClaudeAgent> = {};
  for (const { type } of listing.files) {
    if (!type?.claudeTools) continue;
    let model: string | undefined = type.claudeModel;
    if (!model && type.model === 'parent') model = 'inherit';
    if (!model && type.model.startsWith('tier:')) {
      const effective = resolve(type.model.slice(5));
      model = effective.kind === 'tier' ? effective.model : 'inherit';
    }
    agents[type.name] = { description: type.description, prompt: type.prompt, tools: type.claudeTools,
      ...(model ? { model } : {}), ...(type.isolation ? { isolation: type.isolation } : {}) };
  }
  return agents;
}

/** Writes (or, with no Claude type, removes) `<data root>/claude-agents.json`; throws what the write throws. */
export function publishClaudeAgents(dataRoot: string, agents: Record<string, ClaudeAgent>): void {
  const file = claudeAgentsFile(dataRoot);
  if (!Object.keys(agents).length) {
    rmSync(file, { force: true });
    return;
  }
  const text = `${JSON.stringify(agents)}\n`;
  try { if (readFileSync(file, 'utf8') === text) return; } catch { /* written below */ }
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  writeFileAtomic(file, text);
}

/** How a type's model reads in the page for one harness. */
function modelSummary(type: AgentType, harness: 'pi' | 'claude', pi: Record<string, SubagentModel | null>,
  claude: (tier: string) => ClaudeEffective): string {
  const own = harness === 'pi' ? type.piModel : type.claudeModel;
  if (own) return own;
  if (type.model === 'parent') return '父会话的模型';
  if (type.model === 'inherit') return '跟随「子代理模型」设置';
  const tier = type.model.slice(5);
  if (harness === 'pi') {
    const resolved = pi[tier];
    return resolved ? `能力档 ${tier} → ${resolved.model}` : `能力档 ${tier}：没有可用的 Pi 模型，沿用父会话的模型`;
  }
  const effective = claude(tier);
  return effective.kind === 'tier' ? `能力档 ${tier} → ${effective.label}` : `能力档 ${tier}：没有可用的 Claude Code 模型，沿用父会话的模型`;
}

/** The `types` part of the settings snapshot. */
export function typesSnapshot(listing: TypesListing, pi: Record<string, SubagentModel | null>, claude: (tier: string) => ClaudeEffective) {
  return {
    dir: listing.dir,
    truncated: listing.truncated,
    tools: { pi: [...PI_AGENT_TOOLS], claude: ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob', 'WebFetch', 'WebSearch'] },
    thinking: [...PI_THINKING_LEVELS],
    builtins: [...BUILTIN_PROFILES.values()].map(profile => ({ name: profile.name, description: profile.description })),
    reserved: [...RESERVED_TYPE_NAMES],
    items: listing.files.map(entry => ({
      file: join(listing.dir, entry.file),
      name: entry.name,
      valid: !!entry.type,
      errors: entry.errors,
      fields: entry.fields,
      ...(entry.type ? {
        harnesses: Object.fromEntries((['pi', 'claude'] as const)
          .filter(harness => harness === 'pi' ? entry.type!.piTools : entry.type!.claudeTools)
          .map(harness => [harness, { label: PIECE[harness], model: modelSummary(entry.type!, harness, pi, claude) }])),
      } : {}),
    })),
  };
}

const namePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Saves a type from the page: `{action:'save', type:{…}, previous?}` (previous: the name it had, for a rename) or
 * `{action:'delete', name}`. Field errors are a 400 with `fields` (field → message); an existing other type of that
 * name is a 409.
 */
export function writeType(dataRoot: string, input: Data): { saved?: string; deleted?: string } {
  const dir = join(dataRoot, AGENTS_DIR);
  if (input.action === 'delete') {
    if (Object.keys(input).length !== 2 || typeof input.name !== 'string' || !namePattern.test(input.name)) {
      throw new HttpError(400, '要删除的类型名无效。');
    }
    const file = join(dir, `${input.name}.md`);
    if (!existsSync(file)) throw new HttpError(404, `类型 ${input.name} 不存在。`);
    rmSync(file);
    return { deleted: input.name };
  }
  const raw = record(input.type);
  const previous = input.previous;
  if (input.action !== 'save' || !raw || (previous !== undefined && (typeof previous !== 'string' || !namePattern.test(previous))) ||
      Object.keys(input).some(key => !['action', 'type', 'previous'].includes(key))) {
    throw new HttpError(400, '自定义类型请求无效。');
  }
  const allowed = ['name', 'description', 'prompt', 'model', 'piTools', 'claudeTools', 'piModel', 'piThinking', 'claudeModel', 'isolation'];
  if (Object.keys(raw).some(key => !allowed.includes(key))) throw new HttpError(400, '自定义类型请求无效。');
  const checked = validateAgent(raw as AgentInput);
  if (!checked.type) {
    throw new HttpError(400, Object.values(checked.errors)[0] ?? '自定义类型无效。', { fields: checked.errors as Data });
  }
  const type = checked.type;
  const file = join(dir, `${type.name}.md`);
  const renamed = previous !== undefined && previous !== type.name;
  if ((previous === undefined || renamed) && existsSync(file)) throw new HttpError(409, `已经有名为 ${type.name} 的类型。`);
  // The unknown keys of the file it replaces are kept as written.
  let extra = '';
  const old = join(dir, `${previous ?? type.name}.md`);
  if (previous !== undefined) {
    try { extra = parseAgentFile(`${previous}.md`, readFileSync(old, 'utf8')).extra; } catch { /* a new file */ }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileAtomic(file, serializeAgent(type, extra));
  if (renamed) rmSync(old, { force: true });
  return { saved: type.name };
}
