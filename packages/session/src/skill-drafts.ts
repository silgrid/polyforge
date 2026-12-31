import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { object as record, type Agent, type DraftSave, type SkillDraft, type SkillText } from '@polyforge/contract';
import { errorText, failure, PfError } from '@polyforge/kernel';
import { writeFileAtomic } from '@polyforge/settings';
import { SKILL_DRAFT_RULES } from './adapters/session-rules.ts';
import { draftNamed, namesIn, textIn } from './draft-files.ts';
import { checkedText } from './versions.ts';

export const skillAuthoring: Agent = { id: 'skill-authoring', builtin: true, name: '编辑技能', note: '', prompt: SKILL_DRAFT_RULES, public: false };
export const skillDraftRoot = (state: string) => join(state, 'skill-drafts');

const files = { text: 'skill.md', meta: 'skill.json', base: 'base.json' };
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type SkillInUse = SkillText & { version?: string };
export type SkillSaveLookup = {
  saveChoice: (began: SkillInUse | undefined) => DraftSave;
  overwriteTarget: (began: SkillInUse | undefined) => string | undefined;
};
type DraftKind = 'builtin' | 'custom' | 'fresh';
type SkillMeta = { name: string; when: string; slug?: string };

const length = (value: string) => Array.from(value).length;
const blank = (value: unknown): value is string => typeof value === 'string' && !value.trim();
const unreadable = (problem: string) => failure(400, `设置读不出来：${problem}。`);

function checkedLine(field: string, value: unknown, max: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || length(text) > max || /\p{Cc}/u.test(text)) throw failure(400, `${field}须为一行文字，1 到 ${max} 个字。`);
  return text;
}

function checkedSlug(value: unknown): string {
  const slug = typeof value === 'string' ? value.trim() : '';
  if (!slug || slug.length > 64 || !slugPattern.test(slug)) {
    throw failure(400, '调用名只能用小写字母、数字和连字符，1 到 64 个字符，不能以连字符开头或结尾。');
  }
  return slug;
}

function draftField(check: (value: unknown) => string, value: unknown): string {
  if (!blank(value)) check(value);
  return value as string;
}

function parseObject(file: string, raw: string): Record<string, unknown> {
  let parsed: Record<string, unknown> | undefined;
  try { parsed = record(JSON.parse(raw)); }
  catch (error) { throw failure(400, `${file} 不是有效的 JSON（${errorText(error)}）。`); }
  if (!parsed) throw failure(400, `${file} 不是有效的 JSON（要写成一个对象）。`);
  return parsed;
}

function parseMeta(raw: string | undefined, fresh: boolean): SkillMeta {
  if (raw === undefined) throw failure(400, '没有 skill.json。');
  const data = parseObject(files.meta, raw);
  const name = draftField(value => checkedLine('名字', value, 60), data.name ?? '');
  const when = draftField(value => checkedLine('「什么时候用」', value, 1024), data.when ?? '');
  if (!fresh) return { name, when };
  const slug = draftField(checkedSlug, data.slug ?? '');
  return { name, slug, when };
}

