import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  object as record,
  type Agent, type AgentTextChange, type SharedSkillContent, type ShareMark, type ShareOrigin,
  type Skill, type SkillDraft, type SkillsReply, type SkillText, type Versions as VersionReply,
} from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { writeFileAtomic } from '@polyforge/settings';
import { createDraftChats } from './draft-chat.ts';
import { textIn, unreadable } from './draft-files.ts';
import { retireSavedSkills, settleRetiredSkills } from './retired-skills.ts';
import { findSkillConflicts, linkSessionSkills, skillProblems, unlinkCustomSkill, type SkillLink, type SkillProblem } from './session-skills.ts';
import {
  checkedSkillContent, checkedSlug, createSkillDrafts, readSkillForTryout,
  skillAuthoring, skillDraftRoot, type SkillInUse,
} from './skill-drafts.ts';
import type { Harness, SessionStore } from './store.ts';
import { createVersions, linesBetween, type Versions } from './versions.ts';

type Kept = Versions<SkillText> & { origin?: ShareOrigin };
type Saved = Record<string, Kept>;
type CatalogEntry = { id: string; name: string; note: string; fixed?: string };
type Shipped = CatalogEntry & { header: string; body: string; when: string };
type SkillFields = { name: string; note: string; when: string; text: string; version?: string; fixed?: string };
type SkillKind = { kind: 'builtin' | 'custom'; id: string } | { kind: 'fresh' };

const catalog: readonly CatalogEntry[] = [
  { id: 'ticket-talk', name: '聊票', note: '把想法聊清楚，写成工单' },
  { id: 'lane-authoring', name: '写工作流', note: '新建、修改和试跑工作流' },
  { id: 'agent-authoring', name: '写智能体', note: '聊清楚要它做什么，写好提示词' },
  { id: 'skill-authoring', name: '写技能', note: '聊清楚什么时候用，写好技能正文' },
  { id: 'automation-authoring', name: '写自动化', note: '聊清楚什么时候跑、怎么去重，写好脚本' },
  { id: 'polyforge', name: '用 Polyforge', note: '教 AI 用 pf 命令',
    fixed: '不能改：它教 AI 用 pf 命令，要和主机的版本对得上，改了 AI 会跑错命令。' },
];

const catalogIds = new Set(catalog.map(({ id }) => id));

function pickText({ text, name, when }: SkillText): SkillText {
  return { text, ...(name !== undefined && { name }), ...(when !== undefined && { when }) };
}

function skillChanges(before: SkillText, after: SkillText): AgentTextChange[] {
  return (['name', 'when', 'text'] as const)
    .filter(part => (before[part] ?? '') !== (after[part] ?? ''))
    .map(part => ({ part, lines: linesBetween(before[part], after[part]) }));
}

const skillVersions = createVersions<SkillText>({ pick: pickText, changes: skillChanges });
const { savedAs, addVersion, replaceVersion, markShared, sharedMarks, versionText, withOfficial, versionsReply } = skillVersions;

const shareNoteMaxBytes = 1024;

function trimUtf8(text: string, maxBytes: number): string {
  let bytes = 0;
  let cut = 0;
  for (const ch of text) {
    bytes += Buffer.byteLength(ch, 'utf8');
    if (bytes > maxBytes) return text.slice(0, cut);
    cut += ch.length;
  }
  return text;
}

function parseSharedSkill(raw: unknown): SharedSkillContent {
  const data = record(raw);
  if (!data) throw failure(400, '技能内容读不懂（要写成一个对象）。');
  return checkedSkillContent(data);
}

function descriptionOf(header: string): string {
  const written = /^description: *(.*)$/m.exec(header)?.[1] ?? '';
  return written.startsWith('"') ? JSON.parse(written) : written;
}

function customHeader(id: string, when: string): string {
  return `---\nname: ${id}\ndescription: ${JSON.stringify(when)}\n---\n`;
}

function shippedIn(root: string): Shipped[] {
  return catalog.flatMap(entry => {
    let raw = '';
    try { raw = readFileSync(join(root, entry.id, 'SKILL.md'), 'utf8'); } catch {}
    const [, header, body] = /^(---\n.*?\n---\n)\n?(.*)$/s.exec(raw) ?? [];
    if (header === undefined || body === undefined) return [];
    return [{ ...entry, header, body, when: descriptionOf(header) }];
  });
}

