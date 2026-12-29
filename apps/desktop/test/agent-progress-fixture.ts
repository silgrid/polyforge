import type { Page } from '@playwright/test';
import type { AgentIndex, AgentParty, AgentProgress, AgentRound } from '@polyforge/contract';
import { parent, tests } from './agent-spawn-fixture.ts';

export const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000 - 10_000).toISOString();
const writer: AgentParty = { mine: true, agent: 'session', name: '修登录超时', session: parent };
const theirs = (person: string, name: string): AgentParty => ({ mine: false, person, agent: 'session', name });
const round = (id: string, title: string, to: AgentParty, minutes: number, progress?: AgentProgress, more: Partial<AgentRound> = {}): AgentRound =>
  ({ id, profile: 'default', title, from: writer, to, state: 'waiting', lastId: `${id}-1`, lastAt: ago(minutes), ...(progress && { progress }), ...more });

export const question = '登录页断网时会一直转圈，我这边已经改成 15 秒超时、重试 3 次。网关 /login 现在的超时是 60 秒，请改成 15 秒，跑一遍网关的测试，改完把结果告诉我。';
export const working: AgentProgress = { state: 'working', since: ago(12), tools: 23, said: '/login 的超时改好了，正在补两条断网重试的测试，补完就跑整套。' };
export const command: AgentProgress = { state: 'working', since: ago(19), command: ago(6), tools: 31, said: '测试补好了，现在跑网关的整套测试，大概要 10 分钟。' };
export const awaiting: AgentProgress = { state: 'awaiting', since: ago(4), tools: 26, said: '要把改动推到测试环境，等你点头。' };
export const lost: AgentProgress = { state: 'lost', since: ago(18) };
export const queued: AgentProgress = { state: 'queued', since: ago(9) };

export const gateway = (progress?: AgentProgress) => round('conv_gw', question, theirs('李然', '网关限流'), 12, progress);
export const packing = round('conv_pack', '把今天的改动打成 Mac 安装包，装上看一眼登录页，好了告诉我', { mine: true, agent: 'session', name: '打安装包', host: 'mac-mini' }, 34,
  { state: 'working', since: ago(33), command: ago(2), tools: 9, said: '依赖装好了，正在打包，打完会自己装一遍。' });
export const toStarted = round('msg-tests', '手机宽度跑测试：npm test -- login --width 390。', { mine: true, agent: 'session', name: '手机宽度跑测试', session: tests }, 1, working, { profile: undefined });
export const stopped = round('conv_ci', '构建为什么红了', theirs('周宁', '修构建'), 11, { state: 'busy', since: ago(5) }, { state: 'stopped' });
export const stoppedUnknown = round('conv_cache', '缓存要不要清', theirs('周宁', '清缓存'), 13, undefined, { state: 'stopped' });
const from = (name: string): AgentParty => ({ mine: true, agent: 'session', name, session: name });
export const others = [
  round('conv_db', '测试库的连接数够不够，要不要调大', theirs('周宁', '数据库巡检'), 9, queued, { from: from('导出大表会超时') }),
  round('conv_doc', '接口文档缺两段，能补一下吗', theirs('陈嘉', '写接口文档'), 40, awaiting, { from: from('整理发布说明') }),
  round('conv_img', '图片压缩那版测过了吗', theirs('何澄', '图片压缩'), 70, lost, { from: from('价格表支持多币种') }),
  round('conv_quiet', '税率表用哪一版', theirs('陈嘉', '税率表'), 100, undefined, { from: from('价格表支持多币种') }),
];

export async function routeRounds(page: Page, rounds: { away: AgentRound[]; local?: AgentRound[]; missing?: AgentIndex['missing'] }) {
  const reads: string[] = [];
  await page.route(/\/api\/agent-rounds/, route => {
    const { pathname, search, searchParams } = new URL(route.request().url());
    const { away, local, missing = [] } = rounds;
    if (!pathname.endsWith('/agent-rounds')) return route.fulfill({ json: { letters: [{ id: 'conv_gw-1', from: writer, text: question, at: ago(12) }] } });
    if (searchParams.get('away') === '200') reads.push(search);
    const group = (rows: AgentRound[]) => ({ total: rows.length, rows });
    return route.fulfill({ json: { missing, notices: [], hubs: [{ profile: 'default', total: {} }],
      groups: { pending: group([]), away: group(away), ...(local && { local: group(local) }), done: group([]) } } });
  });
  return reads;
}