export function createSkillDrafts(state: string, sameText: (one: SkillText, other: SkillText) => boolean) {
  const root = skillDraftRoot(state);
  const home = (id: string) => join(root, id);
  const born = (id: string) => statSync(home(id)).birthtimeMs;
  const ids = () => namesIn(root).sort((a, b) => born(a) - born(b));
  const dir = (id: unknown) => home(draftNamed(id, ids()));
  const textOf = (id: string, name: string) => textIn(join(home(id), name));
  const put = (id: string, name: string, content: string) => writeFileAtomic(join(home(id), name), content);
  const putMeta = (id: string, meta: SkillMeta) => put(id, files.meta, `${JSON.stringify(meta, null, 2)}\n`);

  function baseOf(id: string): SkillInUse | undefined {
    const raw = textOf(id, files.base);
    if (raw === undefined) return undefined;
    return parseObject(files.base, raw) as SkillInUse;
  }

  function readBuiltin(id: string, inUse: SkillInUse, lookup: SkillSaveLookup): SkillDraft {
    const text = textOf(id, files.text) ?? '';
    let base: SkillInUse | undefined;
    try { base = baseOf(id); } catch { base = undefined; }
    if (text === inUse.text || text === base?.text) return { id, text, untouched: true };
    const began = base && base.version === inUse.version && base.text === inUse.text;
    const save = lookup.saveChoice(base);
    return { id, text, ...(!began && { moved: true }), save };
  }

  function readCustom(id: string, inUse: SkillInUse, lookup: SkillSaveLookup): SkillDraft {
    const text = textOf(id, files.text) ?? '';
    try {
      const meta = parseMeta(textOf(id, files.meta), false);
      const base = baseOf(id);
      const tidy: SkillText = { name: meta.name.trim(), when: meta.when.trim(), text };
      if (sameText(tidy, inUse) || (base && sameText(tidy, base))) {
        return { id, name: meta.name, when: meta.when, text, untouched: true };
      }
      const began = base && base.version === inUse.version && sameText(base, inUse);
      const save = lookup.saveChoice(base);
      return { id, name: meta.name, when: meta.when, text, ...(!began && { moved: true }), save };
    } catch (error) {
      if (!(error instanceof PfError)) throw error;
      return { id, name: inUse.name ?? '', when: inUse.when ?? '', text, problem: error.detail.replace(/。$/, '') };
    }
  }

  function read(id: string, inUse: SkillInUse, builtin: boolean, lookup: SkillSaveLookup): SkillDraft {
    return builtin ? readBuiltin(id, inUse, lookup) : readCustom(id, inUse, lookup);
  }

  function readFresh(id: string): SkillDraft {
    const text = textOf(id, files.text) ?? '';
    try {
      const { name, slug = '', when } = parseMeta(textOf(id, files.meta), true);
      const untouched = !name.trim() && !slug.trim() && !when.trim() && !text.trim();
      return { id, name, slug, when, text, fresh: true, ...(untouched && { untouched: true }) };
    } catch (error) {
      if (!(error instanceof PfError)) throw error;
      return { id, name: '', slug: '', when: '', text, fresh: true, problem: error.detail.replace(/。$/, '') };
    }
  }

  function open(id: string, inUse: SkillInUse, builtin: boolean, lookup: SkillSaveLookup): void {
    if (ids().includes(id) && !read(id, inUse, builtin, lookup).untouched) return;
    mkdirSync(home(id), { recursive: true, mode: 0o700 });
    put(id, files.text, inUse.text);
    put(id, files.base, `${JSON.stringify(inUse, null, 2)}\n`);
    if (!builtin) putMeta(id, { name: inUse.name ?? '', when: inUse.when ?? '' });
  }

  function openFresh(known: Set<string>): string {
    const reused = ids().filter(id => !known.has(id)).find(id => readFresh(id).untouched);
    if (reused) return reused;
    const id = randomUUID();
    mkdirSync(home(id), { recursive: true, mode: 0o700 });
    put(id, files.text, '');
    putMeta(id, { name: '', slug: '', when: '' });
    return id;
  }

  function write(id: string, input: Record<string, unknown>, kind: DraftKind): void {
    dir(id);
    const { text, name, slug, when } = input;
    const metaChanged = name !== undefined || slug !== undefined || when !== undefined;
    if (text === undefined && !metaChanged) throw failure(400, '技能请求无效。');
    if (kind === 'builtin' && metaChanged) throw failure(409, '内置技能的名字、调用名和「什么时候用」跟官方，不能改。');
    if (kind === 'custom' && slug !== undefined) throw failure(409, '保存以后不能改调用名。');
    if (text !== undefined) put(id, files.text, checkedText('正文', text));
    if (!metaChanged) return;
    let current: SkillMeta;
    try { current = parseMeta(textOf(id, files.meta), kind === 'fresh'); }
    catch (error) {
      if (error instanceof PfError) throw unreadable(error.detail.replace(/。$/, ''));
      throw error;
    }
    const next: SkillMeta = {
      name: name === undefined ? current.name : draftField(value => checkedLine('名字', value, 60), name),
      ...(kind === 'fresh' && { slug: slug === undefined ? current.slug ?? '' : draftField(checkedSlug, slug) }),
      when: when === undefined ? current.when : draftField(value => checkedLine('「什么时候用」', value, 1024), when),
    };
    putMeta(id, next);
  }

  function checkOverwriteFlag(overwrite: unknown): boolean {
    if (overwrite === undefined) return false;
    if (overwrite === true) return true;
    throw failure(400, '技能请求无效。');
  }

  function prepareExistingSave(id: string, inUse: SkillInUse, builtin: boolean, lookup: SkillSaveLookup, anyway: unknown, overwrite: unknown): { text?: SkillText; overwrite: boolean } {
    dir(id);
    const wantsOverwrite = checkOverwriteFlag(overwrite);
    const draft = read(id, inUse, builtin, lookup);
    if (draft.problem) throw unreadable(draft.problem);
    const base = baseOf(id);
    if (wantsOverwrite) {
      if (!lookup.overwriteTarget(base)) {
        throw failure(409, inUse.version ? '开始编辑以后，在用的内容换过了，不能覆盖。' : '现在用的是官方版本，不能覆盖。');
      }
    } else if (draft.moved && anyway !== true) {
      throw failure(409, '开始编辑以后，在用的内容换过了，没有保存。');
    }
    if (draft.untouched) return { overwrite: wantsOverwrite };
    const text = checkedText('正文', draft.text);
    if (builtin) return { text: { text }, overwrite: wantsOverwrite };
    const name = checkedLine('名字', draft.name, 60);
    const when = checkedLine('「什么时候用」', draft.when, 1024);
    return { text: { name, when, text }, overwrite: wantsOverwrite };
  }

  function prepareFreshSave(id: string, overwrite: unknown): { slug: string; text: SkillText } {
    dir(id);
    if (checkOverwriteFlag(overwrite)) throw failure(409, '新建的还没有版本，不能覆盖。');
    const draft = readFresh(id);
    if (draft.problem) throw unreadable(draft.problem);
    const slug = checkedSlug(draft.slug);
    const name = checkedLine('名字', draft.name, 60);
    const when = checkedLine('「什么时候用」', draft.when, 1024);
    const text = checkedText('正文', draft.text);
    return { slug, text: { name, when, text } };
  }

  const remove = (id: string) => rmSync(dir(id), { recursive: true });

  return { home, dir, ids, read, readFresh, open, openFresh, write, prepareExistingSave, prepareFreshSave, remove };
}
