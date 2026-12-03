import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Custom subagent types: one Markdown file per type in `<data root>/agents/` (`~/.pi/agent/polyforge/agents/*.md`),
 * shared by Pi (this extension) and Claude Code (the host compiles the Claude part into `--agents`). The directory is
 * Polyforge's own: never `~/.pi/agent/agents/` (pi-web and Pi's example extension) nor `~/.claude/agents/`. The format
 * is PROTOCOL.md §10; this module is the one parser and validator, imported by the extension and by the host
 * (subagent-types.ts), so the page and the runtime cannot disagree on what a file means.
 *
 * ```md
 * ---
 * name: reviewer
 * description: Reviews a change for bugs and missing tests
 * model: tier:strong
 * pi-tools: read, grep, find, ls
 * claude-tools: Read, Grep, Glob
 * ---
 * The system prompt.
 * ```
 *
 * The frontmatter is a small YAML subset: `key: value` lines with plain, 'single' or "double" quoted scalars, `[a, b]`
 * flow lists, `- item` block lists and `|` / `>` block scalars; `#` comment lines. Keys this version does not know are
 * kept as they are written when the page saves the file (so a file can carry keys of a newer version or other tools).
 */

export const AGENTS_DIR = 'agents';
/** Pi's built-in tools a type may list; extension tools (Agent, steer_subagent, …) never: no nested agents. */
export const PI_AGENT_TOOLS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'] as const;
/** Claude tools that start or drive subagents: refused in `claude-tools` (a subagent never starts agents). */
const CLAUDE_AGENT_TOOLS = new Set(['agent', 'task', 'workflow', 'sendmessage']);
/** Built-in type names of both harnesses (Pi: general-purpose, explore; Claude: also Plan, claude, statusline-setup). */
export const RESERVED_TYPE_NAMES = ['general-purpose', 'explore', 'plan', 'claude', 'statusline-setup'] as const;
export const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export const AGENT_FILE_MAX_BYTES = 64 * 1024;
export const AGENT_FILES_MAX = 100;
export const DESCRIPTION_MAX_CHARS = 1024;
export const PROMPT_MAX_BYTES = 32 * 1024;

const namePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const tierPattern = /^[a-z][a-z0-9-]{0,39}$/;
const piModelPattern = /^[^\s\0-][^\s\0]{0,255}$/;
const claudeModelPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]{0,199}$/;
const claudeToolPattern = /^(?:[A-Za-z][A-Za-z0-9_]{0,63}|mcp__[A-Za-z0-9_-]{1,64}(?:__[A-Za-z0-9_-]{1,64})?)$/;
const keyPattern = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export type ModelChoice = 'inherit' | 'parent' | `tier:${string}`;

export interface AgentType {
  name: string;
  description: string;
  /** The body: the subagent's system prompt. */
  prompt: string;
  /** Both harnesses: `inherit` (the 子代理模型 setting), `parent` (the parent session's model) or a capability tier. */
  model: ModelChoice;
  /** Pi's allowlist; null: the type is not offered to Pi. */
  piTools: string[] | null;
  /** Claude Code's allowlist; null: the type is not offered to Claude Code. */
  claudeTools: string[] | null;
  /** Pi only, wins over `model`: `provider/id` (or a bare id). */
  piModel?: string;
  piThinking?: string;
  /** Claude only, wins over `model`: an alias or model id. */
  claudeModel?: string;
  /**
   * `worktree`: the subagent runs in a git worktree — Claude Code natively; Pi by default for this type (SA4: an
   * explicit `Agent{isolation}` wins, `"none"` opts out; PROTOCOL.md §11.1).
   */
  isolation?: 'worktree';
}

/** The keys this version reads, in the order a saved file writes them. */
export const KNOWN_KEYS = ['name', 'description', 'model', 'pi-tools', 'pi-model', 'pi-thinking', 'claude-tools', 'claude-model', 'isolation'] as const;

