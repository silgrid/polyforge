import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { skillSlugPattern, type Agent, type DraftSave, type SharedSkillContent, type SkillDraft, type SkillText } from '@polyforge/contract';
import { failure, PfError } from '@polyforge/kernel';
import { writeFileAtomic } from '@polyforge/settings';
import { SKILL_DRAFT_RULES } from './adapters/session-rules.ts';
import { born, draftNamed, namesIn, parseObject, textIn, unreadable } from './draft-files.ts';
import { skillAuthoringId } from './internal-session.ts';
import { checkedText, type Versions } from './versions.ts';

export const skillAuthoring: Agent = {
  id: skillAuthoringId, builtin: true, name: '编辑技能', note: '', prompt: SKILL_DRAFT_RULES, public: false,
};
export const skillDraftRoot = (state: string) => join(state, 'skill-drafts');

const files = { text: 'skill.md', meta: 'skill.json', base: 'base.json' };

export type SkillInUse = SkillText & { version?: string };
type DraftKind = 'builtin' | 'custom' | 'fresh';
type SkillMeta = { name: string; when: string; slug?: string };
type SkillVersionOps = {
  sameText: (one: SkillText, other: SkillText) => boolean;
  saveChoice: (kept: Versions<SkillText>, began: SkillInUse | undefined, present: SkillText) => DraftSave;
  requireOverwrite: (kept: Versions<SkillText>, began: SkillInUse | undefined, present: SkillText | undefined) => void;
};

function checkedLine(field: string, value: unknown, max: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || Array.from(text).length > max || /\p{Cc}/u.test(text)) {
    throw failure(400, `${field}须为一行文字，1 到 ${max} 个字。`);
  }
  return text;
}

export function checkedSlug(value: unknown): string {
  const slug = typeof value === 'string' ? value.trim() : '';
  if (!slug || slug.length > 64 || !skillSlugPattern.test(slug)) {
    throw failure(400, '调用名只能用小写字母、数字和连字符，1 到 64 个字符，不能以连字符开头或结尾。');
  }
  return slug;
}

export function checkedSkillContent(input: { name?: unknown; when?: unknown; text?: unknown }): SharedSkillContent {
  const name = checkedLine('名字', input.name, 60);
  const when = checkedLine('「什么时候用」', input.when, 1024);
  return { name, when, text: checkedText('正文', input.text) };
}

function checkedCustom(draft: SkillDraft): SkillText {
  return checkedSkillContent(draft);
}

function readString(field: string, value: unknown): string {
  if (typeof value !== 'string') throw failure(400, `${field}须为文字。`);
  return value;
}

function parseMeta(raw: string | undefined, fresh: boolean): SkillMeta {
  if (raw === undefined) throw failure(400, '没有 skill.json。');
  const data = parseObject(files.meta, raw);
  const name = readString('名字', data.name ?? '');
  const when = readString('「什么时候用」', data.when ?? '');
  if (!fresh) return { name, when };
  return { name, slug: readString('调用名', data.slug ?? ''), when };
}

