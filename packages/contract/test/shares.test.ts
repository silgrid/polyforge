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
  type ShareMark,
  type ShareOrigin,
  type ShareRow,
} from '../src/shares.ts';
import { repoRoot } from '../scripts/gen-contract.ts';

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
  assert.equal(isShareKind('agent'), true);
  assert.equal(isShareKind('skill'), true);
  assert.equal(isShareKind('workflow'), true);
  assert.equal(isShareKind('other'), false);
});

test('installedAs matches by hub, user and item across two hubs', () => {
  const items = [
    { id: 'local-1', origin: origin({ hub: 'team', user: 'usr_a', item: 'coder' }) },
    { id: 'local-2' },
  ];
  assert.equal(installedAs(row(), items)?.id, 'local-1');
  assert.equal(installedAs(row({ hub: 'other' }), items), undefined);
  assert.equal(installedAs(row({ user_id: 'usr_b' }), items), undefined);
  assert.equal(installedAs(row({ item: 'reviewer' }), items), undefined);
});

test('hasNews detects newer hash and skips same, seen, withdrawn and self-published hashes', () => {
  const base = origin({ hash: 'h1' });
  const newer = row({ hash: 'h2', version: '20261231.2' });

  assert.equal(hasNews(undefined, [newer]), undefined);
  assert.equal(hasNews(base, [row({ hash: 'h1' })]), undefined);
  assert.equal(hasNews(base, []), undefined);
  assert.equal(hasNews(base, [newer]), newer);
  assert.equal(hasNews({ ...base, seen: 'h2' }, [newer]), undefined);
  assert.equal(hasNews({ ...base, seen: 'h2' }, [row({ hash: 'h3' })])?.hash, 'h3');

  const selfMarks: ShareMark[] = [{ hub: 'team', hash: 'h2' }];
  assert.equal(hasNews(base, [newer], selfMarks), undefined);
  assert.equal(hasNews(base, [row({ hash: 'h3' })], selfMarks)?.hash, 'h3');
  assert.equal(hasNews(base, [newer], [{ hub: 'other', hash: 'h2' }]), newer);
});

test('onlineMark matches only live rows published by me for this item across hubs', () => {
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

  const live = onlineMark(marks, 'coder', rows);
  assert.deepEqual(
    live.map(r => `${r.hub}:${r.hash}`),
    ['team:h1', 'lab:h2'],
  );
  assert.deepEqual(onlineMark(undefined, 'coder', rows), []);
});
