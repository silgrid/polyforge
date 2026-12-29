import { letterText } from '@polyforge/contract';

const minute = 60_000;
export const parent = '0b4e9e5d-6a0e-4e2d-8c44-fb791e6a0d00', review = '1c5f0f6e-7a1f-4f3e-9d55-0c8a2f7b1e01', tests = '2d6a1a7f-8b20-4a4f-8e66-1d9b308c2f02';
const text = (role: 'user' | 'assistant', words: string) => ({ role, content: [{ type: 'text', text: words }], timestamp: Date.now() - minute });
const letter = (id: string, from: string, name: string, words: string) =>
  text('user', letterText({ id, from: `session:${from}`, source: 'agent', sender: { own: true, name } }, words));
const findings = '有一个要改的问题：重试 3 次以后没有结束，页面会一直转圈。';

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
        { startedBy: parent, running: testing === 'running', awaiting: testing === 'awaiting' }),
      session('price', '价格表支持多币种', 'claude', [text('user', '价格表支持多币种')]),
    ],
    lastMessageAt: { [parent]: now - 2 * minute, [review]: now - 3 * minute, [tests]: now - minute, price: now - 190 * minute },
  };
}
