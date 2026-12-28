import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { claudeAgentsFile } from './adapters/claude-subagents.ts';
import type { ClaudeEffective } from '@polyforge/settings/host';
import { object as record } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import type { Data } from './errors.ts';
import { AGENTS_DIR, PI_AGENT_TOOLS, PI_THINKING_LEVELS, RESERVED_TYPE_NAMES, listAgentFiles, namePattern, parseAgentFile, serializeAgent, validateAgent }
  from './pi-extensions/subagents/agent-files.ts';
import type { AgentFile, AgentInput, AgentType } from './pi-extensions/subagents/agent-files.ts';
import { BUILTIN_PROFILES } from './pi-extensions/subagents/profiles.ts';
import type { SubagentModel } from './pi-extensions/subagents/settings.ts';
import { writeFileAtomic } from '@polyforge/settings';

const PIECE = { pi: 'Pi', claude: 'Claude Code' } as const;

const PI_BUILTIN_USES: Record<string, string> = {
  'general-purpose': '通用：读写文件、跑命令，做多步的活',
  explore: '只读：在代码里找东西，回一份摘要',
};
const CLAUDE_BUILTINS = [
  { name: 'general-purpose', description: '通用：查资料、找代码，做多步的活' },
  { name: 'Explore', description: '只读：快速找到代码在哪里' },
  { name: 'Plan', description: '想实现方案：列步骤、关键文件和取舍' },
  { name: 'claude', description: '没有更合适的类型时用它' },
  { name: 'statusline-setup', description: '设置 Claude Code 的状态栏' },
];

export interface TypesListing { dir: string; files: AgentFile[]; truncated: boolean }

export function readTypes(dataRoot: string): TypesListing {
  return listAgentFiles(dataRoot);
}

export function typesNameDefault(listing: TypesListing, harness: 'pi' | 'claude'): boolean {
  return listing.files.some(({ type }) => type?.model === 'default' &&
    (harness === 'pi' ? type.piTools && !type.piModel : type.claudeTools && !type.claudeModel));
}

export type ClaudeAgent = { description: string; prompt: string; tools: string[]; model?: string; isolation?: 'worktree' };

export function compileClaudeAgents(listing: TypesListing, chain: () => ClaudeEffective): Record<string, ClaudeAgent> {
  const agents: Record<string, ClaudeAgent> = {};
  for (const { type } of listing.files) {
    if (!type?.claudeTools) continue;
    let model: string | undefined = type.claudeModel;
    if (!model && type.model === 'parent') model = 'inherit';
    if (!model && type.model === 'default') {
      const effective = chain();
      model = effective.kind === 'chain' ? effective.model : 'inherit';
    }
    agents[type.name] = { description: type.description, prompt: type.prompt, tools: type.claudeTools,
      ...(model ? { model } : {}), ...(type.isolation ? { isolation: type.isolation } : {}) };
  }
  return agents;
}

export function publishClaudeAgents(dataRoot: string, agents: Record<string, ClaudeAgent>): void {
  const file = claudeAgentsFile(dataRoot);
  if (!Object.keys(agents).length) {
    rmSync(file, { force: true });
    return;
  }
  const text = `${JSON.stringify(agents)}\n`;
  try { if (readFileSync(file, 'utf8') === text) return; } catch {}
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  writeFileAtomic(file, text);
}

function modelSummary(type: AgentType, harness: 'pi' | 'claude', pi: SubagentModel | null, claude: () => ClaudeEffective): string {
  const own = harness === 'pi' ? type.piModel : type.claudeModel;
  if (own) return own;
  if (type.model === 'parent') return '父会话的模型';
  if (type.model === 'inherit') return '跟随「子代理模型」设置';
  if (harness === 'pi') return pi ? `主机默认回退链 → ${pi.model}` : '主机默认回退链：没有可用的 Pi 模型，沿用父会话的模型';
  const effective = claude();
  return effective.kind === 'chain' ? `主机默认回退链 → ${effective.label}` : '主机默认回退链：没有可用的 Claude Code 模型，沿用父会话的模型';
}

export function typesSnapshot(listing: TypesListing, pi: SubagentModel | null, claude: () => ClaudeEffective) {
  return {
    dir: listing.dir,
    truncated: listing.truncated,
    tools: { pi: [...PI_AGENT_TOOLS], claude: ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob', 'WebFetch', 'WebSearch'] },
    thinking: [...PI_THINKING_LEVELS],
    builtins: { pi: [...BUILTIN_PROFILES.keys()].map(name => ({ name, description: PI_BUILTIN_USES[name] })), claude: CLAUDE_BUILTINS },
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

export function writeType(dataRoot: string, input: Data): { saved?: string; deleted?: string } {
  const dir = join(dataRoot, AGENTS_DIR);
  if (input.action === 'delete') {
    if (Object.keys(input).length !== 2 || typeof input.name !== 'string' || !namePattern.test(input.name)) {
      throw failure(400, '要删除的类型名无效。');
    }
    const file = join(dir, `${input.name}.md`);
    if (!existsSync(file)) throw failure(404, `类型 ${input.name} 不存在。`);
    rmSync(file);
    return { deleted: input.name };
  }
  const raw = record(input.type);
  const previous = input.previous;
  if (input.action !== 'save' || !raw || (previous !== undefined && (typeof previous !== 'string' || !namePattern.test(previous))) ||
      Object.keys(input).some(key => !['action', 'type', 'previous'].includes(key))) {
    throw failure(400, '自定义类型请求无效。');
  }
  const allowed = ['name', 'description', 'prompt', 'model', 'piTools', 'claudeTools', 'piModel', 'piThinking', 'claudeModel', 'isolation'];
  if (Object.keys(raw).some(key => !allowed.includes(key))) throw failure(400, '自定义类型请求无效。');
  const checked = validateAgent(raw as AgentInput);
  if (!checked.type) {
    throw failure(400, Object.values(checked.errors)[0] ?? '自定义类型无效。', { fields: checked.errors as Data });
  }
  const type = checked.type;
  const file = join(dir, `${type.name}.md`);
  const renamed = previous !== undefined && previous !== type.name;
  if ((previous === undefined || renamed) && existsSync(file)) throw failure(409, `已经有名为 ${type.name} 的类型。`);
  let extra = '';
  const old = join(dir, `${previous ?? type.name}.md`);
  if (previous !== undefined) {
    try { extra = parseAgentFile(`${previous}.md`, readFileSync(old, 'utf8')).extra; } catch {}
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileAtomic(file, serializeAgent(type, extra));
  if (renamed) rmSync(old, { force: true });
  return { saved: type.name };
}