export function createSkillDrafts(state: string, versions: SkillVersionOps) {
  const root = skillDraftRoot(state);
  const home = (id: string) => join(root, id);
  const ids = () => namesIn(root).sort((a, b) => born(home(a)) - born(home(b)));
  const dir = (id: unknown) => home(draftNamed(id, ids()));
  const textOf = (id: string, name: string) => textIn(join(home(id), name));
  const put = (id: string, name: string, content: string) => writeFileAtomic(join(home(id), name), content);
  const putMeta = (id: string, meta: SkillMeta) => put(id, files.meta, `${JSON.stringify(meta, null, 2)}\n`);

  function baseOf(id: string, builtin: boolean): SkillInUse | undefined {
    const raw = textOf(id, files.base);
    if (raw === undefined) return undefined;
    const base = parseObject(files.base, raw) as SkillInUse;
    return builtin ? { text: base.text, ...(base.version && { version: base.version }) } : base;
  }

  function read(id: string, kept: Versions<SkillText>, inUse: SkillInUse, builtin: boolean): SkillDraft {
    const text = textOf(id, files.text) ?? '';
    try {
      const meta = builtin ? undefined : parseMeta(textOf(id, files.meta), false);
      let base: SkillInUse | undefined;
      try { base = baseOf(id, builtin); }
      catch (error) { if (!builtin) throw error; }
      const tidy: SkillText = meta ? { name: meta.name.trim(), when: meta.when.trim(), text } : { text };
      const shown = meta ? { id, name: meta.name, when: meta.when, text } : { id, text };
      if (versions.sameText(tidy, inUse) || (base && versions.sameText(tidy, base))) {
        return { ...shown, untouched: true };
      }
      const began = base && base.version === inUse.version && versions.sameText(base, inUse);
      return { ...shown, ...(!began && { moved: true }), save: versions.saveChoice(kept, base, inUse) };
    } catch (error) {
      if (!(error instanceof PfError)) throw error;
      return { id, name: inUse.name ?? '', when: inUse.when ?? '', text, problem: error.detail.replace(/。$/, '') };
    }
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

  function open(id: string, kept: Versions<SkillText>, inUse: SkillInUse, builtin: boolean): void {
    if (ids().includes(id) && !read(id, kept, inUse, builtin).untouched) return;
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

  function write(id: unknown, input: Record<string, unknown>, kind: DraftKind): void {
    dir(id);
    const key = id as string;
    const { text, name, slug, when } = input;
    const metaChanged = name !== undefined || slug !== undefined || when !== undefined;
    if (text === undefined && !metaChanged) throw failure(400, '技能请求无效。');
    if (kind === 'builtin' && metaChanged) throw failure(409, '内置技能的名字、调用名和「什么时候用」跟官方，不能改。');
    if (kind === 'custom' && slug !== undefined) throw failure(409, '保存以后不能改调用名。');
    if (text !== undefined) put(key, files.text, checkedText('正文', text));
    if (!metaChanged) return;
    let current: SkillMeta;
    try { current = parseMeta(textOf(key, files.meta), kind === 'fresh'); }
    catch (error) {
      if (error instanceof PfError) throw unreadable(error.detail.replace(/。$/, ''));
      throw error;
    }
    const next: SkillMeta = {
      name: name === undefined ? current.name : readString('名字', name),
      ...(kind === 'fresh' && { slug: slug === undefined ? current.slug ?? '' : readString('调用名', slug) }),
      when: when === undefined ? current.when : readString('「什么时候用」', when),
    };
    putMeta(key, next);
  }

  function prepareExistingSave(
    id: string, kept: Versions<SkillText>, inUse: SkillInUse, builtin: boolean, anyway: unknown, overwrite: unknown,
  ): SkillText | undefined {
    dir(id);
    const draft = read(id, kept, inUse, builtin);
    if (draft.problem) throw unreadable(draft.problem);
    const base = baseOf(id, builtin);
    if (overwrite === true) versions.requireOverwrite(kept, base, inUse);
    else if (draft.moved && anyway !== true) throw failure(409, '开始编辑以后，在用的内容换过了，没有保存。');
    if (draft.untouched) return undefined;
    return builtin ? { text: checkedText('正文', draft.text) } : checkedCustom(draft);
  }

  function prepareFreshSave(id: string, overwrite: unknown): { slug: string; text: SkillText } {
    dir(id);
    if (overwrite === true) versions.requireOverwrite({}, undefined, undefined);
    const draft = readFresh(id);
    if (draft.problem) throw unreadable(draft.problem);
    return { slug: checkedSlug(draft.slug), text: checkedCustom(draft) };
  }

  const remove = (id: string) => rmSync(dir(id), { recursive: true });

  return { home, dir, ids, read, readFresh, open, openFresh, write, prepareExistingSave, prepareFreshSave, remove };
}

export function tryoutSkillFrom(
  id: string,
  draft: SkillDraft,
  entry: { kind: 'builtin' | 'custom'; id: string } | { kind: 'fresh' },
  shipped: readonly { id: string; name: string; when: string; fixed?: string }[],
): { id: string; slug?: string; name: string; when?: string; text: string } {
  if (draft.problem) throw unreadable(draft.problem);
  if (!draft.text.trim()) throw failure(400, '技能正文还是空的，写好以后再试用。');
  const built = entry.kind === 'builtin' ? shipped.find(item => item.id === entry.id) : undefined;
  const name = built?.name ?? (draft.name?.trim() || '未命名');
  const slug = entry.kind === 'fresh' ? (draft.slug?.trim() || undefined) : entry.id;
  const when = built?.when ?? (draft.when?.trim() || undefined);
  return { id, ...(slug && { slug }), name, ...(when && { when }), text: draft.text };
}

export function readSkillForTryout<K extends Versions<SkillText>>(
  id: string,
  deps: {
    drafts: ReturnType<typeof createSkillDrafts>;
    shipped: readonly { id: string; name: string; when: string; fixed?: string }[];
    load(): Record<string, K>;
    kindOf(saved: Record<string, K>, id: unknown): { kind: 'builtin' | 'custom'; id: string } | { kind: 'fresh' };
    inUse(kept: K): SkillInUse;
  },
) {
  deps.drafts.dir(id);
  const fixed = deps.shipped.find(entry => entry.id === id)?.fixed;
  if (fixed) throw failure(409, fixed);
  const saved = deps.load();
  const entry = deps.kindOf(saved, id);
  const draft = entry.kind === 'fresh'
    ? deps.drafts.readFresh(id)
    : deps.drafts.read(id, saved[entry.id]!, deps.inUse(saved[entry.id]!), entry.kind === 'builtin');
  return tryoutSkillFrom(id, draft, entry, deps.shipped);
}
