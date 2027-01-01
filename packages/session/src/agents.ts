import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  handoverRanges, inRange, isCandidateHarness, object as record, rangeText, readPicks, sameModel,
  type Agent, type AgentHandover, type AgentModel, type AgentPicks, type AgentText, type AgentTextChange, type AgentVersions,
  type SharedAgentContent, type ShareMark, type ShareOrigin,
} from '@polyforge/contract';
import { errorText, failure, PfError } from '@polyforge/kernel';
import { writeFileAtomic } from '@polyforge/settings';
import { presetIds } from './access/index.ts';
import { copyRetiredDraft, migrateRetiredBuiltins, moveRetiredDraftChats } from './agent-retire.ts';
import { agentAuthoringId } from './internal-session.ts';
import { liaison, liaisonAgent, liaisonPicks } from './liaison-agent.ts';
import type { SessionStore } from './store.ts';
import { checkedText, createVersions, linesBetween, type Versions } from './versions.ts';

export { agentAuthoringId, liaisonAgent };

/** `handoverSince`: when `handover` last changed. `duty`: the session on duty in each workspace; there while 长期值守 is on. */
export type AgentSettings = {
  picks?: AgentPicks;
  callable?: boolean;
  public?: boolean;
  duty?: Record<string, string>;
  handover?: AgentHandover;
  handoverSince?: number;
};
type Settings = AgentSettings;
export type OwnAgent = Pick<Agent, 'id' | 'name'> & AgentText & Settings & { origin?: ShareOrigin };
export type Official = OwnAgent & Pick<Agent, 'fixed'>;
export type BuiltinAgent = Partial<AgentText> & Settings;
export type MigrationMark = { retiredBuiltins?: boolean };
type Saved = {
  builtin: Record<string, BuiltinAgent>;
  own: OwnAgent[];
  versions: Record<string, Versions<AgentText>>;
  migrated?: MigrationMark;
};
/** `versions` and `migrated` lie in `builtin`: an older host keeps an entry it does not know there and nowhere else. */
type SavedFile = {
  builtin: Saved['builtin'] & { versions?: Saved['versions']; migrated?: MigrationMark };
  own: OwnAgent[];
};

export type AgentContent = Omit<Agent, 'builtin' | 'version' | 'news' | 'fixed' | 'origin' | 'shared'>;

export function textOf({ note, prompt, opening, openings }: AgentText): AgentText {
  return { note, prompt, ...(opening && { opening }), ...(openings && { openings }) };
}

function changesBetween(before: AgentText, after: AgentText): AgentTextChange[] {
  const old: Record<string, string | undefined> = { ...before.openings, ...before, openings: undefined };
  const next: Record<string, string | undefined> = { ...after.openings, ...after, openings: undefined };
  const projects = Object.keys({ ...before.openings, ...after.openings });
  return ['note', 'opening', ...projects, 'prompt']
    .filter(part => (old[part] ?? '') !== (next[part] ?? ''))
    .map(part => ({ part, lines: linesBetween(old[part], next[part]) }));
}

const agentVersions = createVersions<AgentText>({ pick: textOf, changes: changesBetween });
export const sameText = agentVersions.sameText;
export const agentSaveChoice = agentVersions.saveChoice;
export const requireAgentOverwrite = agentVersions.requireOverwrite;
const {
  savedAs, namesOf, addVersion, replaceVersion, markShared, sharedMarks, versionText, withPresent, withOfficial, versionsReply,
} = agentVersions;

const reusableAgentId = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

export const maxAgentRequestBytes = 256 * 1024;

const officials: Official[] = [liaison];
export const officialOf = (id: unknown) => officials.find(agent => agent.id === id);

const length = (text: string) => Array.from(text).length;

function said(value: unknown): value is string {
  if (typeof value !== 'string' || length(value) > 2000) throw failure(400, '开场消息最多 2000 个字。');
  return value.trim() !== '';
}

