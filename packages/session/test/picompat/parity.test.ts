import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { extensionTreeDigest } from '../../src/picompat/index.ts';
import { frozenGo } from '../../../../conformance/frozengo.mts';

const T = { timeout: 120_000 };

const frozen = frozenGo('hx2-frame-vectors.json');

function hx2xval(args: string[]): string {
  return frozen({ argv: args }) as string;
}

test('extension tree digest matches the frozen Go algorithm', T, async t => {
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
  await assert.rejects(extensionTreeDigest(join(dir, 'absent')), { code: 'ENOENT' });
});
