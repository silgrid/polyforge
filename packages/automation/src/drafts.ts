import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  automationAuthoringId, automationDraftDir, EVENT_TOPIC_MAX_LENGTH, isValidEventTopic,
  type Agent, type AutomationDraft, type AutomationSchedule, type AutomationText,
} from '@polyforge/contract';
import { failure, PfError, writeFileAtomic } from '@polyforge/kernel';
import { born, checkedSlug, checkedText, draftNamed, namesIn, parseObject, textIn, unreadable, type Versions } from '@polyforge/session/host';
import { parseSchedule } from './schedule.ts';
import type { automationVersions } from './store.ts';

export const AUTOMATION_DRAFT_RULES = [
  '这是自动化任务编辑会话，当前目录是一个自动化任务的草稿：main.ts 是 TypeScript 脚本全文；automation.json 是名称（name）、说明（note）、执行计划（schedule）、会发出的事件 topic（topics）、单次超时分钟数（timeoutMinutes），新建的还有调用名（slug，小写字母、数字和连字符，保存后不能改）。按 automation-authoring 技能做。',
  '1. 用户在页面的「自动化内容」里看得到这些文件，也会自己改。每次动手前先重新读，只改要改的地方，不要整份重写他改过的。',
  '2. 只改 main.ts 和 automation.json。写不了文件时，请用户在输入框下面把权限换一档。',
  '3. 不要自己运行脚本，请用户在页面上点「试跑」。保存只由用户在页面上点「保存」，你没有保存的办法，不要说已经保存。',
].join('\n');

export const automationAuthoring: Agent = {
  id: automationAuthoringId, builtin: true, name: '编辑自动化', note: '', prompt: AUTOMATION_DRAFT_RULES, public: false,
};

const files = { script: 'main.ts', meta: 'automation.json', base: 'base.json' };

export type AutomationInUse = AutomationText & { version?: string };
type Meta = { name: string; note: string; schedule?: AutomationSchedule; topics: string[]; timeoutMinutes?: number; slug?: string };

function readString(field: string, value: unknown): string {
  if (typeof value !== 'string') throw failure(400, `${field}须为文字。`);
  return value;
}

function checkedLine(field: string, value: unknown, max: number, optional = false): string {
  const text = readString(field, value).trim();
  if ((!optional && !text) || Array.from(text).length > max || /\p{Cc}/u.test(text)) {
    throw failure(400, `${field}须为一行文字，${optional ? '0' : '1'} 到 ${max} 个字。`);
  }
  return text;
}

