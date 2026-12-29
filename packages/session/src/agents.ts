import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isCandidateHarness, object as record, readPicks, type Agent, type AgentPicks, type AgentsReply } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { writeFileAtomic } from '@polyforge/settings';
import { presetIds } from './access/index.ts';

type Settings = { picks?: AgentPicks; public?: boolean };
type Saved = { builtin: Record<string, Settings>; own: (Pick<Agent, 'id' | 'name' | 'note' | 'prompt'> & Settings)[] };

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
  public(value: unknown) {
    if (typeof value !== 'boolean') throw failure(400, '公开状态无效。');
    return { public: value };
  },
  picks(value: unknown) {
    const { harness, model, effort, access } = record(value) ?? {};
    const requested = isCandidateHarness(harness) && harness !== 'antigravity' ? readPicks({ model, effort }, harness)
      : harness === undefined && model === undefined && effort === undefined ? {} : undefined;
    if (!requested || (access !== undefined && !presetIds.some(id => id === access))) throw failure(400, '智能体的设置无效。');
    return { picks: { ...(harness ? { harness } : {}), ...requested, ...(access ? { access } : {}) } as AgentPicks };
  },
};

export function createAgents(state: string) {
  const file = join(state, 'agents.json');

  function load(): Saved {
    try {
      const saved = record(JSON.parse(readFileSync(file, 'utf8')));
      if (record(saved?.builtin) && Array.isArray(saved?.own)) return saved as Saved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { builtin: {}, own: [] };
    }
    throw failure(500, `智能体的文件读不出来，没有改动它：${file}`);
  }

  const list = ({ builtin, own }: Saved): Agent[] => [
    ...builtins.map(agent => ({ ...agent, ...builtin[agent.id], builtin: true })),
    ...own.map(agent => ({ ...agent, builtin: false })),
  ].map(({ picks, ...agent }) => ({ ...agent, ...picks }));

  function write(saved: Saved): AgentsReply {
    try { writeFileAtomic(file, `${JSON.stringify(saved, null, 2)}\n`); }
    catch { throw failure(503, '无法保存智能体。'); }
    return { agents: list(saved) };
  }

  function put(id: string, agent: Record<string, unknown>): AgentsReply {
    const saved = load(), at = saved.own.findIndex(row => row.id === id);
    saved.own[at < 0 ? saved.own.length : at] = { id, ...agentFields.name(agent.name), ...agentFields.note(agent.note),
      ...agentFields.prompt(agent.prompt), ...agentFields.picks(agent), ...(agent.public === undefined ? {} : agentFields.public(agent.public)) };
    return { ...write(saved), saved: id };
  }

  function change(input: Record<string, unknown>): AgentsReply {
    const { action, id } = input;
    if (action === 'create' && record(input.agent)) return put(randomUUID(), record(input.agent)!);
    const [[key, value] = ['', undefined], ...more] = Object.entries(record(input.change) ?? {});
    const edits = action === 'change' && Object.hasOwn(agentFields, key) && !more.length;
    if (!edits && action !== 'delete') throw failure(400, '智能体请求无效。');
    const saved = load();
    const builtin = builtins.find(agent => agent.id === id);
    const at = saved.own.findIndex(agent => agent.id === id);
    if (builtin && !(edits && (key === 'picks' || key === 'public'))) throw failure(400, '内置的智能体只能改四项设置和公开。');
    if (!builtin && at < 0) throw failure(404, '这个智能体已经不在了。');
    if (!edits) saved.own.splice(at, 1);
    else Object.assign(builtin ? saved.builtin[builtin.id] ??= {} : saved.own[at]!, agentFields[key as keyof typeof agentFields](value));
    return write(saved);
  }

  return { read: () => list(load()), change, put };
}
