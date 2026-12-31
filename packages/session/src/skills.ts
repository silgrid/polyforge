import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { object as record, type Agent, type Skill, type SkillDraft, type SkillsReply, type Versions as VersionReply } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { writeFileAtomic } from '@polyforge/settings';
import { createDraftChats } from './draft-chat.ts';
import { linkSessionSkills, type SkillLink } from './session-skills.ts';
import { draftIds, openDraft, readDraftBase, readDraftText, removeDraft, skillAuthoring, skillDraftDir, writeDraftText, type SkillBase } from './skill-drafts.ts';
import type { Harness, SessionStore } from './store.ts';
import { createVersions, linesBetween, type Versions as KeptVersions } from './versions.ts';

type SkillText = { text: string };
type Saved = Record<string, KeptVersions<SkillText>>;
type CatalogEntry = { id: string; name: string; note: string; fixed?: string };
type Official = { header: string; body: string; when: string };

const catalog: readonly CatalogEntry[] = [
  { id: 'ticket-talk', name: '聊票', note: '把一个想法或工单聊清楚，写成带验收的方案' },
  { id: 'output-format', name: '回复格式', note: '规定会话怎么把结果说给用户听' },
  { id: 'lane-authoring', name: '写工作流', note: '新建、修改、校验和试跑工作流车道' },
  { id: 'agent-authoring', name: '写智能体', note: '和用户聊清楚，写好智能体的提示词和设置' },
  { id: 'project-onboarding', name: '接入项目', note: '给代码仓库配好工作流要跑的检查' },
  { id: 'polyforge', name: '用 Polyforge', note: '把用户的话路由到对的 pf 命令',
    fixed: '这是主机的路由技能：pf 命令和主机行为按它来，改坏了会话会认错命令，所以只能看。' },
  { id: 'polyforge-feedback', name: '反馈问题', note: '收集信息和日志，把问题或建议反馈给维护者',
    fixed: '反馈要和主机、polyforge-feedback 的格式对得上，改坏了提不出可用的报告，所以只能看。' },
];

function splitSkill(raw: string): { header: string; body: string } {
  const match = /^---\n[\s\S]*?\n---\n/.exec(raw);
  if (!match) return { header: '', body: raw };
  const header = match[0];
  const rest = raw.slice(header.length);
  return { header, body: rest.startsWith('\n') ? rest.slice(1) : rest };
}

function descriptionOf(header: string): string {
  const raw = /^description:\s*(.*)$/m.exec(header)?.[1]?.trim() ?? '';
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try { return JSON.parse(raw) as string; }
    catch { return raw.slice(1, -1); }
  }
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replaceAll("''", "'");
  return raw;
}

const renderSkill = (header: string, text: string) => header ? `${header}\n${text}` : text;

function checkedBody(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || Array.from(value).length > 20_000) throw failure(400, '正文须有 1 到 20000 个字。');
  return value;
}

function standing(text: string, base: SkillBase | undefined, present: string, version: string | undefined) {
  if (text === present || (base && text === base.text)) return { untouched: true as const };
  const began = base && base.version === version && base.text === present;
  return began ? {} : { moved: true as const };
}

