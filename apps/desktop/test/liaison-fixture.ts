// carries: apps/desktop/test/liaison-models.spec.ts, apps/desktop/test/liaison.spec.ts, apps/desktop/test/mobile-liaison.spec.ts
import type { Page } from '@playwright/test';
import { cameId, cameText, learnId, learnText, letterText, passedLine } from '@polyforge/contract';
import type { AgentChange, AgentIndex, AgentModel, AgentParty, AgentRound, AgentsReply } from '@polyforge/contract';

export async function liaisonAgent(page: Page, models?: AgentModel[]) {
  const sent: AgentChange[] = [], held = { models };
  await page.route('**/api/settings/agents', async route => {
    const input = route.request().method() === 'POST' ? route.request().postDataJSON() as AgentChange : undefined;
    if (input?.action === 'change' && input.id === 'liaison' && 'picks' in input.change) {
      sent.push(input);
      held.models = input.change.picks.models;
      const reply = await (await page.request.get('/api/settings/agents')).json() as AgentsReply;
      return route.fulfill({ json: { ...reply, liaison: { models: held.models } } });
    }
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json() as AgentsReply, liaison: { models: held.models } } });
  });
  return sent;
}

const minute = 60_000, at = (ago: number) => new Date(Date.now() - ago * minute).toISOString();
export const share = '1c5f0f6e-7a1f-4f3e-9d55-0c8a2f7b1e01';
const person = (name: string, session: string): AgentParty => ({ mine: false, person: name, agent: 'session', name: session });
export const pending = [
  { id: 'conv_502', profile: 'public', from: person('张三', '接口联调'), ago: 2, texts: ['测试环境的登录接口返回 502，是你们改了端口吗？\n\n日志里最后一行是 upstream connect error, port 8080。'] },
  { id: 'conv_export', profile: 'public', from: person('李四', '数据导出'), ago: 77, texts: ['导出的超时能放宽到 5 分钟吗？\n\n我们这边一次要导出五万行，现在 1 分钟就断了。'] },
  { id: 'conv_week', profile: 'public', from: person('李四', '周报整理'), ago: 8_640, texts: ['周报模板能不能加一栏「风险」？'] },
];
type Waiting = Partial<AgentRound> & { id: string; from: AgentParty; ago: number; texts: string[] };

export async function routeLetters(page: Page, letters: Waiting[], index: Partial<AgentIndex> = {}) {
  const host = { letters, index, passed: [] as object[], marked: [] as object[], refuses: undefined as string | undefined };
  const done = new Set<string>();
  const waits = () => host.letters.filter(({ id }) => !done.has(id));
  await page.route(/\/api\/agent-rounds/, route => {
    const { pathname, searchParams } = new URL(route.request().url()), [, , , id, action] = pathname.split('/');
    if (!action && id) return route.fulfill({ json: { letters: host.letters.find(row => row.id === id)!.texts.map((text, n) => ({ id: `${id}-${n}`, from: host.letters.find(row => row.id === id)!.from, text })) } });
    if (action && host.refuses) return route.fulfill({ status: 409, json: { error: host.refuses } });
    const asked = action ? route.request().postDataJSON() as { done?: boolean; lastId?: string } : {}, now = host.letters.find(row => row.id === id);
    if (asked.lastId && (!now || (now.lastId ?? `${id}-last`) !== asked.lastId)) {
      return route.fulfill({ status: 409, json: { error: now ? '又来了一封新信，先看一眼再处理。' : '这封信已经转给别的会话了。' } });
    }
    if (action === 'done') {
      const { done: on } = asked;
      host.marked.push({ id, profile: searchParams.get('profile'), ...asked });
      if (on) done.add(id!); else done.delete(id!);
      return route.fulfill({ json: { ok: true } });
    }
    if (action === 'pass') {
      host.passed.push({ id, profile: searchParams.get('profile'), ...asked });
      host.letters = host.letters.filter(row => row.id !== id);
      return route.fulfill({ json: { ok: true } });
    }
    const rows = waits().map(({ ago, texts, ...row }): AgentRound => ({ title: texts[0]!.split('\n')[0]!, to: { mine: true }, state: 'pending', byStarter: true, lastId: `${row.id}-last`, lastAt: at(ago), ...row }));
    return route.fulfill({ json: { missing: [], hubs: [{ profile: 'public', total: {} }], ...host.index,
      groups: { pending: { total: rows.length, rows: rows.slice(0, Number(searchParams.get('pending'))) }, away: { total: 0, rows: [] }, local: { total: 0, rows: [] } } } satisfies AgentIndex });
  });
  return host;
}

export const said = (role: 'user' | 'assistant', words: string, ago: number) => ({ role, content: [{ type: 'text', text: words }], timestamp: Date.now() - ago * minute });
const came = (signal: string, name: string, session: string, text: string, ago: number) => said('user', letterText({ id: cameId('public', signal), from: `agent:${signal}@aihub`, source: 'system', sender: { own: false, owner: name, name: session } },
  cameText({ hub: 'public', signal, letters: [{ from: person(name, session), text }] }, ['web-app'], ['/data/liaison/public__web-app.md'])), ago);
