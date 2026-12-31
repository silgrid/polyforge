import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { handoverPrompt, handoverText } from '@polyforge/contract';

const minute = 60_000, hour = 60 * minute, mb = 1024 * 1024;
export const old = '0b4e9e5d-6a0e-4e2d-8c44-fb791e6a0d00', next = '1c5f0f6e-7a1f-4f3e-9d55-0c8a2f7b1e01', child = '2d6a1a7f-8b20-4a4f-8e66-1d9b308c2f02';
export const title = '修登录超时';
export const say = (role: 'user' | 'assistant', words: string) => ({ role, content: [{ type: 'text', text: words }], timestamp: Date.now() - 5 * minute });
export const note = `## 在做什么
修「登录超时后页面一直转圈」（web-app#214）。做到三条才算完：重试 3 次后给出提示、手机上也一样、测试全过。

## 已经做完的
- 分支 \`fix/login-timeout\`，改了 \`src/login/retry.ts\` 和 \`src/login/LoginPage.tsx\`；
- 重试 3 次后会停，提示「连不上服务器，请稍后再试」；
- 代码审查看过一遍，它提的那一处已经改好。

## 还没做完的
- 手机宽度 390 的测试还差 \`login-phone.spec.ts\` 一条，按钮被键盘挡住；
- 改完跑 \`npm test\`，再提交、开 PR。

## 定下来的事
- 不加「自动重试」的设置，固定 3 次；
- 等李雷回信确认提示的文案，问的是「请稍后再试」还是「请检查网络」。

## 定时任务
- 每天 9:00 跑一遍 \`npm test\`，有失败就告诉我。`;
export const notice = (source: string, words: string) => ({ ...say('user', words), role: 'notice', source });
export const letter = handoverText({ from: old, note, session: { name: title, history: `/var/lib/polyforge/sessions/${old}/history.jsonl` } });
const talk = [say('user', '手机宽度的测试还差哪几条？'), say('assistant', '还差 `login-phone.spec.ts` 一条：390 宽时，键盘弹出来会挡住「重试」按钮。')];
export const asked = [...talk, say('user', handoverPrompt)], answered = [...asked, say('assistant', note)];
export const past = { over: { messages: 1800 } }, over = '已有 1,856 条消息，建议换到新会话接着聊。', byItself = '满 1,800 条消息，自动换到新会话。';

type Scene = { context?: object[]; used?: number; autoCompact?: number | false; timers?: string[]; agents?: object[]; first?: Record<string, unknown> & { agent?: { id: string } }; more?: object[]; archived?: string[]; harnesses?: object };
export function handoverWorld({ context = talk, used = 104_000, autoCompact = 167_000, timers = [], agents = [], first = {}, more = [], archived = [], harnesses = { pi: 'ready', claude: 'ready', codex: 'ready' } }: Scene = {}) {
  const now = Date.now(), cwd = '/fixture/work';
  return {
    empty: true, archived, agents, messageCounts: { [old]: 1856 }, harnesses,
    backgrounds: timers.map((label, at) => ({ session: old, task: { taskId: `cron-${at}`, kind: 'cron', label, status: 'running', nextAt: now + 16 * hour } })),
    workspaces: { list: [{ path: cwd, name: 'web-app', bindings: [{ profile: 'default', projects: ['web-app'] }] }] },
    sessions: [{ id: old, name: title, harness: 'claude', cwd, context, age: { rounds: 46, worked: 200 * minute, bytes: 12 * mb },
      contextUsage: { usedTokens: used, contextWindow: 200_000 },
      usageStats: { model: 'claude-opus-5-6', autoCompact, totals: { input: 48_200, output: 96_400, cacheRead: 21_830_000, cacheWrite: 1_240_000, cost: 18.42 } }, ...first }, ...more],
    lastMessageAt: { [old]: now - 2 * minute, [next]: now - minute, [child]: now - 3 * minute },
  };
}
export const started = (more: object = {}) => ({ id: child, name: '看登录超时的改动', harness: 'pi', cwd: '/fixture/work', startedBy: old,
  agent: { id: 'review', name: '代码审查' }, context: [say('user', '看登录超时的改动')], age: { rounds: 1, worked: 3 * minute, bytes: 200_000 }, ...more });
export const handedOver = { archived: [old], first: { handedTo: next, context: answered }, more: [{ id: next, name: title, harness: 'claude', cwd: '/fixture/work',
  age: { rounds: 1, worked: minute, bytes: 90_000 }, contextUsage: { usedTokens: 21_000, contextWindow: 200_000 },
  context: [say('user', letter), say('assistant', '接上了。先把 `login-phone.spec.ts` 那一条修好。')] }] };

const opus = { model: 'claude-opus-5-6（Claude Code）', why: '额度用完了', until: Date.now() + 2 * hour }, astra = { model: 'gpt-6.3-astra（Codex）', why: '登录失效或没有权限' };
export const outSame = { tried: [opus], next: { harness: 'claude', model: { id: 'claude-sonnet-5' }, effort: 'high' } },
  outOther = { tried: [opus], next: { harness: 'codex', model: { id: 'gpt-6.3-astra' }, effort: 'max' } },
  outAll = { tried: [opus, astra, { model: 'glm-5.3（Pi）', why: '503: overloaded' }] },
  outThird = { tried: [opus, astra], next: { harness: 'pi', model: { provider: 'zai', id: 'glm-5.3' } } },
  outLong = { tried: [opus], next: { harness: 'claude', model: { id: `vendor/${'very-long-model-name-'.repeat(4)}2026` } } };
export const modelOut = (page: Page) => page.getByRole('group', { name: '换一个模型' });
export const ring = (page: Page) => page.getByRole('button', { name: /^(?:上下文用量|主机未报告上下文用量)/ });
export const age = (page: Page) => page.getByRole('region', { name: '这个会话' });
export const chip = (page: Page, going = false) => page.locator('.session-meta').getByRole('button', { name: going ? '交接中' : '交接', exact: true });
export const pop = (page: Page) => page.locator('.session-handover-pop').getByRole('dialog', { name: '交接给新会话' });
export const dialog = (page: Page) => page.locator('dialog[open]');
export const link = (page: Page) => page.locator('.session-started-by');
export const body = (page: Page) => dialog(page).getByRole('textbox', { name: '交接说明' });
export const post = async (page: Page, path: string, data: object) =>
  expect((await page.request.post(`/__fixture/${path}`, { data: { id: old, ...data } })).ok(), path).toBe(true);
export const emit = (page: Page, event: object) => post(page, 'emit', { event });
export const calls = async (page: Page, type: string) =>
  (await (await page.request.get('/__fixture/trace')).json() as { type?: string; pathname: string }[]).filter(call => call.type === type);
/** As the host does it, with no page asking. */
export const handsOver = async (page: Page, id = old) => expect((await page.request.post(`/api/agent/${id}`,
  { headers: { origin: new URL(page.url()).origin }, data: { type: 'handover', text: note } })).ok()).toBe(true);
/** What the host answers while the session is being handed over, and afterwards. */
export const refusesWords = (page: Page) => page.route(`**/api/agent/${old}`, route => route.request().postDataJSON()?.type === 'prompt'
  ? route.fulfill({ status: 409, json: { accepted: false, error: '会话正在切换，暂不受理普通输入。', reason: 'lifecycle' } }) : route.fallback());
export const picture = { name: 'shot.png', mimeType: 'image/png',
  buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') };
