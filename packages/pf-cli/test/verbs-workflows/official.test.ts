// official.test.ts — the host Bundle's official lane set as `pf workflows install` and the market read it: an official
// version's looser access needs no --yes; the market version a host takes is the one its set names, else the newest
// whose contract it reads, else none with the reason. pf runs as a child process over temp directories only
// (registry-fake.ts); the market is read over loopback HTTP (run in a network namespace of its own).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeWorkflowArchive, workflowArchiveHash } from '@polyforge/pf-core/aihub';
import { ContractVersion, MinContractVersion, OfficialFile, type OfficialSet } from '@polyforge/pf-core/workflow';
import { marketChoice, marketListing } from '../../src/verbs/workflows/market.ts';
import { FakeRegistry, laneFiles, pf, startBench } from './registry-fake.ts';

const T = { timeout: 60_000 };

function archiveOf(files: Record<string, string>): Buffer {
  return encodeWorkflowArchive(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text, 'utf8') })));
}

const openLane = { ...laneFiles('open'), 'workflow.yaml': 'contract: 2\nname: open\ndescription: d\nsteps:\n  - id: work\n    budget: { wall_minutes: 30 }\n    access: { network: open }\n' };
const openHash = workflowArchiveHash(archiveOf(openLane));

function setOf(lanes: { name: string; hash: string }[], history: { name: string; hash: string; release: string }[] = []): OfficialSet {
  return { version: 1, release: '0.3.0-rc.3', lanes: lanes.map((l) => ({ ...l, kind: 'lane' as const, contract: ContractVersion })), history };
}

test('install: an official version\'s looser access needs no --yes; the plan says it is official and the confirmation is still recorded', T, async () => {
  const b = await startBench(new FakeRegistry());
  try {
    b.reg.seed('open', archiveOf(openLane), { contract: 2 });
    let r = await pf(b, ['workflows', 'install', 'open', '--dry-run']);
    assert.equal(r.code, 1, 'a third party\'s looser version waits for --yes');
    assert.match(r.stdout, /confirm it \(--yes\)/);
    writeFileSync(join(b.root, OfficialFile), JSON.stringify(setOf([{ name: 'open', hash: openHash }])));
    r = await pf(b, ['--json', 'workflows', 'install', 'open', '--dry-run']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual((JSON.parse(r.stdout) as { plan: { official: unknown; blockers: string[] } }).plan.official, { name: 'open', release: '0.3.0-rc.3' });
    r = await pf(b, ['workflows', 'install', 'open']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /official: released with 0\.3\.0-rc\.3; nothing to confirm/);
    const record = join(b.dir, 'pfdata', 'lane-confirmations.json');
    assert.ok(existsSync(record));
    assert.equal((JSON.parse(readFileSync(record, 'utf8')) as { confirmed: { hash: string }[] }).confirmed[0]!.hash, openHash);
    // A set that cannot be read trusts nothing.
    writeFileSync(join(b.root, OfficialFile), '{');
    r = await pf(b, ['workflows', 'install', 'open', '--dry-run']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /official lane set is unreadable/);
  } finally {
    await b.close();
  }
});

test('marketChoice: the official version first, else the newest this host reads, else none with the reason', T, () => {
  const v = (version: number, contract: number, tag = String(version)) => ({
    name: 'x', version, content_hash: `sha256:${tag.padStart(64, '0')}`, contract, size: 1, published_at: 't',
  });
  const versions = [v(1, MinContractVersion), v(2, ContractVersion), v(3, ContractVersion + 1)];
  const none = setOf([]);
  assert.deepEqual(marketChoice('x', 3, versions, none), {
    version: 2, content_hash: versions[1]!.content_hash, contract: ContractVersion, official: null, newer: 3, needs: 0, reason: '',
  });
  const ours = setOf([{ name: 'x', hash: versions[0]!.content_hash }]);
  const picked = marketChoice('x', 3, versions, ours);
  assert.deepEqual([picked.version, picked.official, picked.newer], [1, { name: 'x', release: '0.3.0-rc.3' }, 3], 'the release\'s own version, a newer one beside it');
  // an earlier release's hash is official too
  const was = marketChoice('x', 2, versions.slice(0, 2), setOf([], [{ name: 'x', hash: versions[1]!.content_hash, release: '0.3.0-rc.2' }]));
  assert.deepEqual([was.version, was.official], [2, { name: 'x', release: '0.3.0-rc.2' }]);
  const newer = marketChoice('x', 3, [versions[2]!], none);
  assert.equal(newer.version, 0);
  assert.equal(newer.needs, ContractVersion + 1);
  assert.match(newer.reason, new RegExp(`v3 declares workflow contract ${ContractVersion + 1}; this host reads contracts .*: upgrade the host`));
  const old = marketChoice('x', 1, [v(1, MinContractVersion - 1)], none);
  assert.equal(old.version, 0);
  assert.doesNotMatch(old.reason, /upgrade the host/);
});

test('marketListing: each lane with the version this host takes; the versions are read only when the newest does not settle it', T, async () => {
  const reg = new FakeRegistry();
  reg.market = true;
  reg.seed('plain', archiveOf(laneFiles('plain')), { contract: ContractVersion });
  reg.seed('ahead', archiveOf(laneFiles('ahead')), { contract: ContractVersion });
  reg.seed('ahead', archiveOf({ ...laneFiles('ahead'), 'README.md': 'v2\n' }), { contract: ContractVersion + 1 });
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? '');
    const a = reg.handle({ method: req.method ?? 'GET', path: req.url ?? '', body: '' });
    res.writeHead(a.status, { 'Content-Type': 'application/json' });
    res.end(a.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const l = await marketListing(url);
    assert.equal(l.state, 'ok');
    assert.deepEqual([l.choices.plain!.version, l.choices.plain!.newer], [1, 0]);
    assert.deepEqual([l.choices.ahead!.version, l.choices.ahead!.newer], [1, 2]);
    assert.ok(!seen.includes('/api/v1/market/workflows/plain'), 'a readable newest version settles it');
    assert.ok(seen.includes('/api/v1/market/workflows/ahead'));
    reg.market = false;
    const closed = await marketListing(url);
    assert.deepEqual([closed.state, closed.choices], ['closed', {}]);
    assert.equal((await marketListing('ftp://x')).state, 'unreachable');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