function line(name: 'messages' | 'megabytes', label: string, value: unknown) {
  if (value === undefined) return {};
  if (!inRange(handoverRanges[name], value)) throw failure(400, `${label}（handover.${name}）不对。${rangeText(handoverRanges[name])}`);
  return { [name]: value };
}

/** Files up to v0.3 name one model by three fields: delete with the first release after it. */
const modelsIn = ({ models, harness, model, effort }: Record<string, unknown>) => models ?? (harness || model || effort ? [{ harness, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }] : []);
export function renewed({ access, ...picks }: AgentPicks): AgentPicks {
  const models = modelsIn(picks) as AgentModel[];
  return { ...(models.length > 0 && { models }), ...(access && { access }) };
}

export const agentFields = {
  name(value: unknown) {
    const name = typeof value === 'string' ? value.trim() : '';
    if (!name || length(name) > 60 || /\p{Cc}/u.test(name)) throw failure(400, '名字须为一行文字，1 到 60 个字。');
    return { name };
  },
  note(value: unknown) {
    const note = typeof value === 'string' ? value.trim() : undefined;
    if (note === undefined || length(note) > 120 || /\p{Cc}/u.test(note)) throw failure(400, '说明须为一行文字，最多 120 个字。');
    return { note };
  },
  prompt: (value: unknown) => ({ prompt: checkedText('提示词', value) }),
  opening: (value: unknown): Pick<Agent, 'opening'> => said(value) ? { opening: value } : {},
  openings(value: unknown): Pick<Agent, 'openings'> {
    const rows = record(value);
    if (!rows) throw failure(400, '各个项目的开场消息要写成 {"AIHub/项目名": 文字}。');
    const written = Object.entries(rows).filter((row): row is [string, string] => said(row[1]));
    return written.length ? { openings: Object.fromEntries(written) } : {};
  },
  callable(value: unknown) {
    if (typeof value !== 'boolean') throw failure(400, '「会话可以自己派它」（callable）只能写 true 或 false。');
    return { callable: value };
  },
  public(value: unknown) {
    if (typeof value !== 'boolean') throw failure(400, '公开状态无效。');
    return { public: value };
  },
  onDuty(value: unknown): Pick<Agent, 'onDuty'> {
    if (typeof value !== 'boolean') throw failure(400, '长期值守（onDuty）只能写 true 或 false。');
    return value ? { onDuty: true } : {};
  },
  handover(value: unknown): Pick<Agent, 'handover'> {
    const written = record(value);
    if (!written) throw failure(400, '交接条件要写成 {"auto": false, "messages": 3000, "megabytes": 0}，三项都可以不写。');
    const { auto, messages, megabytes } = written;
    if (auto !== undefined && typeof auto !== 'boolean') throw failure(400, '会话自动交接（handover.auto）只能写 true 或 false。');
    const handover = { ...(auto !== undefined && { auto }), ...line('messages', '消息条数', messages), ...line('megabytes', '文件大小', megabytes) };
    return Object.keys(handover).length ? { handover } : {};
  },
  picks(value: unknown) {
    const { access, ...written } = record(value) ?? {}, given = modelsIn(written);
    const models = Array.isArray(given) ? given.map((row): AgentModel | undefined => {
      const { harness, model, effort } = record(row) ?? {}, requested = isCandidateHarness(harness) ? readPicks({ model, effort }, harness) : undefined;
      return requested && { harness: harness as AgentModel['harness'], ...requested };
    }) : [undefined];
    if (!models.every(row => row !== undefined) || (access !== undefined && !presetIds.some(id => id === access))) throw failure(400, '智能体的设置无效。');
    if (models.some((row, at) => models.findIndex(other => other.harness === row.harness && sameModel(other.model, row.model)) !== at)) throw failure(400, '同一个模型写了两次。');
    return { picks: { ...(models.length > 0 && { models }), ...(access ? { access } : {}) } as AgentPicks };
  },
};

