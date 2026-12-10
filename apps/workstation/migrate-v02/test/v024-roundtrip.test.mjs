// carries: apps/workstation/migrate-v02/export-v02.mjs, apps/workstation/migrate-v02/import-v02.mjs, apps/workstation/migrate-v02/manifest.schema.json, apps/workstation/migrate-v02/kit.mjs
// The migration's whole contract on v0.2.4 sample data, in seconds and without Docker: the export skill as the home page
// publishes it (kit.mjs) unpacked into a skills directory, its export-v02.mjs run on a fake v0.2.4 workstation (built-in
// AIHub with the v0.2.4 DDL) → a package that satisfies the contract pf-v02-export/2 (manifest.schema.json) → imported
// by import-v02.mjs into a fresh v0.3 workspace through the fake pf and a fake host → undone → imported again.
// Run inside a network namespace: unshare -n sh -c 'ip link set lo up && exec node --test …'.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA, locationFlags, makeWorkstation, readPackage, runExport, schemaErrors } from './export-helpers.mjs';
import { fakeHost } from './import-helpers.mjs';
import { importScene, kit, runImport } from './roundtrip-helpers.mjs';
import { EXPORT_CONTRACT, exportKit } from '../kit.mjs';
import { FORMAT, scriptSha256 } from '../export-v02.mjs';
import { FORMATS } from '../import-v02.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const roots = [];
function tempRoot(tag) {
  const dir = mkdtempSync(join(tmpdir(), `pf-v024rt-${tag}-`));
  roots.push(dir);
  return dir;
}
after(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

describe('the contract pf-v02-export/2', () => {
  it('is the one format the exporter writes, the schema fixes, the kit names, and the importer reads', () => {
    assert.equal(EXPORT_CONTRACT, 'pf-v02-export/2');
    assert.equal(FORMAT, EXPORT_CONTRACT);
    assert.equal(SCHEMA.properties.format.const, EXPORT_CONTRACT);
    assert.ok(FORMATS.includes(EXPORT_CONTRACT));
  });

  it('the schema refuses a manifest of another format or with a field it does not know', () => {
    const f = makeWorkstation(tempRoot('schema'), 'local');
    const built = runExport(f, ['build', '--expect-sha', scriptSha256(), '--categories', 'files', '--harness', 'none', '--scratch', 'none',
      '--out', join(f.root, 'out'), ...locationFlags(f)]);
    assert.equal(built.status, 0, built.stdout + built.stderr);
    const manifest = JSON.parse(readPackage(built.json.package).members[0].data);
    assert.deepEqual(schemaErrors(SCHEMA, manifest), []);
    assert.notDeepEqual(schemaErrors(SCHEMA, { ...manifest, format: 'pf-v02-export/3' }), []);
    assert.notDeepEqual(schemaErrors(SCHEMA, { ...manifest, extra: true }), []);
  });
});

describe('round trip on a v0.2.4 workstation (built-in AIHub): export → contract → import → undo → import again', () => {
  it('lands what was exported, undo takes it away again, and the same package imports anew', async t => {
    const f = makeWorkstation(tempRoot('local'), 'local');
    // The old environment's AI unpacks the published kit into its skills directory and runs the script from there.
    const skills = join(f.root, 'skills');
    mkdirSync(skills);
    const tar = join(f.root, 'kit.tar');
    writeFileSync(tar, exportKit(join(here, '..')).bytes);
    execFileSync('tar', ['-xf', tar, '-C', skills]);
    const script = join(skills, 'export-v02', 'export-v02.mjs');
    assert.equal(readFileSync(script, 'utf8'), readFileSync(join(here, '..', 'export-v02.mjs'), 'utf8'));
    assert.ok(existsSync(join(skills, 'export-v02', 'SKILL.md')));

    const built = runExport(f, ['build', '--expect-sha', scriptSha256(), '--categories', 'sessions,files,work-items,memories',
      '--harness', 'none', '--scratch', 'none', '--out', join(f.root, 'out'), ...locationFlags(f)], { script });
    assert.equal(built.status, 0, built.stdout + built.stderr);
    const pkg = readPackage(built.json.package);
    const manifest = JSON.parse(pkg.members[0].data);
    assert.equal(manifest.format, EXPORT_CONTRACT);
    assert.equal(manifest.source.environment, 'v0.2-workstation');
    assert.deepEqual(schemaErrors(SCHEMA, manifest), []);

    const importer = kit();
    const s = importScene(built.json.package);
    const preview = await runImport(importer, s, 'inspect');
    assert.equal(preview.code, 0, JSON.stringify(preview.out));
    assert.equal(preview.out.source.environment, 'v0.2-workstation');

    const host = await fakeHost(t, s);
    const applied = await runImport(importer, s, 'apply');
    assert.equal(applied.code, 0, JSON.stringify(applied.out));
    assert.equal(readFileSync(join(s.ws, 'AGENTS.md'), 'utf8'), '# workspace notes\n');
    assert.equal(readFileSync(join(s.ws, 'notes', 'plan.md'), 'utf8'), 'plan\n');
    assert.equal(readFileSync(join(s.ws, '中文名.md'), 'utf8'), '中文内容\n');
    assert.ok(host.sessions.size > 0, 'the sessions came through the host');
    const sessions = host.sessions.size;
    const created = s.calls().filter(c => c.argv.includes('create') && c.argv.includes('file'));
    assert.ok(created.length > 0, 'the work items went to AIHub through pf');

    const undone = await runImport(importer, s, 'undo');
    assert.equal(undone.code, 0, JSON.stringify(undone.out));
    assert.ok(!existsSync(join(s.ws, 'AGENTS.md')) && !existsSync(join(s.ws, 'notes', 'plan.md')));
    assert.equal(host.sessions.size, 0, 'the imported sessions are gone');

    assert.equal(undone.out.tokenRevoked, true);
    // 「导入」 again: the host issues a new token and the same package imports anew.
    const second = await fakeHost(t, s);
    const again = await runImport(importer, s, 'apply');
    assert.equal(again.code, 0, JSON.stringify(again.out));
    assert.equal(readFileSync(join(s.ws, 'AGENTS.md'), 'utf8'), '# workspace notes\n');
    assert.equal(second.sessions.size, sessions);
  });
});