function parseTopics(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw failure(400, 'topics 须为数组。');
  const out: string[] = [];
  for (const item of raw) {
    if (!isValidEventTopic(item)) throw failure(400, `topic 只能用字母、数字和 . _ -，最多 ${EVENT_TOPIC_MAX_LENGTH} 位。`);
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

function parseTimeout(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 1440) {
    throw failure(400, '单次超时须为 1 到 1440 分钟的整数。');
  }
  return raw;
}

export function checkedAutomationContent(raw: {
  name?: unknown;
  note?: unknown;
  script?: unknown;
  schedule?: unknown;
  topics?: unknown;
  timeoutMinutes?: unknown;
}): AutomationText {
  const timeoutMinutes = parseTimeout(raw.timeoutMinutes);
  return {
    name: checkedLine('名称', raw.name, 60),
    note: checkedLine('说明', raw.note ?? '', 200, true),
    script: checkedText('脚本', raw.script),
    schedule: parseSchedule(raw.schedule),
    topics: parseTopics(raw.topics),
    ...(timeoutMinutes !== undefined && { timeoutMinutes }),
  };
}

function checkedContent(draft: AutomationDraft): AutomationText {
  return checkedAutomationContent(draft);
}

function parseMeta(raw: string | undefined, fresh: boolean): Meta {
  if (raw === undefined) throw failure(400, '没有 automation.json。');
  const data = parseObject(files.meta, raw);
  const schedule = data.schedule === undefined ? undefined : parseSchedule(data.schedule);
  const timeoutMinutes = parseTimeout(data.timeoutMinutes);
  return {
    name: readString('名称', data.name ?? ''),
    note: readString('说明', data.note ?? ''),
    ...(schedule && { schedule }),
    topics: parseTopics(data.topics),
    ...(timeoutMinutes !== undefined && { timeoutMinutes }),
    ...(fresh && { slug: readString('调用名', data.slug ?? '') }),
  };
}

export function createAutomationDrafts(state: string, versions: typeof automationVersions) {
  const root = join(state, automationDraftDir);
  const home = (id: string) => join(root, id);
  const ids = () => namesIn(root).sort((a, b) => born(home(a)) - born(home(b)));
  const dir = (id: unknown) => home(draftNamed(id, ids()));
  const textOf = (id: string, name: string) => textIn(join(home(id), name));
  const put = (id: string, name: string, content: string) => writeFileAtomic(join(home(id), name), content);
  const putMeta = (id: string, meta: Meta) => put(id, files.meta, `${JSON.stringify(meta, null, 2)}\n`);
  const baseOf = (id: string): AutomationInUse | undefined => {
    const raw = textOf(id, files.base);
    return raw === undefined ? undefined : parseObject(files.base, raw) as AutomationInUse;
  };

  function read(id: string, existing?: { kept: Versions<AutomationText>; inUse: AutomationInUse }): AutomationDraft {
    const script = textOf(id, files.script) ?? '';
    const fresh = existing === undefined;
    try {
      const meta = parseMeta(textOf(id, files.meta), fresh);
      const shown: AutomationDraft = { id, ...meta, script, ...(fresh && { fresh: true }) };
      if (fresh) {
        const empty = !meta.name.trim() && !meta.note.trim() && !(meta.slug ?? '').trim()
          && !script.trim() && !meta.schedule && !meta.topics.length && meta.timeoutMinutes === undefined;
        return empty ? { ...shown, untouched: true } : shown;
      }
      if (!meta.schedule) return { ...shown, problem: '缺少执行计划' };
      const base = baseOf(id);
      const tidy: AutomationText = { ...meta, name: meta.name.trim(), note: meta.note.trim(), schedule: meta.schedule, script };
      if (versions.sameText(tidy, existing.inUse) || (base && versions.sameText(tidy, base))) return { ...shown, untouched: true };
      const began = base && base.version === existing.inUse.version && versions.sameText(base, existing.inUse);
      return { ...shown, ...(!began && { moved: true }), save: versions.saveChoice(existing.kept, base, existing.inUse) };
    } catch (error) {
      if (!(error instanceof PfError)) throw error;
      const problem = error.detail.replace(/。$/, '');
      if (!existing) return { id, name: '', note: '', slug: '', topics: [], script, fresh: true, problem };
      const { version: _v, ...inUse } = existing.inUse;
      return { id, ...inUse, script, problem };
    }
  }

  function open(id: string, kept: Versions<AutomationText>, inUse: AutomationInUse): void {
    if (ids().includes(id) && !read(id, { kept, inUse }).untouched) return;
    mkdirSync(home(id), { recursive: true, mode: 0o700 });
    put(id, files.script, inUse.script);
    put(id, files.base, `${JSON.stringify(inUse, null, 2)}\n`);
    const { script: _script, version: _version, ...meta } = inUse;
    putMeta(id, meta);
  }

  function openFresh(known: Set<string>): string {
    const reused = ids().filter(id => !known.has(id)).find(id => read(id).untouched);
    if (reused) return reused;
    const id = randomUUID();
    mkdirSync(home(id), { recursive: true, mode: 0o700 });
    put(id, files.script, '');
    putMeta(id, { name: '', note: '', slug: '', topics: [] });
    return id;
  }

  function write(id: unknown, input: Record<string, unknown>, fresh: boolean): { contentChanged: boolean } {
    dir(id);
    const key = id as string;
    const { script, name, note, schedule, topics, timeoutMinutes, slug } = input;
    const metaChanged = [name, note, schedule, topics, timeoutMinutes, slug].some(v => v !== undefined);
    if (script === undefined && !metaChanged) throw failure(400, '自动化请求无效。');
    if (!fresh && slug !== undefined) throw failure(409, '保存以后不能改调用名。');
    if (script !== undefined) {
      const value = readString('脚本', script);
      if (value.trim()) checkedText('脚本', value);
      put(key, files.script, value);
    }
    if (!metaChanged) return { contentChanged: true };
    let current: Meta;
    try { current = parseMeta(textOf(key, files.meta), fresh); }
    catch (error) {
      if (error instanceof PfError) throw unreadable(error.detail.replace(/。$/, ''));
      throw error;
    }
    const nextTimeout = timeoutMinutes === undefined ? current.timeoutMinutes : parseTimeout(timeoutMinutes);
    const nextSchedule = schedule === undefined ? current.schedule : parseSchedule(schedule);
    putMeta(key, {
      name: name === undefined ? current.name : readString('名称', name),
      note: note === undefined ? current.note : readString('说明', note),
      ...(nextSchedule && { schedule: nextSchedule }),
      topics: topics === undefined ? current.topics : parseTopics(topics),
      ...(nextTimeout !== undefined && { timeoutMinutes: nextTimeout }),
      ...(fresh && { slug: slug === undefined ? current.slug ?? '' : readString('调用名', slug) }),
    });
    return { contentChanged: script !== undefined || schedule !== undefined || topics !== undefined };
  }

  function prepareExistingSave(
    id: string, kept: Versions<AutomationText>, inUse: AutomationInUse, anyway: unknown, overwrite: unknown,
  ): AutomationText | undefined {
    dir(id);
    const draft = read(id, { kept, inUse });
    if (draft.problem) throw unreadable(draft.problem);
    const base = baseOf(id);
    if (overwrite === true) versions.requireOverwrite(kept, base, inUse);
    else if (draft.moved && anyway !== true) throw failure(409, '开始编辑以后，在用的内容换过了，没有保存。');
    return draft.untouched ? undefined : checkedContent(draft);
  }

  function prepareFreshSave(id: string, overwrite: unknown): { slug: string; text: AutomationText } {
    dir(id);
    if (overwrite === true) versions.requireOverwrite({}, undefined, undefined);
    const draft = read(id);
    if (draft.problem) throw unreadable(draft.problem);
    return { slug: checkedSlug(draft.slug), text: checkedContent(draft) };
  }

  return {
    home, dir, ids, read, open, openFresh, write, prepareExistingSave, prepareFreshSave,
    runnable(id: string, fresh: boolean) {
      dir(id);
      return {
        script: checkedText('脚本', textOf(id, files.script) ?? ''),
        continuous: parseMeta(textOf(id, files.meta), fresh).schedule?.kind === 'continuous',
      };
    },
    remove: (id: string) => rmSync(dir(id), { recursive: true, force: true }),
  };
}