export function editOf<Fields extends Record<string, (value: unknown) => object>>(fields: Fields, change: unknown) {
  const [[key, value] = ['', undefined], ...more] = Object.entries(record(change) ?? {});
  if (!Object.hasOwn(fields, key) || more.length) throw failure(400, '智能体请求无效。');
  return fields[key]!(value) as ReturnType<Fields[keyof Fields]>;
}

export const promptOf = ({ prompt, fixed }: Pick<Agent, 'prompt' | 'fixed'>) => fixed ? `${prompt}\n\n${fixed}` : prompt;

export function refuseFixed(id: unknown, edited: object): void {
  if (id !== liaisonAgent) return;
  const { access = 'look' } = (edited as { picks?: AgentPicks }).picks ?? {};
  const free = ['prompt', 'note', 'picks'].some(name => name in edited);
  if (!free || access !== 'look') throw failure(409, '联络员只能改提示词、一句说明和模型。');
}

function withoutOfficial(settings: Settings, official: OwnAgent): Settings {
  const usual: Settings = { picks: {}, callable: false, ...official };
  const changed = Object.entries(settings).filter(([name, value]) => !isDeepStrictEqual(value, usual[name as keyof Settings]));
  return Object.fromEntries(changed);
}

function parseSharedAgent(raw: unknown): SharedAgentContent {
  const data = record(raw);
  if (!data) throw failure(400, '智能体内容读不懂（要写成一个对象）。');
  const { note } = agentFields.note(data.note ?? '');
  const { prompt } = agentFields.prompt(data.prompt);
  const { opening } = data.opening === undefined ? {} : agentFields.opening(data.opening);
  return { note, prompt, ...(opening && { opening }) };
}

function chooseAgentId(candidate: string, saved: Saved): string {
  const taken = officialOf(candidate) || saved.own.some(row => row.id === candidate);
  return reusableAgentId.test(candidate) && !taken ? candidate : randomUUID();
}

/** A host without versions would open the liaison with its user's half alone. Delete with the text in `builtin`. */
const textForOldHosts = ({ fixed }: Official, text: Partial<AgentText>) => fixed ? {} : text;