export interface AgentFile {
  /** The file name (`<name>.md`). */
  file: string;
  /** The type name: the frontmatter's, else the file name without `.md`. */
  name: string;
  /** The valid type; absent when `errors` is not empty. */
  type?: AgentType;
  /** Why the file is not a usable type, one sentence each (Chinese, shown in the page and to the model). */
  errors: string[];
  /** What could be read, for editing an invalid file in the page. */
  fields: Partial<AgentType>;
  /** The unknown keys' lines as written, kept by a save. */
  extra: string;
}

type Raw = { key: string; line: number; inline: string; block: string[] };

class FrontmatterError extends Error {}

function unquote(text: string, line: number): string {
  const value = text.trim();
  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) throw new FrontmatterError(`第 ${line} 行：双引号没有闭合。`);
    try { return JSON.parse(value) as string; } catch { throw new FrontmatterError(`第 ${line} 行：双引号字符串无法解析。`); }
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) throw new FrontmatterError(`第 ${line} 行：单引号没有闭合。`);
    return value.slice(1, -1).replaceAll("''", "'");
  }
  // A plain scalar ends before ` #`.
  const comment = value.search(/\s#/);
  return (comment === -1 ? value : value.slice(0, comment)).trim();
}

function splitFlow(body: string, line: number): string[] {
  const items: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (const char of body) {
    if (quote) {
      current += char;
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === ',') {
      items.push(current);
      current = '';
    } else current += char;
  }
  if (quote) throw new FrontmatterError(`第 ${line} 行：引号没有闭合。`);
  items.push(current);
  return items.map(item => unquote(item, line)).filter(item => item !== '');
}

function blockScalar(raw: Raw): string {
  const indents = raw.block.filter(text => text.trim()).map(text => /^ */.exec(text)![0].length);
  const indent = indents.length ? Math.min(...indents) : 0;
  const lines = raw.block.map(text => text.slice(indent).replace(/\s+$/, ''));
  while (lines.length && !lines.at(-1)) lines.pop();
  if (raw.inline.startsWith('|')) return lines.join('\n');
  return lines.join('\n').replace(/([^\n])\n(?=[^\n])/g, '$1 ');
}

/** A value: a string, or a list of strings. */
function value(raw: Raw): string | string[] {
  const inline = raw.inline.trim();
  if (/^[|>][-+]?$/.test(inline)) return blockScalar(raw);
  if (raw.block.some(text => text.trim())) {
    if (inline) throw new FrontmatterError(`第 ${raw.line} 行：${raw.key} 的值后面还有缩进行。`);
    return raw.block.filter(text => text.trim()).map(text => {
      const item = /^\s+-\s+(.*)$/.exec(text) ?? /^-\s+(.*)$/.exec(text);
      if (!item) throw new FrontmatterError(`第 ${raw.line} 行：${raw.key} 只支持「- 项」形式的列表。`);
      return unquote(item[1], raw.line);
    });
  }
  if (inline.startsWith('[')) {
    if (!inline.endsWith(']')) throw new FrontmatterError(`第 ${raw.line} 行：列表的方括号没有闭合。`);
    return splitFlow(inline.slice(1, -1), raw.line);
  }
  if (inline.startsWith('{')) throw new FrontmatterError(`第 ${raw.line} 行：${raw.key} 不支持对象写法。`);
  return unquote(inline, raw.line);
}

