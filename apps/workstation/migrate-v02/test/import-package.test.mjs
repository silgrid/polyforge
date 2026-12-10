// carries: apps/workstation/migrate-v02/import-v02.mjs
// The package reader (MIG-EXP §1/§3/§4): format and exporter registry, the tar subset (regular files and pax only, no
// links, no `..` or absolute paths), members exactly the manifest's entries in order with matching sha256 and size,
// expansion bound; and the pure helpers (memory body, reference rewriting, topological order).
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { KNOWN_EXPORTER_SHAS, acceptedExporters, memoryBody, normalizeManifest, topoOrder } from '../import-v02.mjs';
import { exporterSha, run, scene } from './import-helpers.mjs';

const file = (path, text, kind = 'file') => ({ path, data: Buffer.from(text), kind });

function refused(t, pkgOptions, code) {
  const s = scene(t, { mode: 'external', ...pkgOptions });
  const { code: exit, out } = run(s, 'inspect');
  assert.equal(exit, 1, JSON.stringify(out));
  assert.equal(out.ok, false);
  assert.equal(out.code, code, out.detail);
  // nothing unpacked survives a refused package
  assert.equal(existsSync(join(s.work, 'pkg')), false);
  assert.deepEqual(readdirSync(s.work).filter(name => name.startsWith('.unpack-')), []);
  return out;
}

test('a well-formed external package unpacks and previews', t => {
  const s = scene(t, { mode: 'external', files: [file('files/a.txt', 'a'), file(`files/${'d/'.repeat(60)}long.txt`, 'long path via pax')] });
  const { code, out } = run(s, 'inspect');
  assert.equal(code, 0, JSON.stringify(out));
  assert.equal(out.counts.files, 2);
  assert.equal(out.counts.filesNew, 2);
  assert.equal(out.package.format, 'pf-v02-export/1');
});

test('an unknown format is refused', t => {
  refused(t, { manifest: { format: 'pf-v02-export/3' } }, 'pkg-format');
});

test('a v2 package (pf-v02-export/2) unpacks and previews beside v1', t => {
  const s = scene(t, { mode: 'external', files: [file('files/a.txt', 'a'), file('environment/snapshot.json', '{"format":"pf-environment-snapshot/1"}', 'environment')],
    manifest: { format: 'pf-v02-export/2', environment: 'environment/snapshot.json', credentials: [{ name: 'ssh', purpose: 'SSH 密钥', source: 'found' }],
      rebuildable: { files: 3, bytes: 300, reasons: { dependencies: { files: 3, bytes: 300 } } } } });
  const { code, out } = run(s, 'inspect');
  assert.equal(code, 0, JSON.stringify(out));
  assert.equal(out.package.format, 'pf-v02-export/2');
  assert.deepEqual(out.credentials, [{ name: 'ssh', purpose: 'SSH 密钥', source: 'found' }]);
  assert.equal(out.environment, 'environment/snapshot.json');
  assert.ok(out.notCarried.some(line => line.includes('可重建') && line.includes('3')), JSON.stringify(out.notCarried));
});

test('a package from an export script the Bundle does not know is refused', t => {
  refused(t, { manifest: { exporter: { name: 'export-v02.mjs', version: '1.0.0', sha256: 'f'.repeat(64), node: 'v24.0.0' } } }, 'pkg-exporter');
});

test('a package the rc.1 export kit wrote (its export-v02.mjs digest in the manifest) imports', t => {
  const rc1 = '948c1446754565e320cc3e82d0b521027e9994d047ff2b948a9d9681f376fa0d';
  const s = scene(t, { mode: 'external', files: [file('files/a.txt', 'a')],
    manifest: { format: 'pf-v02-export/2', exporter: { name: 'export-v02.mjs', version: '1.0.0', sha256: rc1, node: 'v24.22.2' } } });
  const { code, out } = run(s, 'inspect');
  assert.equal(code, 0, JSON.stringify(out));
  assert.equal(out.package.exporter.sha256, rc1);
  assert.equal(out.counts.files, 1);
});