/** `adopt`: the sessions an agent finds when 长期值守 is switched on. */
export function createAgents(
  state: string,
  adopt: (id: string) => Record<string, string> = () => ({}),
  store?: SessionStore,
) {
  const file = join(state, 'agents.json');
  const backup = join(state, 'agents.json.bak');

  function withVersions({ builtin, own, versions, migrated }: Saved): Saved {
    const present: Saved['versions'] = {};
    for (const official of officials) present[official.id] = withOfficial(versions[official.id] ?? {}, official);
    for (const agent of own) {
      present[agent.id] = agent.origin
        ? versions[agent.id] ?? {}
        : withPresent(versions[agent.id] ?? {}, agent);
    }
    return { builtin, own, versions: present, ...(migrated && { migrated }) };
  }

  function readRaw(): { raw?: string; saved: Saved } {
    try {
      const raw = readFileSync(file, 'utf8');
      const saved = record(JSON.parse(raw));
      if (record(saved?.builtin) && Array.isArray(saved?.own)) {
        const { builtin: { versions = {}, migrated, ...builtin }, own } = saved as SavedFile;
        return { raw, saved: { builtin, own, versions, ...(migrated && { migrated }) } };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { saved: { builtin: {}, own: [], versions: {} } };
    }
    throw failure(500, `智能体的文件读不出来，没有改动它：${file}`);
  }

  function hydrate(input: Saved): Saved {
    const { builtin, own, versions, migrated } = withVersions(input);
    for (const official of officials) {
      const row = builtin[official.id];
      if (row?.picks) row.picks = renewed(row.picks);
    }
    for (const row of own) if (row.picks) row.picks = renewed(row.picks);
    return { builtin, own, versions, ...(migrated && { migrated }) };
  }

  const load = (): Saved => hydrate(readRaw().saved);

  function migrate(raw: string, fileData: Saved): Saved {
    const migrated: MigrationMark = { ...fileData.migrated, retiredBuiltins: true };
    try {
      if (!existsSync(backup)) writeFileAtomic(backup, raw);
      const { builtin, own, versions } = fileData;
      const { moved, nextVersions } = migrateRetiredBuiltins(builtin, own, versions, versionText);
      const settled = hydrate({ builtin, own: [...moved, ...own], versions: nextVersions, migrated });
      for (const agent of moved) {
        const kept = settled.versions[agent.id];
        copyRetiredDraft(state, agent.id, agent, { version: kept?.using, known: namesOf(kept?.versions ?? []) });
      }
      if (store) moveRetiredDraftChats(state, store, moved.map(({ id }) => id));
      write(settled);
      return settled;
    } catch (error) {
      if (error instanceof PfError) throw error;
      throw failure(503, `无法迁移旧智能体：${errorText(error)}`);
    }
  }

  function ensureMigrated(markFresh = false): Saved {
    const { raw, saved } = readRaw();
    if (saved.migrated?.retiredBuiltins) return hydrate(saved);
    if (raw === undefined) return hydrate(markFresh ? { ...saved, migrated: { retiredBuiltins: true } } : saved);
    return migrate(raw, saved);
  }

  const loadForWrite = (): Saved => ensureMigrated(true);

  function shown(row: Pick<Agent, 'id' | 'name' | 'fixed' | 'origin'> & Settings, text: AgentText, kept: Versions<AgentText>, builtin: boolean): Agent {
    const { id, name, fixed, origin, picks, callable, public: shared, duty, handover } = row;
    const { using, seen } = kept;
    const marks = sharedMarks(kept);
    return {
      id, builtin, name, ...textOf(text), ...picks,
      ...(callable === true && { callable: true }),
      ...(shared !== undefined && { public: shared }),
      ...(duty && { onDuty: true }),
      ...(handover && { handover }),
      ...(fixed && { fixed }),
      ...(using && { version: using }),
      ...(seen && { news: true }),
      ...(origin && { origin }),
      ...(marks.length && { shared: marks }),
    };
  }

  function list({ builtin, own, versions }: Saved): Agent[] {
    const present = officials.map(official => {
      const kept = versions[official.id]!;
      const text = kept.using ? versionText(kept, kept.using) : official;
      return shown({ ...official, ...builtin[official.id] }, text, kept, true);
    });
    return [...present, ...own.map(agent => shown(agent, agent, versions[agent.id]!, false))];
  }

  function write({ builtin, own, versions, migrated }: Saved): void {
    if (!migrated?.retiredBuiltins) throw failure(503, '旧智能体尚未迁移，没有覆盖保存。');
    const saved = { builtin: { ...builtin, migrated, versions }, own };
    try { writeFileAtomic(file, `${JSON.stringify(saved, null, 2)}\n`); }
    catch { throw failure(503, '无法保存智能体。'); }
  }

  function snapshot() {
    const saved = ensureMigrated();
    return { agents: list(saved), versions: saved.versions };
  }

  function put(
    { id, name, note, prompt, opening, openings, handover, onDuty, callable, public: shared, ...picks }: AgentContent,
    overwrite = false,
  ): void {
    const saved = loadForWrite();
    const official = officialOf(id);
    const at = saved.own.findIndex(row => row.id === id);
    const before = official ? saved.builtin[id] : saved.own[at];
    const origin = official || at < 0 ? undefined : saved.own[at]!.origin;
    const text = textOf({ note, prompt, opening, openings });
    const present = list(saved).find(row => row.id === id);
    if (!present || !sameText(present, text)) {
      const kept = saved.versions[id] ?? {};
      saved.versions[id] = overwrite ? replaceVersion(kept, text) : addVersion(kept, text);
    }

    const settings: Settings = {
      picks, callable, public: shared, handover,
      duty: onDuty ? before?.duty ?? adopt(id) : undefined,
      handoverSince: isDeepStrictEqual(before?.handover, handover) ? before?.handoverSince : Date.now(),
    };
    if (official) saved.builtin[id] = { ...(saved.versions[id]!.using && textForOldHosts(official, text)), ...withoutOfficial({ ...settings, callable: callable ?? false }, official) };
    else saved.own[at < 0 ? saved.own.length : at] = { id, name, ...text, ...settings, ...(origin && { origin }) };
    write(saved);
  }

  function use(row: OwnAgent | BuiltinAgent, kept: Versions<AgentText>, official: Official | undefined, version: unknown): void {
    const back = version === undefined && Boolean(official || kept.official);
    let text: Partial<AgentText>;
    if (back) text = official ? {} : textOf(kept.official!);
    else text = versionText(kept, version);
    const applied = official ? textForOldHosts(official, text) : text;
    Object.assign(row, { note: undefined, prompt: undefined, opening: undefined, openings: undefined }, applied);
    kept.using = version as string | undefined;
    if (back) delete kept.seen;
  }

  function applySetting(id: string, row: OwnAgent | BuiltinAgent, setting: unknown, edited: object): void {
    const { handover } = row, official = officialOf(id);
    if (id === liaisonAgent) edited = { picks: { ...(edited as Settings).picks, ...liaisonPicks } };
    if (record(setting)!.handover) delete row.handover;
    if ('onDuty' in record(setting)!) row.duty = 'onDuty' in edited ? row.duty ?? adopt(id) : undefined;
    else {
      for (const name of Object.keys(edited)) delete row[name as keyof Settings];
      Object.assign(row, official ? withoutOfficial(edited as Settings, official) : edited);
    }
    if (!official && !row.callable) delete row.callable;
    if (!isDeepStrictEqual(row.handover, handover)) row.handoverSince = Date.now();
  }

  function change({ action, id: wanted, change: setting, version }: Record<string, unknown>): void {
    if (!['change', 'delete', 'use', 'keep'].includes(action as string)) throw failure(400, '智能体请求无效。');
    const edited = action === 'change' ? editOf({ picks: agentFields.picks, callable: agentFields.callable, public: agentFields.public, onDuty: agentFields.onDuty, handover: agentFields.handover }, setting) : undefined;
    const saved = loadForWrite(), id = wanted as string;
    if (edited) refuseFixed(id, edited);

    const builtin = officialOf(id);
    const at = saved.own.findIndex(agent => agent.id === id);
    if (builtin && action === 'delete') throw failure(400, '内置的智能体不能删除。');
    if (!builtin && at < 0) throw failure(404, '这个智能体已经不在了。');
    const row = builtin ? saved.builtin[id] ??= {} : saved.own[at]!;
    const kept = saved.versions[id]!;
    if (action === 'use') use(row, kept, builtin, version);
    if (action === 'keep') delete kept.seen;
    if (edited) applySetting(id, row, setting, edited);
    if (action === 'delete') {
      saved.own.splice(at, 1);
      delete saved.versions[id];
    }
    write(saved);
  }

  /** `session` is the one on duty at `place` from now on. */
  function post(id: string, place: string, session: string): void {
    const saved = loadForWrite();
    if (id === liaisonAgent) (saved.builtin[id] ??= {}).duty ??= {};
    const row = officialOf(id) ? saved.builtin[id] : saved.own.find(agent => agent.id === id);
    const duty = row?.duty;
    if (!duty) return;
    duty[place] = session;
    write(saved);
  }

  function handovers(): Map<string, Settings> {
    const { builtin, own } = load();
    const officialEntries = officials.flatMap(({ id }): [string, Settings][] => builtin[id] ? [[id, builtin[id]!]] : []);
    return new Map([...officialEntries, ...own.map((row): [string, Settings] => [row.id, row])]);
  }

  function versions(id: unknown): AgentVersions {
    const saved = ensureMigrated();
    const agent = list(saved).find(row => row.id === id);
    if (!agent) throw failure(404, '这个智能体已经不在了。');
    return versionsReply(saved.versions[agent.id]!, agent);
  }

  function installedAgent(saved: Saved, id: string): { row: OwnAgent; kept: Versions<AgentText> } {
    const row = saved.own.find(agent => agent.id === id);
    if (!row) throw failure(404, '这个智能体已经不在了。');
    const kept = saved.versions[id]!;
    if (!row.origin || !kept.official) throw failure(409, '这个智能体不是从 AIHub 安装的。');
    return { row, kept };
  }

  function takeShare(id: string, version: string) {
    if (id === liaisonAgent) throw failure(409, '联络员不能公开。');
    const saved = load();
    const agent = list(saved).find(row => row.id === id);
    if (!agent) throw failure(404, '这个智能体已经不在了。');
    const text = versionText(saved.versions[id]!, version);
    const content: SharedAgentContent = {
      note: text.note,
      prompt: text.prompt,
      ...(text.opening && { opening: text.opening }),
    };
    return { item: agent.id, name: agent.name, note: text.note, version, content };
  }

  function markAgentShare(id: string, version: string, mark: ShareMark): void {
    const saved = loadForWrite();
    const exists = Boolean(officialOf(id)) || saved.own.some(row => row.id === id);
    if (!exists) throw failure(404, '这个智能体已经不在了。');
    saved.versions[id] = markShared(saved.versions[id] ?? {}, version, mark);
    write(saved);
  }

  function installShare(received: { name: string; content: unknown; origin: ShareOrigin }, as?: string): { id: string } {
    const content = parseSharedAgent(received.content);
    const { name } = agentFields.name(as ?? received.name);
    const saved = loadForWrite();
    if (list(saved).some(agent => agent.name === name)) {
      throw failure(409, `已有叫「${name}」的智能体，请换一个名字。`, { reason: 'taken' });
    }
    const { origin } = received;
    const id = chooseAgentId(origin.item, saved);
    saved.own.push({ id, name, ...content, origin });
    saved.versions[id] = { official: savedAs(content, new Date(origin.at)) };
    write(saved);
    return { id };
  }

  function compareShare(id: string, rawContent: unknown): { news: AgentTextChange[]; mine: AgentTextChange[] } {
    const incoming = parseSharedAgent(rawContent);
    const saved = load();
    const { row, kept } = installedAgent(saved, id);
    return {
      news: changesBetween(kept.official!, incoming),
      mine: changesBetween(incoming, textOf(row)),
    };
  }

  function adoptShare(id: string, rawContent: unknown, nextOrigin: ShareOrigin): void {
    const incoming = parseSharedAgent(rawContent);
    const saved = loadForWrite();
    const { row, kept } = installedAgent(saved, id);
    row.origin = nextOrigin;
    Object.assign(row, { note: undefined, prompt: undefined, opening: undefined, openings: undefined }, incoming);
    kept.official = savedAs(incoming, new Date(nextOrigin.at));
    delete kept.using;
    delete kept.seen;
    write(saved);
  }

  function keepShare(id: string, hash: string): void {
    const saved = loadForWrite();
    const { row } = installedAgent(saved, id);
    row.origin = { ...row.origin!, seen: hash };
    write(saved);
  }

  function shareOrigin(id: string): ShareOrigin | undefined {
    return load().own.find(agent => agent.id === id)?.origin;
  }

  const shares = {
    take: takeShare,
    mark: markAgentShare,
    install: installShare,
    compare: compareShare,
    adopt: adoptShare,
    keep: keepShare,
    origin: shareOrigin,
  };

  function settleVersions(): void {
    const { raw, saved } = readRaw();
    if (raw !== undefined && !saved.migrated?.retiredBuiltins) migrate(raw, saved);
    else write(hydrate({ ...saved, migrated: { ...saved.migrated, retiredBuiltins: true } }));
  }

  return { read: () => list(load()), snapshot, ensureMigrated, versions, settleVersions, handovers, change, put, post, shares };
}
