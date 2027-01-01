// carries: packages/ui/src/kit/library/library.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ShareOrigin, ShareRow } from '@polyforge/contract';
import {
  agentTypeRank,
  isCustom,
  isInstalled,
  libraryGroups,
  libraryTags,
  partitionLibrary,
  pickLibraryItem,
  skillTypeRank,
} from '../src/kit/library/library.ts';

const origin = (by: string, item: string, hash = 'h1'): ShareOrigin => ({
  hub: 'team',
  user: `usr_${by}`,
  item,
  by,
  version: '20261230.1',
  at: '2026-12-30T10:00:00Z',
  hash,
});

const shareRow = (kind: 'agent' | 'skill' | 'workflow', by: string, item: string, hash: string, mine = false): ShareRow => ({
  hub: 'team',
  kind,
  user_id: `usr_${by}`,
  user_name: by,
  item,
  name: item,
  note: '',
  version: '20261231.1',
  hash,
  shared_at: '2026-12-31T10:00:00Z',
  mine,
  removable: mine,
});

test('custom means neither builtin nor installed from AIHub, with builtin taking precedence', () => {
  assert.equal(isCustom({ builtin: false }), true);
  assert.equal(isInstalled({ builtin: false }), false);
  assert.equal(isCustom({ builtin: true }), false);
  assert.equal(isInstalled({ builtin: true }), true);
  assert.equal(isCustom({ builtin: false, origin: origin('小满', 'a') }), false);
  assert.equal(isInstalled({ builtin: false, origin: origin('小满', 'a') }), true);
  assert.equal(isCustom({ builtin: true, origin: origin('小满', 'a') }), false);
  assert.equal(isInstalled({ builtin: true, origin: origin('小满', 'a') }), true);
});

test('agents partition into installed then custom, sorted by source, author, type tag, host order or name', () => {
  type Row = { id: string; name: string; builtin: boolean; origin?: ShareOrigin; onDuty?: boolean; callable?: boolean; timer?: boolean };
  const items: Row[] = [
    { id: 'coder', name: '写代码', builtin: true, callable: true },
    { id: 'docs', name: '写文档', builtin: true },
    { id: 'review', name: '代码审查', builtin: true, callable: true },
    { id: 'liaison', name: '联络员', builtin: true, onDuty: true },
    { id: 'hub-b2', name: 'b2', builtin: false, origin: origin('乙', 'b2') },
    { id: 'hub-a2', name: 'a2', builtin: false, origin: origin('甲', 'a2'), callable: true },
    { id: 'hub-a1', name: 'a1', builtin: false, origin: origin('甲', 'a1'), onDuty: true },
    { id: 'hub-b1', name: 'b1', builtin: false, origin: origin('乙', 'b1'), timer: true },
    { id: 'own-plain-z', name: 'z-普通', builtin: false },
    { id: 'own-call', name: 'm-可派', builtin: false, callable: true },
    { id: 'own-duty-call', name: 'z-值守且可派', builtin: false, onDuty: true, callable: true },
    { id: 'own-timer', name: 'a-定时', builtin: false, timer: true },
    { id: 'own-plain-a', name: 'a-普通', builtin: false },
  ];
  const { installed, custom } = partitionLibrary(items, {
    name: row => row.name,
    builtin: row => row.builtin,
    origin: row => row.origin,
    typeRank: row => agentTypeRank(row, row.timer),
  });
  assert.deepEqual(
    installed.map(row => row.id),
    ['liaison', 'coder', 'review', 'docs', 'hub-a1', 'hub-a2', 'hub-b1', 'hub-b2'],
  );
  assert.deepEqual(
    custom.map(row => row.id),
    ['own-duty-call', 'own-timer', 'own-call', 'own-plain-a', 'own-plain-z'],
  );
});