test('a symlink member is refused', t => {
  refused(t, { files: [file('files/a.txt', 'a')], tamper: members => [...members, { path: 'files/link', data: Buffer.alloc(0), type: '2', linkname: '/etc/passwd' }] }, 'pkg-unsafe-member');
});

test('a hard link member is refused', t => {
  refused(t, { files: [file('files/a.txt', 'a')], tamper: members => [members[0], { path: 'files/a.txt', data: Buffer.alloc(0), type: '1', linkname: 'manifest.json' }] }, 'pkg-unsafe-member');
});

test('a .. path is refused', t => {
  refused(t, { files: [file('files/a.txt', 'a')], tamper: members => [members[0], { ...members[1], path: 'files/../../etc/x' }] }, 'pkg-unsafe-member');
});

test('an absolute path is refused', t => {
  refused(t, { files: [file('files/a.txt', 'a')], tamper: members => [members[0], { ...members[1], path: '/etc/x' }] }, 'pkg-unsafe-member');
});

test('a member the manifest does not list is refused', t => {
  refused(t, { files: [file('files/a.txt', 'a')], tamper: members => [...members, { path: 'files/extra.txt', data: Buffer.from('x') }] }, 'pkg-unlisted-member');
});

test('members out of the manifest order are refused', t => {
  refused(t, { files: [file('files/a.txt', 'a'), file('files/b.txt', 'b')], tamper: ([m, a, b]) => [m, b, a] }, 'pkg-unlisted-member');
});

test('a member whose bytes do not match its sha256 is refused', t => {
  refused(t, { files: [file('files/a.txt', 'a')], tamper: ([m, a]) => [m, { ...a, data: Buffer.from('b') }] }, 'pkg-digest-mismatch');
});

test('a missing member is refused', t => {
  refused(t, { files: [file('files/a.txt', 'a'), file('files/b.txt', 'b')], tamper: ([m, a]) => [m, a] }, 'pkg-missing-member');
});

test('a package without manifest.json first is refused', t => {
  refused(t, { files: [file('files/a.txt', 'a')], tamper: ([m, a]) => [a, m] }, 'pkg-no-manifest');
});

test('a package that is not gzip is refused as corrupt', t => {
  refused(t, { files: [file('files/a.txt', 'a')], gzip: false }, 'pkg-corrupt');
});

test('a manifest whose entries expand beyond 50x the package and 64 MiB is refused before unpacking', t => {
  // claims 2 GiB for a tiny package: the size check runs on the manifest, nothing is written
  refused(t, { files: [file('files/a.txt', 'a')], tamper: ([m, a]) => {
    const doc = JSON.parse(m.data);
    doc.entries[0].size = 2 * 1024 ** 3;
    return [{ ...m, data: Buffer.from(JSON.stringify(doc)) }, a];
  } }, 'pkg-ratio');
});

test('normalizeManifest refuses a records file that is not a member', () => {
  const doc = { format: 'pf-v02-export/1', exporter: { sha256: exporterSha() }, source: { mode: 'local', workspace: '/workspace' }, entries: [],
    records: { format: 'pf-v02-records/1', files: { workItems: 'records/work-items.jsonl' } } };
  assert.throws(() => normalizeManifest(doc, new Set([exporterSha()])), error => error.code === 'pkg-bad-manifest');
});

test('the preview names the categories the user skipped at export and the scratch entries left out', t => {
  // a local package whose user skipped sessions, work items, memories and messages (so no database) and some scratch
  const s = scene(t, { mode: 'local', files: [file('files/a.txt', 'a'), file('scratch/raw/b1/x.json', '{}', 'scratch')],
    manifest: { scratch: { offered: ['raw/b1', 'raw/b2', 'tasks/t9'], selected: ['raw/b1'] },
      selection: { categories: { sessions: false, files: true, repos: true, workItems: false, memories: false, messages: false, capsules: false } } } });
  const { code, out } = run(s, 'inspect');
  assert.equal(code, 0, JSON.stringify(out));
  assert.deepEqual(out.notCarried.slice(0, 5), ['会话（导出时选了不带）', '工单和评论（导出时选了不带）', '记忆（导出时选了不带）', '团队消息（导出时选了不带）',
    '未完成工单的执行进度（capsule）（导出时选了不带）']);
  assert.ok(out.notCarried.some(line => line.includes('raw/b2') && line.includes('tasks/t9')));
  assert.equal(out.categories.files, true);
  // no records: no work item or memory verb runs
  assert.deepEqual(s.calls().filter(c => ['file', 'remember'].includes(c.argv.find(a => !a.startsWith('--') && a !== 'default'))), []);
});