function builtinOnly({ using, versions, official, seen }: Kept): Kept {
  return {
    ...(using && { using }),
    ...(versions && { versions: versions.map(({ at, text, shared }) => ({ at, text, ...(shared && { shared }) })) }),
    ...(official && { official: { at: official.at, text: official.text } }),
    ...(seen && { seen: { text: seen.text } }),
  };
}

function inUse(kept: Kept): SkillInUse {
  const content = kept.using ? versionText(kept, kept.using) : kept.official!;
  return { ...pickText(content), ...(kept.using && { version: kept.using }) };
}

export function createSkills<Principal>({ state, skill, home = '', store, start, archive, restore, erase, eraseTryouts }: {
  state: string;
  skill?: string;
  home?: string;
  store: SessionStore;
  start(agent: Agent): Promise<{ harness: Harness; start: Parameters<SessionStore['create']>[2] }>;
  archive(principal: Principal, id: string): Promise<unknown>;
  restore(principal: Principal, id: string): Promise<unknown>;
  erase(principal: Principal, id: string): Promise<unknown>;
  eraseTryouts?: (principal: Principal, id: string, after?: () => void | Promise<void>) => Promise<void>;
}) {
  const file = join(state, 'skills.json');
  const shipped = skill && home ? shippedIn(dirname(skill)) : [];
  const drafts = createSkillDrafts(state, skillVersions);
  const chats = createDraftChats<Principal>({
    store, home: drafts.home, dir: drafts.dir, authoring: skillAuthoring, start, archive, restore, erase,
  });
  let links: SkillLink[] = [];

  function readSaved(): Saved {
    try {
      const saved = record(JSON.parse(textIn(file) ?? '{}'));
      if (saved) return saved as Saved;
    } catch {}
    throw failure(500, `技能的设置读不出来，没有改动它：${file}`);
  }

  function withShipped(saved: Saved): Saved {
    for (const { id, body } of shipped) {
      saved[id] = withOfficial(builtinOnly(saved[id] ?? {}), { text: body });
    }
    return saved;
  }

  function load(): Saved {
    const saved = readSaved();
    retireSavedSkills(saved, versionText);
    return withShipped(saved);
  }

  const customIdsOf = (saved: Saved) => Object.keys(saved).filter(id => !catalogIds.has(id));

  function write(saved: Saved): void {
    try { writeFileAtomic(file, `${JSON.stringify(saved, null, 2)}\n`); }
    catch { throw failure(503, '无法保存技能。'); }
  }

  function writeLocal(id: string, header: string, text: string): void {
    const dir = join(state, 'skills', id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(join(dir, 'SKILL.md'), `${header}\n${text}`);
  }

  async function apply(saved: Saved): Promise<void> {
    write(saved);
    for (const { id, header } of shipped) {
      const { text, version } = inUse(saved[id]!);
      if (version) writeLocal(id, header, text);
      else rmSync(join(state, 'skills', id), { recursive: true, force: true });
    }
    const custom = customIdsOf(saved);
    for (const id of custom) {
      const { text, when = '' } = inUse(saved[id]!);
      writeLocal(id, customHeader(id, when), text);
    }
    const changed = Object.keys(saved).filter(id => catalogIds.has(id) && saved[id]!.using);
    if (home) links = await linkSessionSkills({ skill: shipped.length ? skill : undefined, home, state, changed, custom });
  }

  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const next = tail.then(task);
    tail = next.catch(() => undefined);
    return next;
  }

  async function settle(): Promise<void> {
    const raw = textIn(file);
    const saved = readSaved();
    const retired = settleRetiredSkills({
      state, file, draftRoot: skillDraftRoot(state), saved, raw, store, versionText, currentOf: inUse,
    });
    withShipped(saved);
    if (shipped.length || customIdsOf(saved).length || retired) await apply(saved);
  }

  const settled = serial(settle).catch(() => undefined);

  function kindOf(saved: Saved, id: unknown): SkillKind {
    if (shipped.some(entry => entry.id === id)) return { kind: 'builtin', id: id as string };
    if (typeof id === 'string' && !catalogIds.has(id) && Object.hasOwn(saved, id)) return { kind: 'custom', id };
    return { kind: 'fresh' };
  }

  function skillRow(id: string, builtin: boolean, fields: SkillFields, kept: Kept, problems: SkillProblem[]): Skill {
    const own = problems.filter(({ skill: name }) => name === id).map(row => ({ ...row, place: `${row.place}/${id}` }));
    const places = own.filter(({ outcome }) => outcome === 'kept').map(({ place }) => place);
    const unlinked = own.filter(({ outcome }) => outcome === 'failed').map(({ place, why }) => ({ place, why: why! }));
    const shared = sharedMarks(kept);
    return {
      id, builtin, name: fields.name, note: fields.note, when: fields.when, text: fields.text,
      ...(fields.version && { version: fields.version }),
      ...(kept.seen && { news: true }),
      ...(fields.fixed && { fixed: fields.fixed }),
      ...(places.length && { places }),
      ...(unlinked.length && { unlinked }),
      ...(kept.origin && { origin: kept.origin }),
      ...(shared.length && { shared }),
    };
  }

  function read(): SkillsReply {
    const saved = load();
    const problems = skillProblems(links, home);
    const skills: Skill[] = [
      ...shipped.map(({ id, name, note, when, fixed }) =>
        skillRow(id, true, { name, note, when, fixed, ...inUse(saved[id]!) }, saved[id]!, problems)),
      ...customIdsOf(saved).map(id => {
        const { name = '', when = '', text, version } = inUse(saved[id]!);
        return skillRow(id, false, { name, note: '', when, text, version }, saved[id]!, problems);
      }),
    ];
    const draftRows = drafts.ids().flatMap((id): SkillDraft[] => {
      const entry = kindOf(saved, id);
      if (entry.kind !== 'fresh') {
        const kept = saved[id]!;
        return [drafts.read(id, kept, inUse(kept), entry.kind === 'builtin')];
      }
      return catalogIds.has(id) ? [] : [drafts.readFresh(id)];
    });
    return { skills, drafts: draftRows };
  }

  async function ensureNoConflict(saved: Saved, slug: string): Promise<void> {
    if (catalogIds.has(slug)) throw failure(409, `调用名「${slug}」和自带技能重名，请换一个。`, { reason: 'taken' });
    if (Object.hasOwn(saved, slug)) throw failure(409, `调用名「${slug}」和已有自建技能重名，请换一个。`, { reason: 'taken' });
    if (!home) return;
    const conflicts = await findSkillConflicts(home, slug);
    if (conflicts.length) throw failure(409, `调用名「${slug}」已被占用（${conflicts.join('、')}），请换一个。`, { reason: 'taken' });
  }

  async function saveFresh(principal: Principal, id: unknown, overwrite: unknown): Promise<string> {
    drafts.dir(id);
    const draftId = id as string;
    const first = drafts.prepareFreshSave(draftId, overwrite);
    await ensureNoConflict(load(), first.slug);
    await chats.eraseChats(principal, draftId);
    let savedSlug = '';
    const finish = async () => {
      const { slug, text } = drafts.prepareFreshSave(draftId, overwrite);
      const saved = load();
      await ensureNoConflict(saved, slug);
      saved[slug] = addVersion({}, text);
      await apply(saved);
      drafts.remove(draftId);
      savedSlug = slug;
    };
    if (eraseTryouts) await eraseTryouts(principal, draftId, finish);
    else await finish();
    return savedSlug;
  }

  async function saveExisting(
    principal: Principal,
    id: string,
    builtin: boolean,
    anyway: unknown,
    overwrite: unknown,
  ): Promise<string> {
    const before = load()[id]!;
    drafts.prepareExistingSave(id, before, inUse(before), builtin, anyway, overwrite);
    await chats.putAway(principal, id);
    const finish = async () => {
      const saved = load();
      const kept = saved[id]!;
      const text = drafts.prepareExistingSave(id, kept, inUse(kept), builtin, anyway, overwrite);
      if (text !== undefined) saved[id] = overwrite === true ? replaceVersion(kept, text) : addVersion(kept, text);
      await apply(saved);
      drafts.remove(id);
    };
    if (eraseTryouts) await eraseTryouts(principal, id, finish);
    else await finish();
    return id;
  }

  async function discard(principal: Principal, id: unknown, fresh: boolean): Promise<void> {
    drafts.dir(id);
    if (fresh) await chats.eraseChats(principal, id as string);
    else await chats.putAway(principal, id as string);
    const finish = () => drafts.remove(id as string);
    if (eraseTryouts) await eraseTryouts(principal, id as string, finish);
    else finish();
  }

  async function use(id: string, builtin: boolean, version: unknown): Promise<void> {
    const saved = load();
    const kept = saved[id]!;
    if ((builtin || kept.official) && version === undefined) {
      delete kept.using;
      delete kept.seen;
    } else {
      versionText(kept, version);
      kept.using = version as string;
    }
    await apply(saved);
  }

  function keep(id: string): void {
    const saved = load();
    delete saved[id]!.seen;
    write(saved);
  }

  async function removeSkill(principal: Principal, id: unknown): Promise<void> {
    if (typeof id !== 'string') throw failure(404, '没有这个技能。');
    if (catalogIds.has(id)) throw failure(400, '内置的技能不能删除。');
    const saved = load();
    if (!Object.hasOwn(saved, id)) throw failure(404, '没有这个技能。');
    await chats.eraseChats(principal, id);
    const finish = async () => {
      if (home) await unlinkCustomSkill(home, state, id);
      rmSync(join(state, 'skills', id), { recursive: true, force: true });
      delete saved[id];
      write(saved);
      links = links.filter(link => basename(link.target) !== id);
      if (drafts.ids().includes(id)) drafts.remove(id);
    };
    if (eraseTryouts) await eraseTryouts(principal, id, finish);
    else await finish();
  }

  async function change(principal: Principal, input: Record<string, unknown>): Promise<SkillsReply> {
    const { action, id } = input;
    if (action === 'draft' && id === undefined) {
      const known = new Set([...catalogIds, ...Object.keys(load())]);
      const opened = drafts.openFresh(known);
      return { ...read(), saved: opened };
    }
    if (action === 'delete') {
      await removeSkill(principal, id);
      return read();
    }
    const fixed = shipped.find(entry => entry.id === id)?.fixed;
    if (fixed) throw failure(409, fixed);
    const saved = load();
    const entry = kindOf(saved, id);
    if (action === 'draft-change') {
      drafts.write(id, input, entry.kind);
      return read();
    }
    if (action === 'draft-drop') {
      await discard(principal, id, entry.kind === 'fresh');
      return read();
    }
    if (action === 'draft-save') {
      const savedId = entry.kind === 'fresh'
        ? await saveFresh(principal, id, input.overwrite)
        : await saveExisting(principal, entry.id, entry.kind === 'builtin', input.anyway, input.overwrite);
      return { ...read(), saved: savedId };
    }
    if (entry.kind === 'fresh') throw failure(404, '没有这个技能。');
    if (action === 'draft') {
      const kept = saved[entry.id]!;
      drafts.open(entry.id, kept, inUse(kept), entry.kind === 'builtin');
      return { ...read(), saved: entry.id };
    }
    if (action === 'use') {
      await use(entry.id, entry.kind === 'builtin', input.version);
      return read();
    }
    if (action === 'keep') {
      keep(entry.id);
      return read();
    }
    throw failure(400, '技能请求无效。');
  }

  function installedSkill(saved: Saved, id: string): Kept {
    const entry = kindOf(saved, id);
    if (entry.kind === 'fresh') throw failure(404, '没有这个技能。');
    const kept = saved[entry.id]!;
    if (!kept.origin || !kept.official) throw failure(409, '这个技能不是从 AIHub 安装的。');
    return kept;
  }

  function takeShare(id: string, version: string) {
    const fixed = catalog.find(entry => entry.id === id)?.fixed;
    if (fixed) throw failure(409, fixed);
    const saved = load();
    const entry = kindOf(saved, id);
    if (entry.kind === 'fresh') throw failure(404, '没有这个技能。');
    const picked = versionText(saved[entry.id]!, version);
    const built = entry.kind === 'builtin' ? shipped.find(item => item.id === entry.id)! : undefined;
    const name = built?.name ?? picked.name ?? '';
    const when = built?.when ?? picked.when ?? '';
    const note = trimUtf8(built?.note || when, shareNoteMaxBytes);
    const content: SharedSkillContent = { name, when, text: picked.text };
    return { item: entry.id, name, note, version, content };
  }

  function markSkillShare(id: string, version: string, mark: ShareMark): void {
    const saved = load();
    const entry = kindOf(saved, id);
    if (entry.kind === 'fresh') throw failure(404, '没有这个技能。');
    saved[entry.id] = markShared(saved[entry.id]!, version, mark);
    write(saved);
  }

  async function installShare(received: { content: unknown; origin: ShareOrigin }, as?: string): Promise<{ id: string }> {
    const content = parseSharedSkill(received.content);
    const slug = checkedSlug(as ?? received.origin.item);
    const saved = load();
    await ensureNoConflict(saved, slug);
    saved[slug] = { origin: received.origin, official: savedAs(content, new Date(received.origin.at)) };
    await apply(saved);
    return { id: slug };
  }

  function compareShare(id: string, rawContent: unknown): { news: AgentTextChange[]; mine: AgentTextChange[] } {
    const incoming = parseSharedSkill(rawContent);
    const saved = load();
    const kept = installedSkill(saved, id);
    return {
      news: skillChanges(kept.official!, incoming),
      mine: skillChanges(incoming, inUse(kept)),
    };
  }

  async function adoptShare(id: string, rawContent: unknown, nextOrigin: ShareOrigin): Promise<void> {
    const incoming = parseSharedSkill(rawContent);
    const saved = load();
    const kept = installedSkill(saved, id);
    kept.origin = nextOrigin;
    kept.official = savedAs(incoming, new Date(nextOrigin.at));
    delete kept.using;
    delete kept.seen;
    await apply(saved);
  }

  function keepShare(id: string, hash: string): void {
    const saved = load();
    const kept = installedSkill(saved, id);
    kept.origin = { ...kept.origin!, seen: hash };
    write(saved);
  }

  function shareOrigin(id: string): ShareOrigin | undefined {
    const saved = load();
    const entry = kindOf(saved, id);
    return entry.kind === 'custom' ? saved[entry.id]!.origin : undefined;
  }

  const shares = {
    take: (id: string, version: string) => serial(async () => takeShare(id, version)),
    mark: (id: string, version: string, mark: ShareMark) =>
      serial(async () => markSkillShare(id, version, mark)),
    install: (received: { content: unknown; origin: ShareOrigin }, as?: string) =>
      serial(() => installShare(received, as)),
    compare: (id: string, rawContent: unknown) =>
      serial(async () => compareShare(id, rawContent)),
    adopt: (id: string, rawContent: unknown, nextOrigin: ShareOrigin) =>
      serial(() => adoptShare(id, rawContent, nextOrigin)),
    keep: (id: string, hash: string) => serial(async () => keepShare(id, hash)),
    origin: (id: string) => serial(async () => shareOrigin(id)),
  };

  function versions(id: unknown): VersionReply<SkillText> {
    const saved = load();
    const entry = kindOf(saved, id);
    if (entry.kind === 'fresh') throw failure(404, '没有这个技能。');
    const kept = saved[entry.id]!;
    return versionsReply(kept, inUse(kept));
  }

  async function problems(): Promise<SkillProblem[]> {
    await settled;
    return skillProblems(links, home);
  }

  return {
    read, versions, problems, shares,
    readForTryout: (id: string) => readSkillForTryout(id, { drafts, shipped, load, kindOf, inUse }),
    ready: () => settled,
    change: (principal: Principal, input: Record<string, unknown>) => serial(() => change(principal, input)),
    ensure: (principal: Principal, id: unknown) => serial(async () => {
      drafts.dir(id);
      await eraseTryouts?.(principal, id as string);
      return await chats.ensure(principal, id);
    }),
  };
}