test('skills keep editable builtins in host order, put read-only builtins after them, and sort AIHub skills by author and name', () => {
  type Row = { id: string; name: string; builtin: boolean; fixed?: string; origin?: ShareOrigin };
  const items: Row[] = [
    { id: 'polyforge', name: '用 Polyforge', builtin: true, fixed: '只读' },
    { id: 'ticket-talk', name: '聊票', builtin: true },
    { id: 'output-format', name: '回复格式', builtin: true },
    { id: 'polyforge-feedback', name: '反馈问题', builtin: true, fixed: '只读' },
    { id: 'hub-b', name: 'b-技能', builtin: false, origin: origin('小满', 'hub-b') },
    { id: 'hub-a', name: 'a-技能', builtin: false, origin: origin('小满', 'hub-a') },
  ];
  const groups = libraryGroups(items, {
    name: row => row.name,
    builtin: row => row.builtin,
    origin: row => row.origin,
    typeRank: skillTypeRank,
  });
  assert.deepEqual(groups.map(group => group.label), ['已安装']);
  assert.deepEqual(
    groups[0]!.rows.map(row => row.id),
    ['ticket-talk', 'output-format', 'polyforge', 'polyforge-feedback', 'hub-a', 'hub-b'],
  );
});

test('tags show source, read-only, type tags, and simultaneous modified and update status without requiring ShareKind', () => {
  const hubOrigin = origin('小满', 'api-check', 'old-hash');
  assert.deepEqual(
    libraryTags({
      builtin: true,
      modified: true,
      officialNews: true,
      typeTags: [{ label: '值守', tone: 'blue' }],
      statusTags: [{ label: '重启后生效', tone: 'amber' }],
    }),
    [
      { label: '内置' },
      { label: '值守', tone: 'blue' },
      { label: '已修改' },
      { label: '有更新', tone: 'blue' },
      { label: '重启后生效', tone: 'amber' },
    ],
  );
  assert.deepEqual(
    libraryTags({
      builtin: true,
      readOnly: true,
    }),
    [{ label: '内置' }, { label: '只读' }],
  );
  assert.deepEqual(
    libraryTags({
      builtin: false,
      origin: hubOrigin,
      modified: true,
      shareKind: 'agent',
      shareId: 'api-check',
      shareRows: [shareRow('agent', '小满', 'api-check', 'new-hash')],
    }),
    [
      { label: 'AIHub · 小满' },
      { label: '已修改' },
      { label: '有更新', tone: 'blue' },
    ],
  );
  assert.deepEqual(
    libraryTags({
      builtin: false,
      origin: hubOrigin,
      modified: true,
    }),
    [
      { label: 'AIHub · 小满' },
      { label: '已修改' },
    ],
  );
  assert.deepEqual(
    libraryTags({
      builtin: false,
      shareKind: 'skill',
      shareId: 'my-skill',
      shared: [{ hub: 'team', hash: 'pub-hash' }],
      shareRows: [shareRow('skill', '我', 'my-skill', 'pub-hash', true)],
    }),
    [{ label: '已公开', tone: 'green' }],
  );
  assert.deepEqual(
    libraryTags({
      builtin: true,
      origin: hubOrigin,
    }),
    [{ label: '内置' }],
  );
});

test('pickLibraryItem keeps explicit selection, otherwise picks first visible row, falling back to first installed when folded empty', () => {
  const installed = [{ id: 'a' }, { id: 'b' }];
  const custom = [{ id: 'c' }];
  const all = [...installed, ...custom];
  const keyOf = (row: { id: string }) => row.id;

  assert.equal(pickLibraryItem({ selected: undefined, keyOf, all, visible: all, installed })?.id, 'a');
  assert.equal(pickLibraryItem({ selected: undefined, keyOf, all, visible: custom, installed })?.id, 'c');
  assert.equal(pickLibraryItem({ selected: undefined, keyOf, all: installed, visible: [], installed })?.id, 'a');
  assert.equal(pickLibraryItem({ selected: 'b', keyOf, all: installed, visible: [], installed })?.id, 'b');
  assert.equal(pickLibraryItem({ selected: 'gone', keyOf, all, visible: custom, installed })?.id, 'c');
});