test('external mode says the database categories stay on the team AIHub; without a selection record the empty kinds are named', t => {
  const external = scene(t, { mode: 'external', files: [file('files/a.txt', 'a')] });
  const shown = run(external, 'inspect').out;
  assert.ok(shown.notCarried.includes('工单和评论（在团队 AIHub 上，不需要迁移）'), JSON.stringify(shown.notCarried));
  const bare = scene(t, { mode: 'external', files: [file('files/a.txt', 'a')], tamper: ([m, ...rest]) => {
    const doc = JSON.parse(m.data);
    delete doc.selection;
    return [{ ...m, data: Buffer.from(JSON.stringify(doc)) }, ...rest];
  } });
  const derived = run(bare, 'inspect').out;
  assert.ok(derived.notCarried.includes('会话') && derived.notCarried.includes('仓库里未推送的内容'), JSON.stringify(derived.notCarried));
});

test('memoryBody drops the stored frontmatter only', () => {
  assert.equal(memoryBody('---\nid: mem_x\ntype: fact.note\n---\nbody\n--- not a delimiter\n'), 'body\n--- not a delimiter\n');
  assert.equal(memoryBody('plain body'), 'plain body');
  assert.equal(memoryBody('---\nnever closed'), '---\nnever closed');
});

test('topoOrder puts related items first and reports the edge that closes a cycle', () => {
  const items = [{ id: 'a', next: ['b'] }, { id: 'b', next: ['a', 'c'] }, { id: 'c', next: [] }, { id: 'd', next: ['zz'] }];
  const { order, cut } = topoOrder(items, i => i.id, i => i.next);
  const ids = order.map(i => i.id);
  assert.ok(ids.indexOf('c') < ids.indexOf('b'));
  assert.ok(ids.indexOf('b') < ids.indexOf('a'));
  assert.deepEqual(cut, [['b', 'a']]);
  assert.equal(ids.length, 4);
});

test('the exporter registry holds the released export kits (MIG-EXP increment 5 build)', () => {
  // registered, so packages from these kits still import once a later Bundle ships another export-v02.mjs:
  // 452bef50… is the dev.28 kit, 82dde525… the one dev.29 and dev.30 shipped (dev.31 changed export-v02.mjs), b06a09ad… dev.31's
  // (rc.1's package v2 changed export-v02.mjs), 948c1446… rc.1's (rc.2 changed export-v02.mjs), 5f14d7fb… rc.2's (rc.3 changed export-v02.mjs),
  // 8efca66f… the one rc.3 and rc.4.dev.1–dev.3 shipped (rc.4.dev.4 changed export-v02.mjs)
  assert.deepEqual(KNOWN_EXPORTER_SHAS, [
    '452bef50c5a81a5c69a227ba364ca656e2aa9559c86f086bfc0ce2b43cf6cf72',
    '82dde5254e8a7a7826045054d9782c0b48afcaa1f07881f5606a6c022bd07aac',
    'b06a09adf9214ee509195ca5cdb54ccda2c50e6f31eb769858190300d2e14d9a',
    '948c1446754565e320cc3e82d0b521027e9994d047ff2b948a9d9681f376fa0d',
    '5f14d7fb9f2a4e590bd83a2c59976be23ef744256542d131c031cd035121b3bf',
    '8efca66f724be8987eacc976db0da6ceacf2379b914afc2d4632d4a598cba7c5',
  ]);
  for (const sha of KNOWN_EXPORTER_SHAS) assert.ok(acceptedExporters().has(sha));
});
