import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  automationAuthoringId,
  automationDraftDir,
  EVENT_TOPIC_MAX_LENGTH,
  isValidEventTopic,
  type Agent,
  type AutomationDraft,
  type AutomationSchedule,
  type AutomationText,
  type DraftSave,
} from '@polyforge/contract';
import { failure, PfError, writeFileAtomic } from '@polyforge/kernel';
import {
  born,
  checkedSlug,
  checkedText,
  draftNamed,
  namesIn,
  parseObject,
  textIn,
  unreadable,
  type Versions,
} from '@polyforge/session/host';
import { parseSchedule } from './schedule.ts';

export const AUTOMATION_DRAFT_RULES = [
  '这是自动化任务编辑会话，当前目录是一个自动化任务的草稿：main.ts 是 TypeScript 脚本全文；automation.json 是名称（name）、说明（note）、执行计划（schedule）、会发出的事件 topic（topics）、单次超时分钟数（timeoutMinutes），新建的还有调用名（slug，小写字母、数字和连字符，保存后不能改）。按 automation-authoring 技能做。',
  '1. 用户在页面的「自动化内容」里看得到这些文件，也会自己改。每次动手前先重新读，只改要改的地方，不要整份重写他改过的。',
  '2. 只改 main.ts 和 automation.json。写不了文件时，请用户在输入框下面把权限换一档。',
  '3. 不要自己运行脚本，请用户在页面上点「试跑」。保存只由用户在页面上点「保存」，你没有保存的办法，不要说已经保存。',
].join('\n');

export const automationAuthoring: Agent = {
  id: automationAuthoringId,
  builtin: true,
  name: '编辑自动化',
  note: '',
  prompt: AUTOMATION_DRAFT_RULES,
  public: false,
};

export const automationDraftRoot = (state: string) => join(state, automationDraftDir);

const files = { script: 'main.ts', meta: 'automation.json', base: 'base.json', pkg: 'package.json' };
const modulePkgJson = '{"type":"module"}\n';

export type AutomationInUse = AutomationText & { version?: string };

type AutomationMeta = {
  name: string;
  note: string;
  schedule?: AutomationSchedule;
  topics: string[];
  timeoutMinutes?: number;
  slug?: string;
};

type AutomationVersionOps = {
  sameText: (one: AutomationText, other: AutomationText) => boolean;
  saveChoice: (kept: Versions<AutomationText>, began: AutomationInUse | undefined, present: AutomationText) => DraftSave;
  requireOverwrite: (kept: Versions<AutomationText>, began: AutomationInUse | undefined, present: AutomationText | undefined) => void;
};

function checkedLine(field: string, value: unknown, max: number, optional = false): string {
  if (typeof value !== 'string') throw failure(400, `${field}须为文字。`);
  const text = value.trim();
  if ((!optional && !text) || Array.from(text).length > max || /\p{Cc}/u.test(text)) {
    throw failure(400, `${field}须为一行文字，${optional ? '0' : '1'} 到 ${max} 个字。`);
  }
  return text;
}

export function parseTopics(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw failure(400, 'topics 须为数组。');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (!isValidEventTopic(item)) {
      throw failure(400, `topic 只能用字母、数字和 . _ -，最多 ${EVENT_TOPIC_MAX_LENGTH} 位。`);
    }
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

export function parseTimeoutMinutes(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 1440) {
    throw failure(400, '单次超时须为 1 到 1440 分钟的整数。');
  }
  return raw;
}

export function checkedAutomationContent(input: {
  name?: unknown;
  note?: unknown;
  script?: unknown;
  schedule?: unknown;
  topics?: unknown;
  timeoutMinutes?: unknown;
}): AutomationText {
  const name = checkedLine('名称', input.name, 60);
  const note = checkedLine('说明', input.note ?? '', 200, true);
  const script = checkedText('脚本', input.script);
  const schedule = parseSchedule(input.schedule);
  const topics = parseTopics(input.topics);
  const timeoutMinutes = parseTimeoutMinutes(input.timeoutMinutes);
  return {
    name,
    note,
    script,
    schedule,
    topics,
    ...(timeoutMinutes !== undefined && { timeoutMinutes }),
  };
}

function readString(field: string, value: unknown): string {
  if (typeof value !== 'string') throw failure(400, `${field}须为文字。`);
  return value;
}

