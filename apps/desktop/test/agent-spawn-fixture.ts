import { letterText } from '@polyforge/contract';

const minute = 60_000;
export const parent = '0b4e9e5d-6a0e-4e2d-8c44-fb791e6a0d00', review = '1c5f0f6e-7a1f-4f3e-9d55-0c8a2f7b1e01', tests = '2d6a1a7f-8b20-4a4f-8e66-1d9b308c2f02';
const text = (role: 'user' | 'assistant', words: string) => ({ role, content: [{ type: 'text', text: words }], timestamp: Date.now() - minute });
export const letter = (id: string, from: string, name: string, words: string) =>
  text('user', letterText({ id, from: `session:${from}`, source: 'agent', sender: { own: true, name } }, words));
const findings = '有一个要改的问题：重试 3 次以后没有结束，页面会一直转圈。';

/** One started session on each Harness; the one on Antigravity waits for an answer. */
export function eachHarnessWorld() {
  const world = spawnWorld({ reviewing: true }), now = Date.now();
  const more = (id: string, name: string, harness: string, change: object) =>
    ({ id, name, harness, cwd: '/fixture/work', context: [text('user', name)], startedBy: parent, running: true, ...change });
  Object.assign(world.harnesses, { antigravity: 'ready' });
  Object.assign(world.sessions[1]!, { since: now - 48_000 });
  Object.assign(world.sessions[2]!, { since: now - 192_000 });
  world.sessions.push(more('3e7b2b8a-9c31-4b5a-8f77-2eac419d3a03', '把这次改动写进升级说明，写清楚哪些主机要先升、哪些可以不动，再核对一遍使用说明', 'claude', { since: now - 3_725_000 }),
    more('4f8c3c9b-ad42-4c6b-9a88-3fbd52ae4b04', '选发布渠道', 'antigravity', { awaiting: true, since: now - 60_000 }));
  return world;
}

export function spawnWorld({ testing = 'running', reviewing = false, archived = [], stuck = false }:
  { testing?: 'running' | 'awaiting' | 'done'; reviewing?: boolean; archived?: string[]; stuck?: boolean } = {}) {
  const session = (id: string, name: string, harness: string, context: object[], more: object = {}) => ({ id, name, harness, cwd: '/fixture/work', context, ...more });
  const now = Date.now();
  return {
    empty: true, archived, backgrounds: [],
    workspaces: { list: [{ path: '/fixture/work', name: 'web-app', bindings: [{ profile: 'default', projects: ['web-app'] }] },
      { path: '/fixture/docs', name: '说明书', bindings: [] }] },
    harnesses: { pi: 'ready', claude: 'ready', codex: 'ready' },
    sessions: [
      session(parent, '修登录超时', 'claude', [text('user', '让 Pi 的代码审查看一下这次改动，再让 Codex 在手机宽度下把测试跑一遍'),
        text('assistant', '两个都派出去了，它们做完会自己来信。'), letter('result:letter-1', review, '看登录超时的改动', findings), text('assistant', '代码审查回来了，我现在改这一处。')]),
      session(review, '看登录超时的改动', 'pi', [letter('letter-1', parent, '修登录超时', '看登录超时的改动：git diff main。'), text('assistant', findings)],
        { startedBy: parent, agent: { id: 'review', name: '代码审查' }, stuck, running: reviewing }),
      session(tests, '手机宽度跑测试', 'codex', [letter('letter-2', parent, '修登录超时', '手机宽度跑测试：npm test -- login --width 390。')],
        { startedBy: parent, running: testing !== 'done', awaiting: testing === 'awaiting' }),
      session('price', '价格表支持多币种', 'claude', [text('user', '价格表支持多币种')]),
    ],
    lastMessageAt: { [parent]: now - 2 * minute, [review]: now - 3 * minute, [tests]: now - minute, price: now - 190 * minute },
  };
}
