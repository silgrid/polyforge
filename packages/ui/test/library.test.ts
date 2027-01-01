// carries: packages/ui/src/kit/library/library.ts
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import type { LaneEntry, ShareOrigin, ShareRow } from '@polyforge/contract';
import {
  agentTypeRank,
  formatLibraryOption,
  isCustom,
  isInstalledVersion,
  isLaneBuiltin,
  isLaneModified,
  laneLibraryGroups,
  laneLocalTags,
  laneOptionLabel,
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

test('custom means neither builtin, customized builtin, nor installed from AIHub', () => {
  assert.equal(isCustom({ builtin: false }), true);
  assert.equal(isCustom({ builtin: true }), false);
  assert.equal(isCustom({ builtin: false, customized: true }), false);
  assert.equal(isCustom({ builtin: false, origin: origin('小满', 'a') }), false);
  assert.equal(isCustom({ builtin: true, origin: origin('小满', 'a') }), false);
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
    { id: 'lane-authoring', name: '写工作流', builtin: true },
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
    ['ticket-talk', 'lane-authoring', 'polyforge', 'hub-a', 'hub-b'],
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

test('libraryTags lets callers override published status independently of item-level share marks', () => {
  const hubOrigin = origin('小满', 'api-check', 'old-hash');
  const rows = [
    shareRow('agent', '小满', 'api-check', 'new-hash'),
    shareRow('agent', '我', 'my-agent', 'pub-hash', true),
  ];
  assert.deepEqual(
    libraryTags({
      builtin: false,
      shareKind: 'agent',
      shareId: 'my-agent',
      shared: [{ hub: 'team', hash: 'pub-hash' }],
      published: false,
      shareRows: rows,
    }),
    [],
  );
  assert.deepEqual(
    libraryTags({
      builtin: false,
      origin: hubOrigin,
      modified: true,
      shareKind: 'agent',
      shareId: 'api-check',
      shared: [{ hub: 'team', hash: 'other-hash' }],
      published: true,
      shareRows: rows,
    }),
    [
      { label: 'AIHub · 小满' },
      { label: '已修改' },
      { label: '有更新', tone: 'blue' },
      { label: '已公开', tone: 'green' },
    ],
  );
});

test('workflow helpers keep customized built-ins in installed, omit 已修改 while pending, and format select options', () => {
  const hubOrigin = origin('小满', 'docs-review');
  const entries: LaneEntry[] = [
    { name: 'develop', source: 'workspace', version: 0, builtin: false, customized: true, news: true, versionLabel: '20261231.1' },
    { name: 'epic', source: 'factory', version: 1, builtin: true },
    { name: 'docs-review', source: 'workspace', version: 0, builtin: false, origin: hubOrigin, versionLabel: 'AIHub 20261230.1' },
    { name: 'docs-edited', source: 'workspace', version: 0, builtin: false, origin: origin('阿青', 'docs-edited'), versionLabel: '20261231.2' },
    { name: 'docs-pending', source: 'workspace', version: 0, builtin: false, origin: hubOrigin, versionLabel: '20261231.3', pending: true },
    { name: 'z-local', source: 'workspace', version: 1, builtin: false, versionLabel: '1' },
    { name: 'a-local', source: 'workspace', version: 1, builtin: false, versionLabel: '1' },
  ];

  assert.equal(isInstalledVersion(hubOrigin, 'AIHub 20261230.1'), true);
  assert.equal(isInstalledVersion(hubOrigin, '20261231.2'), false);
  assert.equal(isLaneBuiltin(entries[0]!), true);
  assert.equal(isLaneBuiltin(entries[1]!), true);
  assert.equal(isLaneBuiltin(entries[2]!), false);
  assert.equal(isLaneModified(entries[0]!), true);
  assert.equal(isLaneModified(entries[1]!), false);
  assert.equal(isLaneModified(entries[2]!), false);
  assert.equal(isLaneModified(entries[3]!), true);
  assert.equal(isLaneModified(entries[4]!), false);
  assert.equal(isLaneModified({ customized: true, pending: true }), false);

  const groups = laneLibraryGroups(entries);
  assert.deepEqual(groups.map(group => group.label), ['已安装', '自定义']);
  assert.deepEqual(
    groups[0]!.rows.map(row => row.name),
    ['develop', 'epic', 'docs-edited', 'docs-pending', 'docs-review'],
  );
  assert.deepEqual(
    groups[1]!.rows.map(row => row.name),
    ['a-local', 'z-local'],
  );

  assert.deepEqual(laneLocalTags(entries[0]!), [
    { label: '内置' },
    { label: '已修改' },
    { label: '有更新', tone: 'blue' },
  ]);
  assert.equal(laneOptionLabel(entries[0]!), 'develop · 内置 · 已修改 · 有更新');
  assert.equal(laneOptionLabel(entries[1]!), 'epic · 内置');
  assert.equal(laneOptionLabel(entries[2]!), 'docs-review · AIHub · 小满');
  assert.equal(laneOptionLabel(entries[3]!), 'docs-edited · AIHub · 阿青 · 已修改');
  assert.equal(laneOptionLabel(entries[4]!), 'docs-pending · AIHub · 小满');
  assert.equal(laneOptionLabel(entries[5]!), 'z-local');
  assert.equal(formatLibraryOption('x', [{ label: '内置' }, { label: '已修改' }]), 'x · 内置 · 已修改');
  assert.equal(formatLibraryOption('x', []), 'x');
});

test('versionName and inUseText label modified built-in and AIHub versions as 自定义', () => {
  const code = buildSync({
    entryPoints: [new URL('../src/kit/library/VersionHistory.tsx', import.meta.url).pathname],
    bundle: true, platform: 'node', jsx: 'automatic', external: ['react'], format: 'cjs', write: false, loader: { '.css': 'empty' },
  }).outputFiles[0].text;
  const mod = { exports: {} };
  const req = createRequire(import.meta.url);
  new Function('module', 'require', code)(mod, req);
  const { versionName, inUseText } = mod.exports as typeof import('../src/kit/library/VersionHistory.tsx');
  const hubOrigin = origin('小满', 'a');

  assert.equal(versionName({ builtin: true }, '20261231.1'), '自定义 20261231.1');
  assert.equal(versionName({ builtin: false, origin: hubOrigin }, '20261231.1'), '自定义 20261231.1');
  assert.equal(versionName({ builtin: false }, '20261231.1'), '20261231.1');
  assert.equal(inUseText({ builtin: true }, '20261231.1'), '当前使用的是自定义 20261231.1。');
  assert.equal(inUseText({ builtin: false, origin: hubOrigin }), '当前使用的是 AIHub 20261230.1。');
});