export const learn = (project: string, workspace: string, ago: number) => said('user', letterText({ id: `${learnId('public', project)}1`, from: 'user:owner@localhost', source: 'system' },
  learnText({ hub: 'public', project, workspace })), ago);
export const ran = (n: number, command: string, output: string, isError = false) => ({ type: 'tool', toolKey: `9a1f0f6e-7a1f-4f3e-9d55-0c8a2f7b1e${n}`, toolName: 'Bash', args: { command }, ended: true, isError, output });
export const liaisonRow = { id: 'liaison-1', name: '联络员', harness: 'claude', cwd: '/fixture', agent: { id: 'liaison', name: '联络员' }, context: [
  learn('web-app', '/fixture/work', 300),
  said('assistant', 'web-app 是公司的网页端。\n\n- `src/login`：登录\n- `src/share`：分享链接', 298),
  came('msg_share', '王五', '权限梳理', '分享链接的权限改好了吗？', 70),
  ran(10, `pf --profile public msg pass msg_share --to agent:${share.slice(0, 8)}@localhost --text "你正在改这一块"`, passedLine('msg_share', `agent:${share}@localhost`)),
  said('assistant', '它正在改这一块。', 69),
  came('msg_502', '张三', '接口联调', '测试环境的登录接口返回 502，是你们改了端口吗？', 2),
  said('assistant', '没找到在管测试环境的会话，没有转。相近的有「旧部署」，三天没动了。', 1),
] };
type World = { bound?: boolean; open?: boolean; more?: object[] };
export function liaisonWorld({ bound = true, open = true, more = [] }: World = {}) {
  const bindings = bound ? [{ profile: 'public', projects: ['web-app'] }] : [];
  return { empty: true, archived: ['liaison-0'], agents: [{ id: 'liaison', name: '联络员', onDuty: true }], harnesses: { pi: 'ready', claude: 'ready', codex: 'ready' },
    workspaces: { list: [{ path: '/fixture/work', name: 'web-app', bindings }, { path: '/fixture/ops', name: '运维', bindings }] },
    ...(bound && { cells: [{ profile: 'public', state: 'serving', configHash: 'a' }] }),
    sessions: [...open ? [{ ...liaisonRow, context: [...liaisonRow.context, ...more] }, { ...liaisonRow, id: 'liaison-0', context: [said('user', '以前的', 9_000)] }] : [],
      { id: share, name: '分享权限', harness: 'pi', cwd: '/fixture/work', context: [said('user', '把分享链接的权限改成可以收回', 60)] },
      { id: 'deploy', name: '旧部署', harness: 'codex', cwd: '/fixture/ops', context: [said('user', '把测试环境重新部署一遍', 4_320)] }],
    lastMessageAt: { 'liaison-1': Date.now(), 'liaison-0': Date.now() - 9_000 * minute, [share]: Date.now() - 24 * minute, deploy: Date.now() - 4_320 * minute } };
}
export async function routeTeam(page: Page) {
  await page.route(/\/api\/message-drafts/, route => route.fulfill({ json: { drafts: [] } }));
  const chat = (id: string, name: string, peer: string, text: string, ago: number) => ({ id, kind: 'direct', peer, name, unread: 0, last: { text, createdAt: at(ago), mine: false } });
  await page.route(/\/api\/team-messages/, route => {
    if (new URL(route.request().url()).pathname !== '/api/team-messages') return route.fulfill({ json: { messages: [{ id: 'm1', text: '好，那我等回信。', createdAt: at(30), mine: false, sender: 'zhang' }], unread: 0 } });
    return route.fulfill({ json: { owner: 'me', contacts: [{ id: 'zhang', name: '张三' }, { id: 'li', name: '李四' }], projects: [{ name: 'web-app', members: ['zhang', 'li'] }],
      conversations: [chat('c1', '张三', 'zhang', '好，那我等回信。', 30), chat('c2', '李四', 'li', '周报我晚上发。', 1_500)] } });
  });
}
export async function liaisonHost(page: Page, world?: World) {
  const answer = await page.request.post('/__fixture/reset', { data: liaisonWorld(world) });
  if (!answer.ok()) throw new Error(await answer.text());
  await routeTeam(page);
}

export const panel = (page: Page) => page.getByRole('complementary', { name: '团队消息', exact: true });
export const contacts = (page: Page) => panel(page).getByRole('region', { name: '联系人分组', exact: true });
export const contact = (page: Page) => contacts(page).getByRole('button', { name: '联络员', exact: true });
export const talk = (page: Page) => panel(page).getByRole('region', { name: '和联络员的对话', exact: true });
export const unhandled = (page: Page) => talk(page).getByRole('region', { name: '未处理', exact: true });
export const letterRow = (page: Page, writer: string) => unhandled(page).getByRole('listitem').filter({ has: page.getByRole('button', { name: new RegExp(`^${writer}`) }) });
export const chooser = (page: Page) => page.getByRole('dialog', { name: '转给哪个会话？选了就转过去', exact: true });
