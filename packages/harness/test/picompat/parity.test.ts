// Parity of the merged self-check with Go's piEmbeddedResourceDigest (conformance/go/hx2xval) on the same trees — the
// step agent's embedded resources included (polyforge#286 dev.29 HX2, cut-list M3). The side-by-side case against V's
// own self-check went with V's copy (F3): the workstation's createPiExtensions is now this module over the Bundle's
// set, and V's own suite (apps/workstation/service/test/pi-extensions.test.ts) holds it to V's behaviour.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { extensionTreeDigest } from '@polyforge/harness/picompat';
import { repoRoot } from '../frame/helpers.ts';

const T = { timeout: 120_000 };

let tool: string | undefined;
function hx2xval(args: string[]): string {
  if (!tool) {
    const dir = spawnSync('mktemp', ['-d', '/tmp/hx2xval-XXXXXX'], { encoding: 'utf8' }).stdout.trim();
    tool = `${dir}/hx2xval`;
    const built = spawnSync('go', ['build', '-o', tool, './conformance/go/hx2xval'], { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, GOWORK: 'off' } });
    assert.equal(built.status, 0, `go build hx2xval: ${built.stderr}`);
    process.once('exit', () => spawnSync('rm', ['-rf', dir]));
  }
  const r = spawnSync(tool, args, { encoding: 'utf8' });
  assert.equal(r.status, 0, `hx2xval ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

test('Go parity: the tree digest equals piEmbeddedResourceDigest\'s algorithm, and the Go pf\'s embedded step resources (Go TestEmbeddedResourceDigest)', T, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hx2-digest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // nested directories, names that sort differently by byte and by locale, an empty file, binary bytes
  const files: Record<string, string | Buffer> = {
    'b.ts': 'b', 'B.ts': 'B', 'a/z.md': '', 'a/b/c.ts': 'deep\n', 'é.txt': 'accent', 'Z/x': Buffer.from([0, 255, 10, 128]),
  };
  for (const [path, body] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), body);
  }
  assert.equal(await extensionTreeDigest(dir), hx2xval(['digest', dir]));
  await writeFile(join(dir, 'a', 'b', 'c.ts'), 'deeper\n');
  assert.equal(await extensionTreeDigest(dir), hx2xval(['digest', dir]));
  // the Go pf's embedded step agent resources: the same files copied out of the source tree give its digest
  const embedded = JSON.parse(hx2xval(['embedded'])) as { digest: string; files: string[] };
  assert.deepEqual(embedded.files, ['agents/worker.md', 'extensions/guard/index.ts', 'extensions/guard/rules.ts',
    'extensions/subagent/SOURCE.md', 'extensions/subagent/agents.ts', 'extensions/subagent/index.ts']);
  const step = join(dir, 'step');
  for (const file of embedded.files) {
    await mkdir(dirname(join(step, file)), { recursive: true });
    await copyFile(join(repoRoot, 'internal/polyforge/runtime/stepagentassets', file), join(step, file));
  }
  assert.equal(await extensionTreeDigest(step), embedded.digest);
  await assert.rejects(extensionTreeDigest(join(dir, 'absent')), { code: 'ENOENT' });
});