/** Splits `text` into the frontmatter's raw keys and the body. */
function split(text: string): { raws: Raw[]; body: string } {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  if (lines[0]?.trim() !== '---') throw new FrontmatterError('文件须以 --- 开头的 frontmatter 起始。');
  const end = lines.findIndex((line, index) => index > 0 && (line.trim() === '---' || line.trim() === '...'));
  if (end === -1) throw new FrontmatterError('frontmatter 没有以 --- 结束。');
  const raws: Raw[] = [];
  for (let index = 1; index < end; index += 1) {
    const line = lines[index];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^[\s-]/.test(line)) {
      const last = raws.at(-1);
      if (!last) throw new FrontmatterError(`第 ${index + 1} 行：缩进行前没有键。`);
      last.block.push(line);
      continue;
    }
    const colon = line.indexOf(':');
    const key = colon === -1 ? '' : line.slice(0, colon).trim();
    if (!keyPattern.test(key)) throw new FrontmatterError(`第 ${index + 1} 行：不是「键: 值」。`);
    if (raws.some(raw => raw.key === key)) throw new FrontmatterError(`第 ${index + 1} 行：${key} 重复出现。`);
    raws.push({ key, line: index + 1, inline: line.slice(colon + 1), block: [] });
  }
  return { raws, body: lines.slice(end + 1).join('\n').trim() };
}

function rawText(raw: Raw): string {
  return [`${raw.key}:${raw.inline}`, ...raw.block].join('\n');
}

/** The values a type is made of, as read from a file or sent by the page; each check adds one error. */
export interface AgentInput {
  name?: unknown;
  description?: unknown;
  prompt?: unknown;
  model?: unknown;
  piTools?: unknown;
  claudeTools?: unknown;
  piModel?: unknown;
  piThinking?: unknown;
  claudeModel?: unknown;
  isolation?: unknown;
}

