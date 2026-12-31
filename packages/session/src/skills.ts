import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { object as record, type Agent, type Skill, type SkillsReply, type Versions as VersionReply } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { writeFileAtomic } from '@polyforge/settings';
import { createDraftChats } from './draft-chat.ts';
import { textIn } from './draft-files.ts';
import { linkSessionSkills, skillProblems, type SkillLink, type SkillProblem } from './session-skills.ts';
import { createSkillDrafts, skillAuthoring } from './skill-drafts.ts';
import type { Harness, SessionStore } from './store.ts';
import { createVersions, linesBetween, type Versions } from './versions.ts';

type SkillText = { text: string };
type Kept = Versions<SkillText>;
type Saved = Record<string, Kept>;
type CatalogEntry = { id: string; name: string; note: string; fixed?: string };
type Shipped = CatalogEntry & { header: string; body: string; when: string };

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

const { addVersion, versionText, withOfficial, versionsReply } = createVersions<SkillText>({
  pick: ({ text }) => ({ text }),
  changes: (before, after) => before.text === after.text ? [] : [{ part: 'text', lines: linesBetween(before.text, after.text) }],
});

function descriptionOf(header: string): string {
  const written = /^description: *(.*)$/m.exec(header)?.[1] ?? '';
  return written.startsWith('"') ? JSON.parse(written) : written;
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

function inUse(kept: Kept): { text: string; version?: string } {
  const { text } = kept.using ? versionText(kept, kept.using) : kept.official!;
  return { text, version: kept.using };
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
  const drafts = createSkillDrafts(state);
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
    const changed = Object.keys(saved).filter(id => saved[id]!.using);
    links = await linkSessionSkills({ skill: skill!, home, state, changed });
  }

  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const next = tail.then(task);
    tail = next.catch(() => undefined);
    return next;
  }

  const settled = serial(async () => {
    if (shipped.length) await apply(load());
  }).catch(() => undefined);

  function shippedOf(id: unknown): Shipped {
    const found = shipped.find(entry => entry.id === id);
    if (!found) throw failure(404, '没有这个技能。');
    return found;
  }

  function read(): SkillsReply {
    const saved = load();
    const problems = skillProblems(links, home);
    const skills = shipped.map(({ id, name, note, when, fixed }): Skill => {
      const { text, version } = inUse(saved[id]!);
      const own = problems.filter(({ skill }) => skill === id).map(row => ({ ...row, place: `${row.place}/${id}` }));
      const places = own.filter(({ outcome }) => outcome === 'kept').map(({ place }) => place);
      const unlinked = own.filter(({ outcome }) => outcome === 'failed').map(({ place, why }) => ({ place, why: why! }));
      return {
        id, name, note, when, text,
        ...(version && { version }),
        ...(saved[id]!.seen && { news: true }),
        ...(fixed && { fixed }),
        ...(places.length && { places }),
        ...(unlinked.length && { unlinked }),
      };
    });
    const open = drafts.ids();
    return { skills, drafts: skills.filter(({ id }) => open.includes(id)).map(row => drafts.read(row.id, row)) };
  }

  async function save(principal: Principal, id: string, anyway: unknown): Promise<void> {
    drafts.changedText(id, inUse(load()[id]!), anyway);
    await chats.putAway(principal, id);
    const saved = load();
    const text = drafts.changedText(id, inUse(saved[id]!), anyway);
    if (text !== undefined) saved[id] = addVersion(saved[id]!, { text });
    await apply(saved);
    drafts.remove(id);
  }

  async function discard(principal: Principal, id: string): Promise<void> {
    drafts.dir(id);
    await chats.putAway(principal, id);
    drafts.remove(id);
  }

  async function use(id: string, version: unknown): Promise<void> {
    const saved = load();
    const kept = saved[id]!;
    if (version === undefined) {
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

  async function change(principal: Principal, input: Record<string, unknown>): Promise<SkillsReply> {
    const { id, fixed } = shippedOf(input.id);
    if (fixed) throw failure(409, fixed);
    switch (input.action) {
      case 'draft': drafts.open(id, inUse(load()[id]!)); break;
      case 'draft-change': drafts.write(id, input.text); break;
      case 'draft-save': await save(principal, id, input.anyway); break;
      case 'draft-drop': await discard(principal, id); break;
      case 'use': await use(id, input.version); break;
      case 'keep': keep(id); break;
      default: throw failure(400, '技能请求无效。');
    }
    const opened = input.action === 'draft' || input.action === 'draft-save';
    return { ...read(), ...(opened && { saved: id }) };
  }

  function versions(id: unknown): VersionReply<SkillText> {
    const kept = load()[shippedOf(id).id]!;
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
