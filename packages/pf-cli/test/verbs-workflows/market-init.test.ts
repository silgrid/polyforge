// market-init.test.ts — `pf workflows market --init`: a host whose Bundle ships no lanes takes the official lanes its
// set names from a market, each at the version the set names, into its own AIHub and installed for every project. pf
// runs as a child process over temp directories only (registry-fake.ts); the market is another fake registry over
// loopback HTTP (run in a network namespace of its own).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeWorkflowArchive, workflowArchiveHash } from '@polyforge/pf-core/aihub';
import { ContractVersion, OfficialFile, type OfficialSet } from '@polyforge/pf-core/workflow';
import { FakeRegistry, laneFiles, pf, startBench, writeLane } from './registry-fake.ts';

const T = { timeout: 90_000 };

const files = (name: string, extra: Record<string, string> = {}) => laneFiles(name, {
  'workflow.yaml': `contract: ${ContractVersion}\nname: ${name}\ndescription: ${name} (an official lane)\nsteps:\n  - id: work\n    budget: { wall_minutes: 30 }\n`, ...extra,
});
const archiveOf = (f: Record<string, string>) => encodeWorkflowArchive(Object.entries(f).map(([path, text]) => ({ path, bytes: Buffer.from(text, 'utf8') })));
const hashOf = (f: Record<string, string>) => workflowArchiveHash(archiveOf(f));

test('market --init copies each official lane at the version the set names, leaves what is there, and says what it could not', T, async () => {
  const market = new FakeRegistry();
  market.market = true;
  market.seed('alpha', archiveOf(files('alpha')), { contract: ContractVersion });
  market.seed('beta', archiveOf(files('beta', { 'README.md': 'a later edit\n' })), { contract: ContractVersion });
  market.seed('beta', archiveOf(files('beta')), { contract: ContractVersion });
  market.seed('beta', archiveOf(files('beta', { 'README.md': 'newer than the release\n' })), { contract: ContractVersion });
  const server = createServer((req, res) => {
    const a = market.handle({ method: req.method ?? 'GET', path: req.url ?? '', body: '' });
    res.writeHead(a.status, { 'Content-Type': Buffer.isBuffer(a.body) ? 'application/octet-stream' : 'application/json' });
    res.end(a.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const b = await startBench(new FakeRegistry());
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const set: OfficialSet = { version: 1, release: '0.3.0-rc.3', history: [], lanes: ['alpha', 'beta', 'gamma', 'delta', 'shipped'].map((name) => ({
      name, kind: 'lane' as const, hash: hashOf(files(name)), contract: ContractVersion,
    })) };
    writeFileSync(join(b.root, OfficialFile), JSON.stringify(set));
    writeLane(b.root, 'shipped', files('shipped')); // a development checkout's own lane: nothing to install
    b.reg.seed('delta', archiveOf(files('delta', { 'README.md': 'my edit\n' })), { contract: ContractVersion });
    let r = await pf(b, ['workflows', 'install', 'delta']);
    assert.equal(r.code, 0, r.stderr);

    r = await pf(b, ['--json', 'workflows', 'market', '--init', '--url', url]);
    assert.equal(r.code, 1, 'gamma is in no market');
    const rows = (JSON.parse(r.stdout) as { lanes: { name: string; state: string; version: number; reason?: string }[] }).lanes;
    assert.deepEqual(rows.map((x) => [x.name, x.state, x.version]), [['alpha', 'copied', 1], ['beta', 'copied', 1], ['gamma', 'unavailable', 0], ['delta', 'present', 1]]);
    assert.match(rows[2]!.reason!, /has no version of gamma this release shipped|workflow "gamma"/);
    assert.match(rows[3]!.reason!, /a version no release of this host shipped/);
    assert.equal(b.reg.workflows.get('beta')!.versions[0]!.content_hash, set.lanes[1]!.hash, 'the version the set names, not the market\'s newest');
    assert.deepEqual([...b.reg.laneInstalls.keys()].sort(), ['alpha', 'beta', 'delta'], 'installed for every project');

    r = await pf(b, ['workflows', 'market', '--init', '--url', url]);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /^alpha +present v1\n/m, 'a second run copies nothing again');
    assert.equal(b.reg.workflows.get('alpha')!.versions.length, 1);

    r = await pf(b, ['workflows', 'market', '--url', url]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /--url names the market --init copies from/);
  } finally {
    await b.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