function parseMeta(raw: string | undefined, fresh: boolean): AutomationMeta {
  if (raw === undefined) throw failure(400, '没有 automation.json。');
  const data = parseObject(files.meta, raw);
  const name = readString('名称', data.name ?? '');
  const note = readString('说明', data.note ?? '');
  const schedule = data.schedule === undefined ? undefined : parseSchedule(data.schedule);
  const topics = parseTopics(data.topics);
  const timeoutMinutes = parseTimeoutMinutes(data.timeoutMinutes);
  const slug = fresh ? readString('调用名', data.slug ?? '') : undefined;
  return {
    name,
    note,
    ...(schedule && { schedule }),
    topics,
    ...(timeoutMinutes !== undefined && { timeoutMinutes }),
    ...(fresh && { slug }),
  };
}

export function createAutomationDrafts(state: string, versions: AutomationVersionOps) {
  const root = automationDraftRoot(state);
  const home = (id: string) => join(root, id);
  const ids = () => namesIn(root).sort((a, b) => born(home(a)) - born(home(b)));
  const dir = (id: unknown) => home(draftNamed(id, ids()));
  const textOf = (id: string, name: string) => textIn(join(home(id), name));
  const put = (id: string, name: string, content: string) => writeFileAtomic(join(home(id), name), content);
  const putMeta = (id: string, meta: AutomationMeta) => put(id, files.meta, `${JSON.stringify(meta, null, 2)}\n`);

  function baseOf(id: string): AutomationInUse | undefined {
    const raw = textOf(id, files.base);
    if (raw === undefined) return undefined;
    return parseObject(files.base, raw) as AutomationInUse;
  }

  function read(id: string, kept: Versions<AutomationText>, inUse: AutomationInUse): AutomationDraft {
    const script = textOf(id, files.script) ?? '';
    try {
      const meta = parseMeta(textOf(id, files.meta), false);
      const base = baseOf(id);
      const shown: AutomationDraft = {
        id,
        name: meta.name,
        note: meta.note,
        script,
        ...(meta.schedule && { schedule: meta.schedule }),
        topics: meta.topics,
        ...(meta.timeoutMinutes !== undefined && { timeoutMinutes: meta.timeoutMinutes }),
      };
      if (!meta.schedule) return { ...shown, problem: '缺少执行计划' };
      const tidy: AutomationText = {
        name: meta.name.trim(),
        note: meta.note.trim(),
        script,
        schedule: meta.schedule,
        topics: meta.topics,
        ...(meta.timeoutMinutes !== undefined && { timeoutMinutes: meta.timeoutMinutes }),
      };
      if (versions.sameText(tidy, inUse) || (base && versions.sameText(tidy, base))) {
        return { ...shown, untouched: true };
      }
      const began = base && base.version === inUse.version && versions.sameText(base, inUse);
      return { ...shown, ...(!began && { moved: true }), save: versions.saveChoice(kept, base, inUse) };
    } catch (error) {
      if (!(error instanceof PfError)) throw error;
      return {
        id,
        name: inUse.name,
        note: inUse.note,
        script,
        schedule: inUse.schedule,
        topics: inUse.topics,
        ...(inUse.timeoutMinutes !== undefined && { timeoutMinutes: inUse.timeoutMinutes }),
        problem: error.detail.replace(/。$/, ''),
      };
    }
  }

  function readFresh(id: string): AutomationDraft {
    const script = textOf(id, files.script) ?? '';
    try {
      const { name, note, schedule, topics, timeoutMinutes, slug = '' } = parseMeta(textOf(id, files.meta), true);
      const untouched =
        !name.trim() &&
        !note.trim() &&
        !slug.trim() &&
        !script.trim() &&
        schedule === undefined &&
        topics.length === 0 &&
        timeoutMinutes === undefined;
      return {
        id,
        name,
        note,
        script,
        ...(schedule && { schedule }),
        topics,
        ...(timeoutMinutes !== undefined && { timeoutMinutes }),
        slug,
        fresh: true,
        ...(untouched && { untouched: true }),
      };
    } catch (error) {
      if (!(error instanceof PfError)) throw error;
      return {
        id,
        name: '',
        note: '',
        script,
        topics: [],
        slug: '',
        fresh: true,
        problem: error.detail.replace(/。$/, ''),
      };
    }
  }

  function open(id: string, kept: Versions<AutomationText>, inUse: AutomationInUse): void {
    if (ids().includes(id) && !read(id, kept, inUse).untouched) return;
    mkdirSync(home(id), { recursive: true, mode: 0o700 });
    put(id, files.pkg, modulePkgJson);
    put(id, files.script, inUse.script);
    put(id, files.base, `${JSON.stringify(inUse, null, 2)}\n`);
    putMeta(id, {
      name: inUse.name,
      note: inUse.note,
      schedule: inUse.schedule,
      topics: inUse.topics,
      ...(inUse.timeoutMinutes !== undefined && { timeoutMinutes: inUse.timeoutMinutes }),
    });
  }

  function openFresh(known: Set<string>): string {
    const reused = ids().filter(id => !known.has(id)).find(id => readFresh(id).untouched);
    if (reused) return reused;
    const id = randomUUID();
    mkdirSync(home(id), { recursive: true, mode: 0o700 });
    put(id, files.pkg, modulePkgJson);
    put(id, files.script, '');
    putMeta(id, { name: '', note: '', slug: '', topics: [] });
    return id;
  }

  function write(id: unknown, input: Record<string, unknown>, fresh: boolean): { contentChanged: boolean } {
    dir(id);
    const key = id as string;
    const { script, name, note, schedule, topics, timeoutMinutes, slug } = input;
    const metaChanged =
      name !== undefined ||
      note !== undefined ||
      schedule !== undefined ||
      topics !== undefined ||
      timeoutMinutes !== undefined ||
      slug !== undefined;
    if (script === undefined && !metaChanged) throw failure(400, '自动化请求无效。');
    if (!fresh && slug !== undefined) throw failure(409, '保存以后不能改调用名。');
    if (script !== undefined) {
      if (typeof script !== 'string') throw failure(400, '脚本须为文字。');
      if (script.trim()) checkedText('脚本', script);
      put(key, files.script, script);
    }
    if (!metaChanged) return { contentChanged: script !== undefined };
    let current: AutomationMeta;
    try { current = parseMeta(textOf(key, files.meta), fresh); }
    catch (error) {
      if (error instanceof PfError) throw unreadable(error.detail.replace(/。$/, ''));
      throw error;
    }
    const nextTimeout = timeoutMinutes === undefined
      ? current.timeoutMinutes
      : parseTimeoutMinutes(timeoutMinutes);
    const nextSchedule = schedule === undefined ? current.schedule : parseSchedule(schedule);
    const next: AutomationMeta = {
      name: name === undefined ? current.name : readString('名称', name),
      note: note === undefined ? current.note : readString('说明', note),
      ...(nextSchedule && { schedule: nextSchedule }),
      topics: topics === undefined ? current.topics : parseTopics(topics),
      ...(nextTimeout !== undefined && { timeoutMinutes: nextTimeout }),
      ...(fresh && { slug: slug === undefined ? current.slug ?? '' : readString('调用名', slug) }),
    };
    putMeta(key, next);
    return { contentChanged: script !== undefined || schedule !== undefined || topics !== undefined };
  }

  function prepareExistingSave(
    id: string,
    kept: Versions<AutomationText>,
    inUse: AutomationInUse,
    anyway: unknown,
    overwrite: unknown,
  ): AutomationText | undefined {
    dir(id);
    const draft = read(id, kept, inUse);
    if (draft.problem) throw unreadable(draft.problem);
    const base = baseOf(id);
    if (overwrite === true) versions.requireOverwrite(kept, base, inUse);
    else if (draft.moved && anyway !== true) throw failure(409, '开始编辑以后，在用的内容换过了，没有保存。');
    if (draft.untouched) return undefined;
    return checkedAutomationContent(draft);
  }

  function prepareFreshSave(id: string, overwrite: unknown): { slug: string; text: AutomationText } {
    dir(id);
    if (overwrite === true) versions.requireOverwrite({}, undefined, undefined);
    const draft = readFresh(id);
    if (draft.problem) throw unreadable(draft.problem);
    return { slug: checkedSlug(draft.slug), text: checkedAutomationContent(draft) };
  }

  function runnable(id: string, fresh: boolean): { script: string; continuous: boolean } {
    dir(id);
    const script = checkedText('脚本', textOf(id, files.script) ?? '');
    const meta = parseMeta(textOf(id, files.meta), fresh);
    return { script, continuous: meta.schedule?.kind === 'continuous' };
  }

  const remove = (id: string) => rmSync(dir(id), { recursive: true, force: true });

  return {
    home, dir, ids, read, readFresh, open, openFresh, write,
    prepareExistingSave, prepareFreshSave, runnable, remove,
  };
}
