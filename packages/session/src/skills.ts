import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { object as record, type Agent, type AgentTextChange, type Skill, type SkillDraft, type SkillsReply, type SkillText, type Versions as VersionReply } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { writeFileAtomic } from '@polyforge/settings';
import { createDraftChats } from './draft-chat.ts';
import { textIn } from './draft-files.ts';
import { findSkillConflicts, linkSessionSkills, skillProblems, unlinkCustomSkill, type SkillLink, type SkillProblem } from './session-skills.ts';
import { createSkillDrafts, skillAuthoring, type SkillInUse, type SkillSaveLookup } from './skill-drafts.ts';
import type { Harness, SessionStore } from './store.ts';
import { createVersions, linesBetween, type Versions } from './versions.ts';

type Kept = Versions<SkillText>;
type Saved = Record<string, Kept>;
type CatalogEntry = { id: string; name: string; note: string; fixed?: string };
type Shipped = CatalogEntry & { header: string; body: string; when: string };

const catalog: readonly CatalogEntry[] = [
  { id: 'ticket-talk', name: '聊票', note: '把想法聊清楚，写成工单' },
  { id: 'output-format', name: '回复格式', note: 'AI 给你的回复写成什么样' },
  { id: 'lane-authoring', name: '写工作流', note: '新建、修改和试跑工作流' },
  { id: 'agent-authoring', name: '写智能体', note: '聊清楚要它做什么，写好提示词' },
  { id: 'project-onboarding', name: '接入项目', note: '给仓库配好每张票要跑的检查' },
  { id: 'polyforge', name: '用 Polyforge', note: '教 AI 用 pf 命令',
    fixed: '不能改：它教 AI 用 pf 命令，要和主机的版本对得上，改了 AI 会跑错命令。' },
  { id: 'polyforge-feedback', name: '反馈问题', note: '把 Polyforge 的问题提给维护者',
    fixed: '不能改：它会把内容发到公开的地方，去掉私人信息、先给你看这几步不能少。' },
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

const { sameText, overwriteTarget, saveChoice, addVersion, replaceVersion, versionText, withOfficial, versionsReply } = createVersions<SkillText>({
  pick: pickText,
  changes: skillChanges,
});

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

function inUse(kept: Kept): SkillInUse {
  const content = kept.using ? versionText(kept, kept.using) : kept.official!;
  return { ...pickText(content), ...(kept.using && { version: kept.using }) };
}

function lookupOf(kept: Kept, present: SkillInUse): SkillSaveLookup {
  return {
    saveChoice: began => saveChoice(kept, began, present),
    overwriteTarget: began => overwriteTarget(kept, began, present),
  };
}

export function createSkills<Principal>({ state, skill, home = '', store, start, archive, restore, erase }: {
  state: string;
  skill?: string;
  home?: string;
  store: SessionStore;
  start(agent: Agent): Promise<{ harness: Harness; start: Parameters<SessionStore['create']>[2] }>;
  archive(principal: Principal, id: string): Promise<unknown>;
  restore(principal: Principal, id: string): Promise<unknown>;
  erase(principal: Principal, id: string): Promise<unknown>;
}) {
  const file = join(state, 'skills.json');
  const shipped = skill && home ? shippedIn(dirname(skill)) : [];
  const drafts = createSkillDrafts(state, sameText);
  const chats = createDraftChats<Principal>({ store, home: drafts.home, dir: drafts.dir, authoring: skillAuthoring, start, archive, restore, erase });
  let links: SkillLink[] = [];

  function readSaved(): Saved {
    try {
      const saved = record(JSON.parse(textIn(file) ?? '{}'));
      if (saved) return saved as Saved;
    } catch {}
    throw failure(500, `技能的设置读不出来，没有改动它：${file}`);
  }

  function load(): Saved {
    const saved = readSaved();
    for (const { id, body } of shipped) saved[id] = withOfficial(saved[id] ?? {}, { text: body });
    return saved;
  }

  function customIdsOf(saved: Saved): string[] {
    return Object.keys(saved).filter(id => !catalogIds.has(id));
  }

  function write(saved: Saved): void {
    try { writeFileAtomic(file, `${JSON.stringify(saved, null, 2)}\n`); }
    catch { throw failure(503, '无法保存技能。'); }
  }

  async function apply(saved: Saved): Promise<void> {
    write(saved);
    for (const { id, header } of shipped) {
      const dir = join(state, 'skills', id);
      const { text, version } = inUse(saved[id]!);
      if (version) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileAtomic(join(dir, 'SKILL.md'), `${header}\n${text}`);
      } else {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const custom = customIdsOf(saved);
    for (const id of custom) {
      const dir = join(state, 'skills', id);
      const { text, when = '' } = inUse(saved[id]!);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileAtomic(join(dir, 'SKILL.md'), `${customHeader(id, when)}\n${text}`);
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

  const settled = serial(async () => {
    const saved = load();
    if (shipped.length || customIdsOf(saved).length) await apply(saved);
  }).catch(() => undefined);

  function entryOf(saved: Saved, id: unknown): { id: string; builtin: boolean; fixed?: string } {
    const built = shipped.find(entry => entry.id === id);
    if (built) return { id: built.id, builtin: true, fixed: built.fixed };
    if (typeof id === 'string' && !catalogIds.has(id) && Object.hasOwn(saved, id)) return { id, builtin: false };
    throw failure(404, '没有这个技能。');
  }

  function skillRow(id: string, builtin: boolean, fields: { name: string; note: string; when: string; text: string; version?: string; fixed?: string },
    kept: Kept, problems: SkillProblem[]): Skill {
    const own = problems.filter(({ skill: name }) => name === id).map(row => ({ ...row, place: `${row.place}/${id}` }));
    const places = own.filter(({ outcome }) => outcome === 'kept').map(({ place }) => place);
    const unlinked = own.filter(({ outcome }) => outcome === 'failed').map(({ place, why }) => ({ place, why: why! }));
    return {
      id, builtin, name: fields.name, note: fields.note, when: fields.when, text: fields.text,
      ...(fields.version && { version: fields.version }),
      ...(kept.seen && { news: true }),
      ...(fields.fixed && { fixed: fields.fixed }),
      ...(places.length && { places }),
      ...(unlinked.length && { unlinked }),
    };
  }

  function read(): SkillsReply {
    const saved = load();
    const problems = skillProblems(links, home);
    const builtinRows = shipped.map(({ id, name, note, when, fixed }) => {
      const kept = saved[id]!;
      const { text, version } = inUse(kept);
      return skillRow(id, true, { name, note, when, text, version, fixed }, kept, problems);
    });
    const customRows = customIdsOf(saved).map(id => {
      const kept = saved[id]!;
      const { name = '', when = '', text, version } = inUse(kept);
      return skillRow(id, false, { name, note: '', when, text, version }, kept, problems);
    });
    const skills = [...builtinRows, ...customRows];
    const byId = new Map(skills.map(row => [row.id, row]));
    const draftRows: SkillDraft[] = [];
    for (const id of drafts.ids()) {
      const existing = byId.get(id);
      if (existing) {
        const kept = saved[id]!;
        const present = inUse(kept);
        draftRows.push(drafts.read(id, present, existing.builtin, lookupOf(kept, present)));
      } else if (!catalogIds.has(id)) {
        draftRows.push(drafts.readFresh(id));
      }
    }
    return { skills, drafts: draftRows };
  }

  async function ensureNoConflict(saved: Saved, slug: string): Promise<void> {
    if (catalogIds.has(slug)) throw failure(409, `调用名「${slug}」和自带技能重名，请换一个。`);
    if (Object.hasOwn(saved, slug)) throw failure(409, `调用名「${slug}」和已有自建技能重名，请换一个。`);
    if (!home) return;
    const conflicts = await findSkillConflicts(home, slug);
    if (conflicts.length) throw failure(409, `调用名「${slug}」已被占用（${conflicts.join('、')}），请换一个。`);
  }

  async function saveFresh(principal: Principal, draftId: string, overwrite: unknown): Promise<string> {
    const first = drafts.prepareFreshSave(draftId, overwrite);
    await ensureNoConflict(load(), first.slug);
    await chats.putAway(principal, draftId);
    const { slug, text } = drafts.prepareFreshSave(draftId, overwrite);
    const saved = load();
    await ensureNoConflict(saved, slug);
    saved[slug] = addVersion({}, text);
    await apply(saved);
    drafts.remove(draftId);
    return slug;
  }

  async function saveExisting(principal: Principal, id: string, builtin: boolean, anyway: unknown, overwrite: unknown): Promise<string> {
    const before = load()[id]!;
    const presentBefore = inUse(before);
    drafts.prepareExistingSave(id, presentBefore, builtin, lookupOf(before, presentBefore), anyway, overwrite);
    await chats.putAway(principal, id);
    const saved = load();
    const kept = saved[id]!;
    const present = inUse(kept);
    const prepared = drafts.prepareExistingSave(id, present, builtin, lookupOf(kept, present), anyway, overwrite);
    if (prepared.text !== undefined) {
      saved[id] = prepared.overwrite ? replaceVersion(kept, prepared.text) : addVersion(kept, prepared.text);
    }
    await apply(saved);
    drafts.remove(id);
    return id;
  }

  async function discard(principal: Principal, id: string, fresh: boolean): Promise<void> {
    drafts.dir(id);
    if (fresh) await chats.eraseChats(principal, id);
    else await chats.putAway(principal, id);
    drafts.remove(id);
  }

  async function use(id: string, builtin: boolean, version: unknown): Promise<void> {
    const saved = load();
    const kept = saved[id]!;
    if (builtin && version === undefined) {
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

  async function removeSkill(principal: Principal, id: string): Promise<void> {
    if (catalogIds.has(id)) throw failure(400, '内置的技能不能删除。');
    const saved = load();
    if (!Object.hasOwn(saved, id)) throw failure(404, '没有这个技能。');
    await chats.eraseChats(principal, id);
    if (home) await unlinkCustomSkill(home, state, id);
    rmSync(join(state, 'skills', id), { recursive: true, force: true });
    delete saved[id];
    write(saved);
    links = links.filter(link => basename(link.target) !== id);
    if (drafts.ids().includes(id)) drafts.remove(id);
  }

  function refuseFixed(id: unknown): void {
    const built = shipped.find(entry => entry.id === id);
    if (built?.fixed) throw failure(409, built.fixed);
  }

  async function change(principal: Principal, input: Record<string, unknown>): Promise<SkillsReply> {
    const { action, id } = input;
    if (action === 'draft' && id === undefined) {
      const saved = load();
      const known = new Set([...catalogIds, ...Object.keys(saved)]);
      return { ...read(), saved: drafts.openFresh(known) };
    }
    if (action === 'delete') {
      if (typeof id !== 'string') throw failure(404, '没有这个技能。');
      await removeSkill(principal, id);
      return read();
    }
    refuseFixed(id);
    if (action === 'draft-change' || action === 'draft-save' || action === 'draft-drop') {
      drafts.dir(id);
      const saved = load();
      const isBuiltin = shipped.some(entry => entry.id === id);
      const isCustom = !isBuiltin && typeof id === 'string' && !catalogIds.has(id) && Object.hasOwn(saved, id);
      const fresh = !isBuiltin && !isCustom;
      if (action === 'draft-change') {
        drafts.write(id as string, input, isBuiltin ? 'builtin' : isCustom ? 'custom' : 'fresh');
        return read();
      }
      if (action === 'draft-drop') {
        await discard(principal, id as string, fresh);
        return read();
      }
      const savedId = fresh
        ? await saveFresh(principal, id as string, input.overwrite)
        : await saveExisting(principal, id as string, isBuiltin, input.anyway, input.overwrite);
      return { ...read(), saved: savedId };
    }
    const saved = load();
    const entry = entryOf(saved, id);
    switch (action) {
      case 'draft': {
        const kept = saved[entry.id]!;
        const present = inUse(kept);
        drafts.open(entry.id, present, entry.builtin, lookupOf(kept, present));
        return { ...read(), saved: entry.id };
      }
      case 'use': await use(entry.id, entry.builtin, input.version); return read();
      case 'keep': keep(entry.id); return read();
      default: throw failure(400, '技能请求无效。');
    }
  }

  function versions(id: unknown): VersionReply<SkillText> {
    const saved = load();
    const entry = entryOf(saved, id);
    const kept = saved[entry.id]!;
    return versionsReply(kept, inUse(kept));
  }

  async function problems(): Promise<SkillProblem[]> {
    await settled;
    return skillProblems(links, home);
  }

  return {
    read, versions, problems,
    ready: () => settled,
    change: (principal: Principal, input: Record<string, unknown>) => serial(() => change(principal, input)),
    ensure: (principal: Principal, id: unknown) => serial(async () => await chats.ensure(principal, id)),
  };
}