/** Field → error, for the page; `type` when there is none. */
export function validateAgent(input: AgentInput): { type?: AgentType; errors: Partial<Record<keyof AgentInput, string>>; fields: Partial<AgentType> } {
  const errors: Partial<Record<keyof AgentInput, string>> = {};
  const fields: Partial<AgentType> = {};
  const text = (key: keyof AgentInput): string | undefined => {
    const item = input[key];
    if (item === undefined || item === null || item === '') return undefined;
    if (typeof item !== 'string') {
      errors[key] = `${key} 须为文本。`;
      return undefined;
    }
    return item.trim() || undefined;
  };
  const list = (key: 'piTools' | 'claudeTools'): string[] | null | undefined => {
    const item = input[key];
    if (item === undefined || item === null) return null;
    const items = typeof item === 'string' ? item.split(',') : Array.isArray(item) ? item : undefined;
    if (!items || items.some(entry => typeof entry !== 'string')) {
      errors[key] = '工具须为逗号分隔的工具名或列表。';
      return undefined;
    }
    return [...new Set((items as string[]).map(entry => entry.trim()).filter(Boolean))];
  };

  const name = text('name');
  if (!name) errors.name = '缺少 name（类型名）。';
  else if (!namePattern.test(name)) errors.name = 'name 只能用小写字母、数字和连字符（以字母或数字开头，最多 64 个字符）。';
  else if ((RESERVED_TYPE_NAMES as readonly string[]).includes(name)) errors.name = `name「${name}」是内置类型，不能覆盖；请换一个名字。`;
  if (name) fields.name = name;

  const description = text('description')?.replace(/\s+/g, ' ');
  if (!description) errors.description = '缺少 description（何时使用这个类型）。';
  else if (description.length > DESCRIPTION_MAX_CHARS) errors.description = `description 最多 ${DESCRIPTION_MAX_CHARS} 个字符。`;
  if (description) fields.description = description;

  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  if (input.prompt !== undefined && typeof input.prompt !== 'string') errors.prompt = '系统提示词须为文本。';
  else if (!prompt) errors.prompt = '系统提示词（frontmatter 之后的正文）不能为空。';
  else if (Buffer.byteLength(prompt) > PROMPT_MAX_BYTES) errors.prompt = `系统提示词最多 ${PROMPT_MAX_BYTES / 1024} KiB。`;
  if (prompt) fields.prompt = prompt;

  const model = text('model') ?? 'inherit';
  if (model === 'inherit' || model === 'parent' || (model.startsWith('tier:') && tierPattern.test(model.slice(5)))) fields.model = model as ModelChoice;
  else errors.model = `model「${model}」无效：可省略（跟随「子代理模型」设置）或写 inherit、parent、tier:<能力档>；具体模型写在 pi-model / claude-model。`;

  const piTools = list('piTools');
  if (piTools !== undefined && piTools !== null) {
    const mapped = piTools.map(tool => tool.toLowerCase());
    const unknown = piTools.filter((_, index) => !(PI_AGENT_TOOLS as readonly string[]).includes(mapped[index]));
    if (!piTools.length) errors.piTools = 'pi-tools 至少列一个工具；不给 Pi 用就删掉这个键。';
    else if (unknown.length) {
      errors.piTools = `pi-tools 里有不允许的工具：${unknown.join(', ')}。只能用 ${PI_AGENT_TOOLS.join(', ')}（子代理不能再派子代理）。`;
    }
    fields.piTools = [...new Set(mapped)];
  } else if (piTools === null) fields.piTools = null;

  const claudeTools = list('claudeTools');
  if (claudeTools !== undefined && claudeTools !== null) {
    const nested = claudeTools.filter(tool => CLAUDE_AGENT_TOOLS.has(tool.toLowerCase()));
    const bad = claudeTools.filter(tool => !claudeToolPattern.test(tool));
    if (!claudeTools.length) errors.claudeTools = 'claude-tools 至少列一个工具；不给 Claude Code 用就删掉这个键。';
    else if (nested.length) errors.claudeTools = `claude-tools 不能包含 ${nested.join(', ')}（子代理不能再派子代理）。`;
    else if (bad.length) errors.claudeTools = `claude-tools 里有无效的工具名：${bad.join(', ')}。`;
    fields.claudeTools = claudeTools;
  } else if (claudeTools === null) fields.claudeTools = null;
  if (piTools === null && claudeTools === null && !errors.piTools && !errors.claudeTools) {
    errors.piTools = '至少要有 pi-tools 或 claude-tools 之一：缺哪个，那个 Harness 就不能用这个类型。';
  }

  const piModel = text('piModel');
  if (piModel && !piModelPattern.test(piModel)) errors.piModel = `pi-model「${piModel}」无效：写 provider/模型 ID。`;
  else if (piModel) fields.piModel = piModel;
  const piThinking = text('piThinking');
  if (piThinking && !(PI_THINKING_LEVELS as readonly string[]).includes(piThinking)) errors.piThinking = `pi-thinking 只能是 ${PI_THINKING_LEVELS.join(', ')}。`;
  else if (piThinking) fields.piThinking = piThinking;
  const claudeModel = text('claudeModel');
  if (claudeModel && !claudeModelPattern.test(claudeModel)) errors.claudeModel = `claude-model「${claudeModel}」无效。`;
  else if (claudeModel) fields.claudeModel = claudeModel;
  const isolation = text('isolation');
  if (isolation && isolation !== 'worktree') errors.isolation = 'isolation 只能是 worktree（或省略）。';
  else if (isolation) fields.isolation = 'worktree';

  if (Object.keys(errors).length) return { errors, fields };
  return {
    errors,
    fields,
    type: {
      name: name!, description: description!, prompt, model: fields.model!, piTools: fields.piTools ?? null, claudeTools: fields.claudeTools ?? null,
      ...(piModel ? { piModel } : {}), ...(piThinking ? { piThinking } : {}), ...(claudeModel ? { claudeModel } : {}),
      ...(isolation ? { isolation: 'worktree' as const } : {}),
    },
  };
}

const keyOf: Record<string, keyof AgentInput> = {
  name: 'name', description: 'description', model: 'model', 'pi-tools': 'piTools', 'pi-model': 'piModel', 'pi-thinking': 'piThinking',
  'claude-tools': 'claudeTools', 'claude-model': 'claudeModel', isolation: 'isolation',
};

