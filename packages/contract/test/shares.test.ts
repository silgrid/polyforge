import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SHARE_CONTENT_MAX_BYTES,
  hasNews,
  installedAs,
  isShareKind,
  onlineMark,
  type ShareKind,
  type ShareMark,
  type ShareOrigin,
  type ShareRow,
} from '../src/shares.ts';
import { repoRoot } from '../scripts/gen-contract.ts';
import type { SharedItem } from '../src/contract/gen/api.ts';

function row(overrides: Partial<ShareRow> = {}): ShareRow {
  return {
    hub: 'team',
    kind: 'agent',
    user_id: 'usr_a',
    user_name: '小满',
    item: 'coder',
    name: '代码助手',
    note: '写代码',
    version: '20261231.1',
    hash: 'h1',
    shared_at: '2026-12-31T00:00:00Z',
    mine: false,
    removable: false,
    ...overrides,
  };
}

function origin(overrides: Partial<ShareOrigin> = {}): ShareOrigin {
  return {
    hub: 'team',
    user: 'usr_a',
    item: 'coder',
    by: '小满',
    version: '20261231.1',
    at: '2026-12-31T00:00:00Z',
    hash: 'h1',
    ...overrides,
  };
}

test('share content limit matches Go api constant', () => {
  const go = readFileSync(join(repoRoot, 'internal/common/api/shares.go'), 'utf8');
  assert.match(go, new RegExp(`ShareContentMaxBytes\\s*=\\s*${SHARE_CONTENT_MAX_BYTES >> 20} << 20`));
  const sample: ShareRow = row();
  const asApi: SharedItem & { hub: string; kind: ShareKind } = sample;
  const back: ShareRow = asApi;
  assert.equal(back.hub, 'team');
});

test('isShareKind accepts only agent, skill, workflow and automation', () => {
  assert.equal(isShareKind('agent'), true);
  assert.equal(isShareKind('skill'), true);
  assert.equal(isShareKind('workflow'), true);
  assert.equal(isShareKind('automation'), true);
  assert.equal(isShareKind('other'), false);
  assert.equal(isShareKind(null), false);
});

test('installedAs matches by kind, hub, user and item across two hubs', () => {
  const items = [
    { id: 'local-1', origin: origin({ hub: 'team', user: 'usr_a', item: 'coder' }) },
    { id: 'local-2' },
  ];
  assert.equal(installedAs('agent', row(), items)?.id, 'local-1');
  assert.equal(installedAs('agent', row({ hub: 'other' }), items), undefined);
  assert.equal(installedAs('agent', row({ user_id: 'usr_b' }), items), undefined);
  assert.equal(installedAs('agent', row({ item: 'reviewer' }), items), undefined);
});

test('hasNews detects newer hash and skips same, seen, withdrawn and self-published hashes', () => {
  const base = origin({ hash: 'h1' });
  const newer = row({ hash: 'h2', version: '20261231.2' });

  assert.equal(hasNews('agent', undefined, [newer]), undefined);
  assert.equal(hasNews('agent', base, [row({ hash: 'h1' })]), undefined);
  assert.equal(hasNews('agent', base, []), undefined);
  assert.equal(hasNews('agent', base, [newer]), newer);
  assert.equal(hasNews('agent', { ...base, seen: 'h2' }, [newer]), undefined);
  assert.equal(hasNews('agent', { ...base, seen: 'h2' }, [row({ hash: 'h3' })])?.hash, 'h3');

  const selfMarks: ShareMark[] = [{ hub: 'team', hash: 'h2' }];
  assert.equal(hasNews('agent', base, [newer], selfMarks), undefined);
  assert.equal(hasNews('agent', base, [row({ hash: 'h3' })], selfMarks)?.hash, 'h3');
  assert.equal(hasNews('agent', base, [newer], [{ hub: 'other', hash: 'h2' }]), newer);
});

test('onlineMark matches only live rows published by me for this kind and item across hubs', () => {
  const marks: ShareMark[] = [
    { hub: 'team', hash: 'h1' },
    { hub: 'team', hash: 'h1' },
    { hub: 'lab', hash: 'h2' },
    { hub: 'old-hub', hash: 'h3' },
  ];
  const rows: ShareRow[] = [
    row({ hub: 'team', item: 'coder', hash: 'h1', mine: true }),
    row({ hub: 'team', item: 'coder', hash: 'h1', user_id: 'usr_b', mine: false }),
    row({ hub: 'lab', item: 'coder', hash: 'h2', mine: true }),
    row({ hub: 'lab', item: 'other', hash: 'h2', mine: true }),
    row({ hub: 'old-hub', item: 'coder', hash: 'h9', mine: true }),
  ];

  const live = onlineMark('agent', marks, 'coder', rows);
  assert.deepEqual(
    live.map(r => `${r.hub}:${r.hash}`),
    ['team:h1', 'lab:h2'],
  );
  assert.deepEqual(onlineMark('agent', undefined, 'coder', rows), []);
});

test('same-name skill and workflow are not confused by installedAs, hasNews or onlineMark', () => {
  const skillOrigin = origin({ item: 'release', hash: 'h1' });
  const skills = [{ id: 'release', origin: skillOrigin }];
  const workflowRow = row({ kind: 'workflow', item: 'release', hash: 'h2', mine: true });
  const skillRow = row({ kind: 'skill', item: 'release', hash: 'h1', mine: true });
  const marks: ShareMark[] = [{ hub: 'team', hash: 'h2' }];

  assert.equal(installedAs('skill', workflowRow, skills), undefined);
  assert.equal(installedAs('skill', skillRow, skills)?.id, 'release');
  assert.equal(hasNews('skill', skillOrigin, [workflowRow]), undefined);
  assert.equal(hasNews('skill', skillOrigin, [workflowRow, skillRow]), undefined);
  assert.deepEqual(onlineMark('skill', marks, 'release', [workflowRow]), []);
  assert.equal(onlineMark('workflow', marks, 'release', [workflowRow]).length, 1);
});
