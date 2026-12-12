// Parity of the merged self-check with Go's piEmbeddedResourceDigest (conformance/go/hx2xval's answers, frozen in
// conformance/tables/hx2-frame-vectors.json before the Go pf was deleted) on the same trees — the
// step agent's embedded resources included (polyforge#286 dev.29 HX2, cut-list M3). The side-by-side case against V's
// own self-check went with V's copy (F3): the workstation's createPiExtensions is now this module over the Bundle's
// set, and V's own suite (apps/workstation/service/test/pi-extensions.test.ts) holds it to V's behaviour.
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { extensionTreeDigest } from '@polyforge/harness/picompat';
import { stepAgentAssets } from '../../../pf-engine/src/runtime/spawn/stepagentassets.ts';
import { frozenGo } from '../../../pf-engine/test/frozengo.ts';
import { repoRoot } from '../frame/helpers.ts';

const T = { timeout: 120_000 };

const frozen = frozenGo('hx2-frame-vectors.json');

function hx2xval(args: string[]): string {
  return frozen({ argv: args }) as string;
}

/**
 * The step agent's embedded resources and their tree digest, pinned. The Go pf answered the dev.29 set (six files,
 * 13fa54429be51797f30b83f6d9c1d785172b672eed7b4474532de12ee18e55b8, still the frozen table's `embedded` answer);
 * polyforge#286 dev.31 AUTH-STEP-RUN changed it on purpose: the guard enforces the step's access (index.ts wires
 * access.ts; match.ts is the station's command matcher, a byte copy of harness/src/access/match.ts). An intended change
 * to the set moves this pin in the same commit, with its reason; any other drift is red.
 */
const stepAssets = ['agents/worker.md', 'extensions/guard/access.ts', 'extensions/guard/index.ts', 'extensions/guard/match.ts',
  'extensions/guard/rules.ts', 'extensions/subagent/SOURCE.md', 'extensions/subagent/agents.ts', 'extensions/subagent/index.ts'];
const stepAssetsDigest = '5528271987f6312d98b7115d6878c4ba9393de5d515f584a0a64e1abfb71e697';

test('Go parity: the tree digest equals piEmbeddedResourceDigest\'s algorithm; the embedded step resources at their pinned digest (Go TestEmbeddedResourceDigest)', T, async t => {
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
  // the Go pf's embedded set was the dev.29 one; the set and its digest moved with dev.31's access (see stepAssets)
  const embedded = JSON.parse(hx2xval(['embedded'])) as { digest: string; files: string[] };
  assert.deepEqual(embedded.files, stepAssets.filter(f => !['extensions/guard/access.ts', 'extensions/guard/match.ts'].includes(f)));
  assert.deepEqual([...stepAgentAssets.keys()], stepAssets, 'the embed set is the pinned one');
  const step = join(dir, 'step');
  for (const file of stepAssets) {
    await mkdir(dirname(join(step, file)), { recursive: true });
    await copyFile(join(repoRoot, file.startsWith('extensions/guard/') ? 'packages/harness/stepagentassets' : 'packages/pf-engine/stepagentassets', file), join(step, file));
  }
  assert.equal(await extensionTreeDigest(step), stepAssetsDigest);
  await assert.rejects(extensionTreeDigest(join(dir, 'absent')), { code: 'ENOENT' });
});
