// The Host data-dir layout port (polyforge#286 dev.29 B2) against
// internal/polyforge/cellcfg/layout_test.go, plus TS-only cases pinning
// the refusal texts byte for byte (layout.go's fmt.Errorf formats) and
// initLayout's file. Fresh temp dirs only.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  CellMembers, CellsDirName, CurrentLayout, LayoutVersionFile, cellDir, checkLayout, initLayout, oldLayoutItems,
  readLayoutVersion,
} from '../src/layout/datadir.ts';

function tempDir(t: TestContext): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-datadir-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

const hint = 'run `pf migrate cell-layout` (plan) then `pf migrate cell-layout --apply` with the daemon stopped';

test('TestCheckLayout: fresh, initialized, pre-Cell refused naming the migration, mismatching version refused', (t) => {
  const fresh = tempDir(t);
  assert.deepEqual(checkLayout(fresh), { fresh: true }, 'an empty data dir is fresh');
  initLayout(fresh);
  assert.deepEqual(checkLayout(fresh), { fresh: false }, 'an initialized data dir passes');

  const old = tempDir(t);
  fs.writeFileSync(path.join(old, 'daemon-id'), 'm-x\n', { mode: 0o600 });
  assert.throws(() => checkLayout(old), (err: Error) => err.message.includes('pf migrate cell-layout'));

  const other = tempDir(t);
  fs.writeFileSync(path.join(other, LayoutVersionFile), 'cells-v9\n', { mode: 0o644 });
  assert.throws(() => checkLayout(other));
});

// --- TS-only: the exact texts and files ---

test('TS: the refusal texts are layout.go\'s, byte for byte', (t) => {
  const old = tempDir(t);
  fs.writeFileSync(path.join(old, 'daemon-id'), 'm-x\n');
  fs.mkdirSync(path.join(old, 'events'));
  fs.symlinkSync('/nonexistent', path.join(old, 'git'));
  assert.deepEqual(oldLayoutItems(old), ['daemon-id', 'events', 'git']);
  assert.throws(() => checkLayout(old), {
    message: `data dir ${old} carries the pre-Cell layout (daemon-id, events, git) and no layout-version: ${hint}`,
  });
  const other = tempDir(t);
  fs.writeFileSync(path.join(other, LayoutVersionFile), 'cells-v9\n');
  assert.throws(() => checkLayout(other), {
    message: `data dir ${other} has layout version "cells-v9", this runtime needs "cells-v1": upgrade or downgrade pf to match, or ${hint}`,
  });
  const dirVersion = tempDir(t);
  fs.mkdirSync(path.join(dirVersion, LayoutVersionFile));
  assert.throws(() => checkLayout(dirVersion), { message: `read ${dirVersion}/layout-version: is a directory` });
});

test('TS: readLayoutVersion trims Go space; a missing file is ""', (t) => {
  const d = tempDir(t);
  assert.equal(readLayoutVersion(d), '');
  assert.equal(readLayoutVersion(path.join(d, 'missing')), '');
  fs.writeFileSync(path.join(d, LayoutVersionFile), '\u0085 cells-v1 \r\n');
  assert.equal(readLayoutVersion(d), CurrentLayout);
  assert.deepEqual(checkLayout(d), { fresh: false });
});

test('TS: initLayout writes "cells-v1\\n" 0644 and cells/, leaves no temp, creates a missing data dir', (t) => {
  const d = path.join(tempDir(t), 'a', 'b');
  initLayout(d);
  assert.equal(fs.readFileSync(path.join(d, LayoutVersionFile), 'utf8'), 'cells-v1\n');
  assert.equal(fs.statSync(path.join(d, LayoutVersionFile)).mode & 0o777, 0o644);
  assert.ok(fs.statSync(path.join(d, CellsDirName)).isDirectory());
  assert.deepEqual(fs.readdirSync(d).sort(), ['cells', 'layout-version']);
  const file = path.join(tempDir(t), 'file');
  fs.writeFileSync(file, 'x');
  assert.throws(() => initLayout(file), { message: `mkdir ${file}: not a directory` });
});

test('TS: cellDir and CellMembers', () => {
  assert.equal(cellDir('/data', 'default'), '/data/cells/default');
  assert.equal(cellDir('/data/', 'alpha/'), '/data/cells/alpha');
  assert.equal(CellMembers.length, 16);
  assert.equal(CellMembers[0], 'daemon-id');
  assert.equal(CellMembers[15], 'analysis-queue.json');
});
