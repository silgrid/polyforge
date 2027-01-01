// carries: packages/ui/src/execution/cards.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CardRow } from '@polyforge/contract';
import { groupRunCards } from '../src/execution/cards.ts';
import type { ButlerPending, ButlerRow } from '../src/execution/butler-client.ts';

const card = (key: string, over: Partial<CardRow> = {}): CardRow => ({
  key, profile: 'default', workspace: '/work', project: 'alpha', status: 'running', group: 'running', ...over,
});
const ask = (id: string, slug: string): ButlerPending => ({ id, at: '2026-12-08T09:52:00Z', title: '选哪个？', cell: 'default', project: 'alpha',
  slug, options: [] });
const butler = (pending: ButlerPending[]): ButlerRow => ({ cell: 'default', project: 'alpha', pending });

test('a waiting ticket with two questions counts once, carries the newest question as reason when missing, and adds no question row', () => {
  const groups = groupRunCards([card('wi:default:wi_1', { wi: 'wi_1', slug: 'alpha#1', status: 'awaiting_answer', group: 'waiting' })],
    [butler([ask('q1', 'alpha#1'), { ...ask('q2', 'wi_1'), title: '用哪个版本？' }])]);
  assert.deepEqual(groups.waiting.map(row => row.kind), ['card']);
  assert.equal(groups.waiting.length, 1);
  assert.equal(groups.waiting[0]?.kind === 'card' ? groups.waiting[0].askReason : undefined, '用哪个版本？');
});

test('a question whose ticket has no card, or a running one, adds its own waiting row', () => {
  const running = card('wi:default:wi_run', { wi: 'wi_run', status: 'running', group: 'running' });
  const groups = groupRunCards([running], [butler([ask('q_free', 'wi_draft'), ask('q_running', 'wi_run')])]);
  assert.deepEqual(groups.waiting.map(row => row.kind === 'ask' ? row.item.id : row.kind), ['q_free', 'q_running']);
  assert.deepEqual(groups.running.map(row => row.key), ['wi:default:wi_run']);
});

test('the groups keep waiting, running and queue rows apart, and count what of the queue waits for the owner', () => {
  const queue = (status: CardRow['status'], over: Partial<CardRow> = {}) => card(status, { wi: status, group: 'queue', status, ...over });
  const groups = groupRunCards([
    card('wi:default:wi_w', { wi: 'wi_w', group: 'waiting', status: 'parked' }),
    card('wi:default:wi_r', { wi: 'wi_r', group: 'running', status: 'running' }),
    queue('start_failed'), queue('queued'), queue('ready'), queue('awaiting_check'), queue('awaiting_analysis', { slug: 'alpha#7' }), queue('draft'),
  ], [butler([ask('q_confirm', 'alpha#7')])]);
  assert.deepEqual(groups.waiting.map(row => row.kind), ['card', 'ask']);
  assert.deepEqual(groups.running.map(row => row.key), ['wi:default:wi_r']);
  assert.deepEqual(groups.queue.map(row => row.key), ['start_failed', 'queued', 'ready', 'awaiting_check', 'awaiting_analysis', 'draft']);
  assert.equal(groups.queueAsks, 3);
});

test('a run whose agents wait for their user is one waiting card, however many wait', () => {
  const run = (wi: string) => card(`run:${wi}`, { wi, profile: '@runs', project: 'runs' });
  const groups = groupRunCards([run('run_7'), run('run_8')], [], [{ hub: '@runs', wi: 'run_7' }, { hub: '@runs', wi: 'run_7' }]);
  assert.deepEqual(groups.waiting.map(({ key, row }) => [key, 'reason' in row && row.reason]), [['run:run_7', '子 agent 等你确认']]);
  assert.deepEqual(groups.running.map(({ key }) => key), ['run:run_8']);
});
