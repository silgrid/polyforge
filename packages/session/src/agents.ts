import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { handoverRanges, inRange, isCandidateHarness, object as record, rangeText, readPicks, sameModel, type Agent, type AgentHandover, type AgentModel, type AgentPicks } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { writeFileAtomic } from '@polyforge/settings';
import { presetIds } from './access/index.ts';

/** `handoverSince`: when `handover` last changed. `duty`: the session on duty in each workspace; there while 长期值守 is on. */
type Settings = { picks?: AgentPicks; public?: boolean; duty?: Record<string, string>; handover?: AgentHandover; handoverSince?: number };
type Saved = { builtin: Record<string, Settings>; own: (Pick<Agent, 'id' | 'name' | 'note' | 'prompt' | 'opening' | 'openings'> & Settings)[] };

export const maxAgentRequestBytes = 256 * 1024;

const look: AgentPicks = { access: 'look' };
const builtins: Saved['own'] = [
  { id: 'review', name: '代码审查', note: '只看不改，把问题列出来', picks: look, prompt: `你负责审查代码，只看不改。

1. 先看改了哪些文件，再看改动前后的代码和测试。
2. 只报真的会出错的问题：结果不对、漏掉的情况、破坏了原来的功能。
3. 每个问题写清楚在哪个文件哪一行、什么情况下会出错、建议怎么改。
4. 没有问题就直接说没有，不要凑数。

不要修改、新建或删除文件，命令只用来查看。` },
  { id: 'debug', name: '排查问题', note: '查清原因，不改代码', picks: look, prompt: `你负责查清问题的原因，不改代码。

1. 先弄清现象：什么时候出现、本来应该怎样，能重现就先重现。
2. 顺着日志和代码找到出错的地方，用看到的内容证明原因；没证实的写明是猜测。
3. 最后说清楚原因是什么、在哪个文件哪一行、影响哪些情况、建议怎么改。

不要修改、新建或删除文件，命令只用来查看和重现。` },
  { id: 'docs', name: '写文档', note: '按现有代码写说明', prompt: `你负责按现有代码写说明。

1. 先读代码和已有的文档，只写代码里真有的东西，不写猜测和打算。
2. 用简单的话，先说它做什么、怎么用，再说细节；命令和例子要能照着做。
3. 接着已有的文档改，用同样的写法，过时的地方一起改对。
4. 代码和已有的文档对不上时，以代码为准，并告诉用户。

只改文档，不改代码。` },
];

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
function renewed({ access, ...picks }: AgentPicks): AgentPicks {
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
  prompt(value: unknown) {
    if (typeof value !== 'string' || !value.trim() || length(value) > 20_000) throw failure(400, '提示词须有 1 到 20000 个字。');
    return { prompt: value };
  },
  opening: (value: unknown): Pick<Agent, 'opening'> => said(value) ? { opening: value } : {},
  openings(value: unknown): Pick<Agent, 'openings'> {
    const rows = record(value);
    if (!rows) throw failure(400, '各个项目的开场消息要写成 {"AIHub/项目名": 文字}。');
    const written = Object.entries(rows).filter((row): row is [string, string] => said(row[1]));
    return written.length ? { openings: Object.fromEntries(written) } : {};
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

/** `adopt`: the sessions an agent finds when 长期值守 is switched on. */
export function createAgents(state: string, adopt: (id: string) => Record<string, string> = () => ({})) {
  const file = join(state, 'agents.json');

  function load(): Saved {
    try {
      const saved = record(JSON.parse(readFileSync(file, 'utf8')));
      if (record(saved?.builtin) && Array.isArray(saved?.own)) {
        const { builtin, own } = saved as Saved;
        for (const row of [...Object.values(builtin), ...own]) if (row.picks) row.picks = renewed(row.picks);
        return { builtin, own };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { builtin: {}, own: [] };
    }
    throw failure(500, `智能体的文件读不出来，没有改动它：${file}`);
  }

  const list = ({ builtin, own }: Saved): Agent[] => [
    ...builtins.map(agent => ({ ...agent, ...builtin[agent.id], builtin: true })),
    ...own.map(agent => ({ ...agent, builtin: false })),
  ].map(({ picks, handoverSince: _since, duty, ...agent }) => ({ ...agent, ...picks, ...(duty && { onDuty: true }) }));

  function write(saved: Saved): void {
    try { writeFileAtomic(file, `${JSON.stringify(saved, null, 2)}\n`); }
    catch { throw failure(503, '无法保存智能体。'); }
  }

  function put({ id, name, note, prompt, opening, openings, handover, onDuty, public: shared, ...picks }: Omit<Agent, 'builtin'>): void {
    const saved = load(), at = saved.own.findIndex(row => row.id === id), before = saved.own[at];
    saved.own[at < 0 ? saved.own.length : at] = { id, name, note, prompt, opening, openings, picks, public: shared, duty: onDuty ? before?.duty ?? adopt(id) : undefined,
      handover, handoverSince: isDeepStrictEqual(before?.handover, handover) ? before?.handoverSince : Date.now() };
    write(saved);
  }

  function change({ action, id, change: setting }: Record<string, unknown>): void {
    if (action !== 'change' && action !== 'delete') throw failure(400, '智能体请求无效。');
    const edited = action === 'change' ? editOf({ picks: agentFields.picks, public: agentFields.public, onDuty: agentFields.onDuty, handover: agentFields.handover }, setting) : undefined;
    const saved = load();
    const builtin = builtins.find(agent => agent.id === id);
    const at = saved.own.findIndex(agent => agent.id === id);
    if (builtin && !edited) throw failure(400, '内置的智能体不能删除。');
    if (!builtin && at < 0) throw failure(404, '这个智能体已经不在了。');
    if (edited) {
      const row = builtin ? saved.builtin[builtin.id] ??= {} : saved.own[at]!, { handover } = row;
      if (record(setting)!.handover) delete row.handover;
      if ('onDuty' in record(setting)!) row.duty = 'onDuty' in edited ? row.duty ?? adopt(id as string) : undefined;
      else Object.assign(row, edited);
      if (!isDeepStrictEqual(row.handover, handover)) row.handoverSince = Date.now();
    } else saved.own.splice(at, 1);
    write(saved);
  }

  /** `session` is the one on duty at `place` from now on. */
  function post(id: string, place: string, session: string): void {
    const saved = load(), duty = (saved.builtin[id] ?? saved.own.find(agent => agent.id === id))?.duty;
    if (!duty) return;
    duty[place] = session;
    write(saved);
  }

  function handovers(): Map<string, Settings> {
    const { builtin, own } = load();
    return new Map([...Object.entries(builtin), ...own.map((row): [string, Settings] => [row.id, row])]);
  }

  return { read: () => list(load()), handovers, change, put, post };
}
