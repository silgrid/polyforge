import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';

// #328's replay (session-quiet.spec.ts, mobile-session-quiet.spec.ts): one turn of a real integrator session — a user
// message, then 27 wakes over 40 minutes — desensitized (fixtures/session-quiet-replay.json: structure, roles, tool
// names and timing kept, every text, argument and key replaced).

export type Row = [string, Record<string, unknown>];
const load = (name: string): Row[] => JSON.parse(readFileSync(resolve(`test/fixtures/${name}`), 'utf8')).rows;
/** The turn as the dev.31 host wrote it, which a page still reads in the history of then. */
export const replay = load('session-quiet-replay.json');
/**
 * The same turn as the host writes it now (fixtures/session-quiet-replay-host.json): no notice for a sub-agent's own
 * command or an agent's wait on its own work; a wake left with none has the host's mark (source wake), which shows nothing.
 */
export const hostReplay = load('session-quiet-replay-host.json');
export const kind = (row: Record<string, unknown>) => row.type === 'tool' ? 'tool' : row.role as string;
/** Where the last round starts: its first notice row. */
export const lastRoundOf = (rows: Row[]) => rows.findLastIndex(([, row], index) => kind(row) === 'notice' && kind(rows[index - 1][1]) !== 'notice');
export const lastRound = lastRoundOf(replay);
const noticesAt = (rows: Row[], from: number) => {
  let to = from;
  while (kind(rows[to][1]) === 'notice') to++;
  return to;
};

export const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
export const fold = (page: Page) => thread(page).locator('.session-process-toggle');

/** Answers the session's history from `rows()`, read on every request; `hasMore`: older rows the read leaves out. */
export async function routeHistory(page: Page, id: string, rows: () => Row[], hasMore = () => false) {
  await page.route(new RegExp(`/api/sessions/${id}(?:/context)?\\?`), route => route.fulfill({ json: { sessionId: id, context: {
    messages: rows().map(([, row]) => row), entryIds: rows().map(([entry]) => entry), oldestEntryId: rows()[0]?.[0], hasMore: hasMore(),
  } } }));
}

/** Signs in and opens session `name`, through the navigation's button on a phone. */
export async function open(page: Page, name: RegExp) {
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密码').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  if ((page.viewportSize()?.width ?? 1280) < 700) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name }).click();
}

export const emit = async (request: APIRequestContext, id: string, event: object) =>
  expect((await request.post('/__fixture/emit', { data: { id, event } })).ok()).toBe(true);

/** A history row as the live stream reports it: a call's start and end, or a reply. */
export async function emitRow(request: APIRequestContext, id: string, row: Record<string, unknown>, n: number) {
  if (kind(row) === 'tool') {
    const identity = { toolCallId: `call-${n}`, toolName: row.toolName, toolKey: row.toolKey };
    await emit(request, id, { type: 'tool_execution_start', ...identity, args: row.args });
    await emit(request, id, { type: 'tool_execution_end', ...identity, isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
  } else await emit(request, id, { type: 'message_end', message: row });
}

/** The transcript in document order: `user`, `say:<text>`, `tool`, `notice`, `fold`, `head`, `working`. */
export async function order(page: Page) {
  return thread(page).locator('.session-tools').evaluate(root =>
    [...root.querySelectorAll('.session-turn-head, article.session-message, details.session-tool, .session-notice-row, .session-process-toggle, .session-working')]
      .map(node => node.matches('.session-turn-head') ? 'head' : node.matches('.session-process-toggle') ? 'fold'
        : node.matches('.session-working') ? 'working' : node.matches('details') ? 'tool' : node.matches('.session-notice-row') ? 'notice'
        : node.getAttribute('data-role') === 'user' ? 'user' : `say:${/回复 \d+/.exec(node.textContent ?? '')?.[0] ?? ''}`));
}

/** The replies each earlier round ends with, as the replayed turn has them (27 of its 28 rounds end on a reply). */
export const shownReplies = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23, 24, 25, 27, 28, 29, 30, 31]
  .map(n => `say:回复 ${n}`);
/** Ended: the rounds' last replies and the answer after the fold line and the head. */
export const endedOrder = ['user', 'fold', 'head', ...shownReplies, 'say:回复 33'];
export const endedLabel = /^过程详情：\s*已唤醒 27 次 · 5 条消息 · 123 次工具调用 · 耗时 37 分 53 秒$/;
/** How the transcript reads `rows`: a notice, but a `wake` mark, which shows nothing. */
const read = (rows: Row[]) => rows.flatMap(([, row]) => kind(row) === 'tool' ? ['tool'] : kind(row) === 'notice'
  ? row.source === 'wake' ? [] : ['notice'] : [`say:${(row.content as { text: string }[])[0].text}`]);
/** Its last round open after the rounds before, folded: running (the at-work line after it), or stopped before its answer. */
export const lastRoundOrder = (rows: Row[]) => ['user', 'fold', 'head', ...shownReplies, ...read(rows.slice(lastRoundOf(rows), -1))];
/** Running its last round, which the page joined as it started: that round's notices, calls and reply open after them. */
export const runningOrder = [...lastRoundOrder(replay), 'working'];
export const runningLabel = /^过程详情：\s*已唤醒 27 次 · 4 条消息 · 110 次工具调用$/;

/**
 * The page joins the turn as its 27th wake starts (the history holds every row up to its notices), and the round runs
 * live: its calls and its reply. Returns the history's rows, for the rest of the turn.
 */
export async function joinLastRound(page: Page, request: APIRequestContext, turn = replay) {
  const start = noticesAt(turn, lastRoundOf(turn));
  const rows = { now: turn.slice(0, start) };
  await routeHistory(page, 'seed-claude', () => rows.now);
  await emit(request, 'seed-claude', { type: 'agent_start' });
  await open(page, /^Claude 历史/);
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect.poll(async () => JSON.stringify(await (await request.get('/__fixture/streams')).json())).toContain('seed-claude');
  for (const [n, [, row]] of turn.slice(start, -1).entries()) await emitRow(request, 'seed-claude', row, n);
  return rows;
}

/** The turn's last reply: the round and the turn end, the history holding all of it. */
export async function endTurn(page: Page, request: APIRequestContext, rows: { now: Row[] }, turn = replay) {
  rows.now = turn;
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude', reply: turn.at(-1)![1] } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
}