/** Parses one file; never throws. */
export function parseAgentFile(file: string, text: string): AgentFile {
  const stem = file.replace(/\.md$/, '');
  let parsed: { raws: Raw[]; body: string };
  try {
    parsed = split(text);
  } catch (error) {
    return { file, name: stem, errors: [error instanceof Error ? error.message : String(error)], fields: {}, extra: '' };
  }
  const input: AgentInput = { prompt: parsed.body };
  const errors: string[] = [];
  const extra: string[] = [];
  for (const raw of parsed.raws) {
    const key = keyOf[raw.key];
    if (!key) {
      extra.push(rawText(raw));
      continue;
    }
    try {
      input[key] = value(raw);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (input.piTools === undefined && input.claudeTools === undefined && parsed.raws.some(raw => raw.key === 'tools')) {
    errors.push('tools 两个 Harness 的工具名不同：请改用 pi-tools 和/或 claude-tools。');
  }
  const checked = validateAgent(input);
  errors.push(...Object.values(checked.errors) as string[]);
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : stem;
  if (!checked.errors.name && name !== stem) errors.push(`name「${name}」须与文件名一致（${name}.md）。`);
  return {
    file, name, errors, fields: checked.fields, extra: extra.join('\n'),
    ...(errors.length ? {} : { type: checked.type }),
  };
}

/** Every `*.md` in `<root>/agents/`, by file name; an unreadable or oversized file is an entry with its error. */
export function listAgentFiles(root: string): { dir: string; files: AgentFile[]; truncated: boolean } {
  const dir = join(root, AGENTS_DIR);
  let names: string[];
  try {
    names = readdirSync(dir).filter(name => name.endsWith('.md') && !name.startsWith('.')).sort();
  } catch {
    return { dir, files: [], truncated: false };
  }
  const files = names.slice(0, AGENT_FILES_MAX).map((file): AgentFile => {
    const stem = file.replace(/\.md$/, '');
    const fail = (error: string): AgentFile => ({ file, name: stem, errors: [error], fields: {}, extra: '' });
    try {
      const stat = lstatSync(join(dir, file));
      if (!stat.isFile()) return fail('不是普通文件（不跟随符号链接）。');
      if (stat.size > AGENT_FILE_MAX_BYTES) return fail(`文件超过 ${AGENT_FILE_MAX_BYTES / 1024} KiB。`);
      return parseAgentFile(file, readFileSync(join(dir, file), 'utf8'));
    } catch (error) {
      return fail(`无法读取：${error instanceof Error ? error.message : String(error)}`);
    }
  });
  return { dir, files, truncated: names.length > AGENT_FILES_MAX };
}

const plainSafe = /^[A-Za-z0-9][A-Za-z0-9 ._/:@,()\-[\]]*$/;

function scalar(text: string): string {
  return plainSafe.test(text) && !/[:,[\]]\s|\s$|^(?:true|false|null|yes|no|on|off|~)$/i.test(text) && !text.includes(': ') ? text : JSON.stringify(text);
}

/** The file for `type`; `extra` (the unknown keys of the file it replaces) goes after the known keys. */
export function serializeAgent(type: AgentType, extra = ''): string {
  const lines = ['---', `name: ${type.name}`, `description: ${scalar(type.description)}`];
  if (type.model !== 'inherit') lines.push(`model: ${type.model}`);
  if (type.piTools) lines.push(`pi-tools: ${type.piTools.join(', ')}`);
  if (type.piModel) lines.push(`pi-model: ${scalar(type.piModel)}`);
  if (type.piThinking) lines.push(`pi-thinking: ${type.piThinking}`);
  if (type.claudeTools) lines.push(`claude-tools: ${type.claudeTools.join(', ')}`);
  if (type.claudeModel) lines.push(`claude-model: ${scalar(type.claudeModel)}`);
  if (type.isolation) lines.push(`isolation: ${type.isolation}`);
  if (extra.trim()) lines.push(extra.replace(/\s+$/, ''));
  lines.push('---', '', type.prompt, '');
  return lines.join('\n');
}
