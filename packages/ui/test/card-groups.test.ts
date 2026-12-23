// carries: packages/ui/src/execution/cards.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CardRow } from '@polyforge/contract';
import { groupRunCards, withoutQueueTab } from '../src/execution/cards.ts';
import type { ButlerPending, ButlerRow } from '../src/execution/butler-client.ts';

const card = (key: string, over: Partial<CardRow> = {}): CardRow => ({
  key, profile: 'default', workspace: '/work', project: 'alpha', status: 'running', group: 'running', ...over,
});
const ask = (id: string, slug?: string): ButlerPending => ({ id, at: '2026-12-08T09:52:00Z', title: '选哪个？', cell: 'default', project: 'alpha',
  ...(slug ? { slug } : {}), options: [] });
const butler = (pending: ButlerPending[], state: ButlerRow['state'] = 'running'): ButlerRow =>
  ({ cell: 'default', project: 'alpha', cwd: '/work', state, generation: 1, pending });

test('a waiting ticket with two questions counts once, and no question row is added', () => {
  const groups = groupRunCards([card('wi:default:wi_1', { wi: 'wi_1', slug: 'alpha#1', status: 'awaiting_answer', group: 'waiting' })],
    [butler([ask('q1', 'alpha#1'), ask('q2', 'wi_1')])]);
  assert.deepEqual(groups.waiting.map(row => row.kind), ['card']);
  assert.equal(groups.waiting.length, 1);
});

test('a question with no ticket, or pointing at a running ticket, adds its own waiting row', () => {
  const running = card('wi:default:wi_run', { wi: 'wi_run', status: 'running', group: 'running' });
  const groups = groupRunCards([running], [butler([ask('q_free'), ask('q_running', 'wi_run')])]);
  assert.deepEqual(groups.waiting.map(row => row.kind === 'ask' ? row.item.id : row.kind), ['q_free', 'q_running']);
  assert.deepEqual(groups.running.map(row => row.key), ['wi:default:wi_run']);
});

test('stopped and model-less butlers each add a waiting row; a running butler adds none', () => {
  const rows = [
    butler([], 'running'),
    { ...butler([], 'stopped'), project: 'beta' },
    { ...butler([], 'no-model'), project: 'gamma' },
  ];
  const groups = groupRunCards([], rows);
  assert.deepEqual(groups.waiting.map(row => row.kind === 'butler' ? `${row.row.project}:${row.row.state}` : row.kind),
    ['beta:stopped', 'gamma:no-model']);
});

test('the three groups keep waiting, running and queued rows apart', () => {
  const groups = groupRunCards([
    card('wi:default:wi_w', { wi: 'wi_w', group: 'waiting', status: 'parked' }),
    card('wi:default:wi_r', { wi: 'wi_r', group: 'running', status: 'running' }),
    card('wi:default:wi_q', { wi: 'wi_q', group: 'queued', status: 'queued', waiting: 'taking' }),
  ], []);
  assert.deepEqual([groups.waiting.length, groups.running.length, groups.queued.length], [1, 1, 1]);
});

test('without the 队列 tab the panel keeps the cards it had', () => {
  const queue = (status: CardRow['status'], over: Partial<CardRow> = {}) => card(status, { group: 'queue', status, ...over });
  const { cards } = withoutQueueTab({ failures: [], cards: [card('run'), queue('start_failed'), queue('queued'), queue('ready'), queue('awaiting_analysis'),
    queue('draft'), queue('awaiting_analysis', { key: 'unbound', noWorkflow: true })] });
  assert.deepEqual(cards?.map(row => [row.key, row.group]), [['run', 'running'], ['start_failed', 'waiting'], ['queued', 'queued'], ['awaiting_analysis', 'waiting']]);
});