export function createSkills<Principal>({ state, skill, home, store, start, archive, restore, erase }: {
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
  const officialRoot = skill ? dirname(skill) : undefined;
  const skillVersions = createVersions<SkillText>({
    pick: ({ text }) => ({ text }),
    changes: (before, after) => before.text === after.text ? [] : [{ part: 'text', lines: linesBetween(before.text, after.text) }],
  });
  const { addVersion, versionText, withOfficial, versionsReply } = skillVersions;

  function readSaved(): Saved {
    try {
      const raw = record(JSON.parse(readFileSync(file, 'utf8')));
      if (!raw) throw new Error('not an object');
      return raw as Saved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw failure(500, `技能的设置读不出来，没有改动它：${file}`);
    }
  }

  function write(saved: Saved): void {
    try { writeFileAtomic(file, `${JSON.stringify(saved, null, 2)}\n`); }
    catch { throw failure(503, '无法保存技能。'); }
  }

  function officialOf(id: string): Official | undefined {
    if (!officialRoot) return undefined;
    let raw: string;
    try { raw = readFileSync(join(officialRoot, id, 'SKILL.md'), 'utf8'); }
    catch { return undefined; }
    const { header, body } = splitSkill(raw);
    return { header, body, when: descriptionOf(header) };
  }

  function load(): Saved {
    const saved = readSaved();
    const present: Saved = {};
    for (const entry of catalog) {
      const official = officialOf(entry.id);
      if (!official) continue;
      present[entry.id] = withOfficial(saved[entry.id] ?? {}, { text: official.body });
    }
    return present;
  }

  function entryOf(id: unknown): { entry: CatalogEntry; official: Official } {
    const entry = catalog.find(row => row.id === id);
    const official = entry && officialOf(entry.id);
    if (!entry || !official) throw failure(404, '没有这个技能。');
    return { entry, official };
  }

  function currentText(kept: KeptVersions<SkillText>, official: Official): string {
    return kept.using ? versionText(kept, kept.using).text : official.body;
  }

  function draftDir(id: unknown): string {
    const found = draftIds(state).find(name => name === id);
    if (!found) throw failure(404, '这份草稿已经不在了。');
    return skillDraftDir(state, found);
  }

  function shownPath(target: string): string {
    if (!home) return target;
    const rel = relative(home, target);
    return rel.startsWith('..') ? target : `~/${rel}`;
  }

  function draftOf(id: string, saved: Saved): SkillDraft {
    const { official } = entryOf(id);
    const kept = saved[id]!;
    const text = readDraftText(state, id) ?? '';
    const base = readDraftBase(state, id);
    const present = currentText(kept, official);
    const { untouched, moved } = standing(text, base, present, kept.using);
    return { id, text, ...(untouched && { untouched }), ...(moved && { moved }) };
  }

  function listDrafts(saved: Saved): SkillDraft[] {
    const present = new Set(draftIds(state));
    return catalog.filter(entry => present.has(entry.id) && saved[entry.id]).map(entry => draftOf(entry.id, saved));
  }

  let latestLinks: SkillLink[] = [];

  function read(): SkillsReply {
    const saved = load();
    const skills: Skill[] = [];
    for (const entry of catalog) {
      const official = officialOf(entry.id);
      if (!official) continue;
      const kept = saved[entry.id]!;
      const links = latestLinks.filter(link => basename(link.target) === entry.id);
      const places = links.filter(link => link.outcome === 'kept').map(link => shownPath(link.target));
      const unlinked = links.filter(link => link.outcome === 'failed')
        .map(link => ({ place: shownPath(link.target), why: link.why ?? '链接没换成' }));
      skills.push({
        id: entry.id, name: entry.name, note: entry.note, when: official.when, text: currentText(kept, official),
        ...(kept.using && { version: kept.using }),
        ...(kept.seen && { news: true as const }),
        ...(entry.fixed && { fixed: entry.fixed }),
        ...(places.length && { places }),
        ...(unlinked.length && { unlinked }),
      });
    }
    return { skills, drafts: listDrafts(saved) };
  }

  function writeLocal(id: string, header: string, text: string): void {
    const dir = join(state, 'skills', id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(join(dir, 'SKILL.md'), renderSkill(header, text));
  }

  function removeLocal(id: string): void {
    rmSync(join(state, 'skills', id), { recursive: true, force: true });
  }

  function writeLocals(saved: Saved): void {
    for (const entry of catalog) {
      const kept = saved[entry.id];
      if (!kept?.using) { removeLocal(entry.id); continue; }
      const official = officialOf(entry.id);
      if (!official) continue;
      writeLocal(entry.id, official.header, versionText(kept, kept.using).text);
    }
  }

  async function relink(saved: Saved): Promise<void> {
    if (!skill || !home) { latestLinks = []; return; }
    const local: Record<string, string | undefined> = {};
    for (const entry of catalog) if (saved[entry.id]?.using) local[entry.id] = join(state, 'skills', entry.id);
    latestLinks = await linkSessionSkills({ skill, home, state, local });
  }

  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(task: () => Promise<T> | T): Promise<T> {
    const next = tail.then(task);
    tail = next.catch(() => undefined);
    return next;
  }

  async function settleOnce(): Promise<void> {
    if (!skill) { latestLinks = []; return; }
    const saved = load();
    write(saved);
    writeLocals(saved);
    await relink(saved);
  }
  const ready = serial(settleOnce).catch(() => undefined);

  const draftChats = createDraftChats<Principal>({ store, home: id => skillDraftDir(state, id), dir: draftDir,
    authoring: skillAuthoring, start, archive, restore, erase });

  function open(id: unknown): string {
    const { entry, official } = entryOf(id);
    if (entry.fixed) throw failure(409, entry.fixed);
    if (draftIds(state).includes(entry.id)) return entry.id;
    const kept = load()[entry.id]!;
    openDraft(state, entry.id, { text: currentText(kept, official), ...(kept.using && { version: kept.using }) });
    return entry.id;
  }

  function complete(id: unknown, anyway: unknown): { entry: CatalogEntry; text: string } {
    const { entry, official } = entryOf(id);
    if (entry.fixed) throw failure(409, entry.fixed);
    draftDir(id);
    const kept = load()[entry.id]!;
    const present = currentText(kept, official);
    const text = readDraftText(state, entry.id) ?? '';
    const { moved } = standing(text, readDraftBase(state, entry.id), present, kept.using);
    if (moved && anyway !== true) throw failure(409, '开始编辑以后，在用的内容换过了，没有保存。');
    return { entry, text: checkedBody(text) };
  }

  async function save(principal: Principal, id: unknown, anyway: unknown): Promise<SkillsReply> {
    const { entry, text } = complete(id, anyway);
    const { official } = entryOf(entry.id);
    await draftChats.putAway(principal, entry.id);
    const saved = load();
    const kept = saved[entry.id]!;
    if (currentText(kept, official) !== text) saved[entry.id] = addVersion(kept, { text });
    write(saved);
    writeLocals(saved);
    await relink(saved);
    removeDraft(state, entry.id);
    return { ...read(), saved: entry.id };
  }

  async function use(id: unknown, version: unknown): Promise<SkillsReply> {
    const { entry } = entryOf(id);
    if (entry.fixed) throw failure(409, entry.fixed);
    const saved = load();
    const kept = saved[entry.id]!;
    const back = version === undefined;
    if (!back) versionText(kept, version);
    if (back) {
      delete kept.using;
      delete kept.seen;
    } else {
      kept.using = version as string;
    }
    write(saved);
    writeLocals(saved);
    await relink(saved);
    return read();
  }

  function change(principal: Principal, input: Record<string, unknown>): Promise<SkillsReply> {
    return serial(async () => {
      const { action, id } = input;
      if (!['draft', 'draft-drop', 'keep', 'draft-change', 'draft-save', 'use'].includes(action as string)) {
        throw failure(400, '技能请求无效。');
      }
      if (action === 'draft') {
        const opened = open(id);
        return { ...read(), saved: opened };
      }
      if (action === 'draft-change') {
        const { entry } = entryOf(id);
        if (entry.fixed) throw failure(409, entry.fixed);
        draftDir(id);
        writeDraftText(state, entry.id, checkedBody(input.text));
        return read();
      }
      if (action === 'draft-save') return await save(principal, id, input.anyway);
      if (action === 'draft-drop') {
        const { entry } = entryOf(id);
        if (entry.fixed) throw failure(409, entry.fixed);
        draftDir(id);
        await draftChats.putAway(principal, entry.id);
        removeDraft(state, entry.id);
        return read();
      }
      if (action === 'use') return await use(id, input.version);
      const { entry } = entryOf(id);
      if (entry.fixed) throw failure(409, entry.fixed);
      const saved = load();
      delete saved[entry.id]!.seen;
      write(saved);
      return read();
    });
  }

  function versions(id: unknown): VersionReply<SkillText> {
    const { entry, official } = entryOf(id);
    const kept = load()[entry.id]!;
    return versionsReply(kept, { text: currentText(kept, official) });
  }

  return {
    read, change, versions,
    ensure: (principal: Principal, id: unknown) => draftChats.ensure(principal, id),
    links: () => latestLinks,
    ready: () => ready,
  };
}
