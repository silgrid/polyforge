// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/session-turns.ts, packages/ui/src/session/tool-runs.ts
// Shared by session-long-turn.spec.ts (desktop) and mobile-session-long-turn.spec.ts (phones): turn after turn longer
// than the history read's tail (50 rows), each with a text reply near its start, a background command's card and a
// background sub-agent that runs on. Each turn's end reads the history again; a reply of an earlier turn the tail left
// out must never show again at the end of the conversation, after a later answer, nor twice — nor be taken for the
// answer, folding the real one (pi-web: a read is the truth for what came before it; a turn's answer is among its own
// replies).
import { expect } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { emit, open, routeHistory, thread } from './session-quiet.ts';
import type { Row } from './session-quiet.ts';

const say = (role: 'user' | 'assistant', text: string) => ({ role, content: [{ type: 'text', text }] });
const thinking = (text: string) => ({ type: 'thinking', thinking: text });
const key = (turn: number, n: number) => `00000000-0000-4000-8000-${String(turn * 1000 + n).padStart(12, '0')}`;

/** The text of each message outside the folds, in order. */
const shown = (page: Page) => thread(page).locator('.session-tools').evaluate(root =>
  [...root.querySelectorAll('article.session-message')].filter(node => !node.closest('.session-process-body'))
    .map(node => node.querySelector('.session-message-body')?.textContent?.trim() ?? ''));

export async function earlierRepliesStayPut(page: Page, request: APIRequestContext,
  { id, name, turns = 3 }: { id: 'seed-claude' | 'seed-pi'; name: RegExp; turns?: number }) {
  const history: Row[] = [];
  const rows = { now: [] as Row[] };
  await routeHistory(page, id, () => rows.now.slice(-50), () => rows.now.length > 50);
  for (let turn = 1; turn <= turns; turn++) {
    const at = Date.now();
    await emit(request, id, { type: 'agent_start' });
    // The first turn runs as the page opens: it watches the session from then on.
    if (turn === 1) await open(page, name);
    await expect(page.locator('.session-meta').getByRole('status')).toHaveText('运行中');
    await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain(id);
    const ask = { ...say('user', `第 ${turn} 轮提问`), timestamp: at };
    await emit(request, id, { type: 'message_end', message: { ...ask, entryId: `u${turn}` } });
    history.push([`u${turn}`, ask]);
    for (let n = 1; n <= 26; n++) {
      if (n === 2) {
        const middle = { ...say('assistant', `第 ${turn} 轮中段回复`), timestamp: at + n };
        await emit(request, id, { type: 'message_end', message: { ...middle, entryId: `m${turn}` } });
        history.push([`m${turn}`, middle]);
      }
      const quiet = { role: 'assistant', content: [thinking(`第 ${turn} 轮第 ${n} 步`)], timestamp: at + n };
      await emit(request, id, { type: 'message_end', message: { ...quiet, entryId: `s${turn}-${n}` } });
      const background = n === 5;
      const args = background ? { command: `npm run watch-${turn}`, run_in_background: true } : { file_path: `item-${turn}-${n}.md` };
      const output = background ? `Command running in background with ID: bg-${turn}` : 'ok';
      const call = { toolCallId: `call-${turn}-${n}`, toolName: background ? 'Bash' : 'Read', toolKey: key(turn, n) };
      await emit(request, id, { type: 'tool_execution_start', ...call, args });
      await emit(request, id, { type: 'tool_execution_end', ...call, isError: false, result: { content: [{ type: 'text', text: output }] } });
      history.push([`s${turn}-${n}`, quiet],
        [`t${turn}-${n}`, { type: 'tool', toolKey: key(turn, n), toolName: call.toolName, args, ended: true, isError: false, output }]);
      if (background) {
        expect((await request.post('/__fixture/background', { data: { id, task: { taskId: `bg-${turn}`, kind: 'bash',
          label: `npm run watch-${turn}`, status: 'running', startedAt: at, toolKey: key(turn, n) } } })).ok()).toBe(true);
      }
    }
    if (turn === 1) {
      expect((await request.post('/__fixture/background', { data: { id, task: { taskId: 'agent-1', kind: 'agent',
        label: '一直在跑的子 Agent', status: 'running', startedAt: at } } })).ok()).toBe(true);
    }
    const answer = { ...say('assistant', `第 ${turn} 轮答案`), timestamp: at + 100 };
    history.push([`a${turn}`, answer]);
    rows.now = [...history];
    expect((await request.post('/__fixture/release', { data: { id, reply: { ...answer, entryId: `a${turn}` } } })).ok()).toBe(true);
    await expect(page.locator('.session-meta').getByRole('status')).toHaveText('空闲');
    await expect(thread(page).getByText(`第 ${turn} 轮答案`, { exact: true })).toBeVisible();
    // The answer ends the conversation, over the one fold of its turn: the calls the tail holds of it, no reply (its own
    // lies before the tail, as on a refreshed page; none of another turn); no earlier turn's reply comes after it, none
    // shows twice.
    await expect.poll(async () => (await shown(page)).at(-1), `turn ${turn}`).toBe(`第 ${turn} 轮答案`);
    await expect(thread(page).locator('.session-process-toggle').last(), `turn ${turn}`).toHaveAccessibleName(/^过程详情：\s*\d+ 次工具调用$/);
    const texts = await shown(page);
    for (let earlier = 1; earlier <= turn; earlier++) {
      expect(texts.filter(text => text === `第 ${earlier} 轮中段回复`), `turn ${turn}: 第 ${earlier} 轮中段回复`).toHaveLength(0);
      expect(texts.filter(text => text === `第 ${earlier} 轮答案`).length, `turn ${turn}: 第 ${earlier} 轮答案`).toBeLessThanOrEqual(1);
    }
  }
}
