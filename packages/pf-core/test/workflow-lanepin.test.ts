// A work item's lane pin: written at the first claim with the content hash of the lane it ran; read back, any pin
// but a workspace one names the installed lane of its name — an earlier release's builtin and public pins included,
// edited or not, so an upgrade never strands a queued work item.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  laneDirHash, laneExclusive, LaneSet, pinFor, pinnedLane, pinnedLaneDir, pinText, samePin, SourceInstalled, SourceWorkspace, UserLanesDir,
} from '../src/workflow/index.ts';

const T = { timeout: 30_000 };
const repoWorkflows = new URL('../../../workflows', import.meta.url).pathname;

function tmp(): string {
  const d = fs.mkdtempSync(join(tmpdir(), 'lanepin-'));
  test.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

/** An installed tree: the repository's lanes, micro edited. */
function installed(): string {
  const root = join(tmp(), 'workflows');
  fs.cpSync(repoWorkflows, root, { recursive: true });
  fs.appendFileSync(join(root, 'micro', 'workflow.yaml'), '# edited here\n');
  return root;
}

test('pinFor: an installed or a workspace lane pins its content hash; nothing for a lane the set lacks', T, () => {
  const root = installed();
  const ws = tmp();
  const mine = join(ws, UserLanesDir, 'mine');
  fs.cpSync(join(repoWorkflows, 'micro'), mine, { recursive: true });
  fs.writeFileSync(join(mine, 'workflow.yaml'), fs.readFileSync(join(mine, 'workflow.yaml'), 'utf8').replace(/^name: micro$/m, 'name: mine'));
  const set = LaneSet.forWorkspace(root, ws);
  assert.deepEqual(pinFor(set, 'micro'), { source: SourceInstalled, name: 'micro', hash: laneDirHash(join(root, 'micro')) });
  assert.deepEqual(pinFor(set, 'mine'), { source: SourceWorkspace, name: 'mine', hash: laneDirHash(mine) });
  assert.equal(pinFor(set, 'nope'), null);
  const pin = pinFor(set, 'micro')!;
  assert.equal(pinText(pin), `installed:micro#${pin.hash}`);
  assert.ok(samePin(pin, { ...pin }));
  assert.ok(!samePin(pin, { ...pin, hash: 'sha256:' + '0'.repeat(64) }));
  assert.equal(pinText({ source: 'builtin', name: 'micro' }), 'builtin:micro');
  assert.equal(pinText({ source: 'public', name: 'x', version: 3, hash: 'h' }), 'public:x@v3');
});

test('pinnedLaneDir: installed, builtin and public pins read the installed lane of their name, edited or not', T, () => {
  const root = installed();
  const set = LaneSet.forWorkspace(root, '');
  const here = { dir: join(root, 'micro'), source: SourceInstalled };
  const other = 'sha256:' + 'ab'.repeat(32);
  assert.deepEqual(pinnedLaneDir(set, 'micro', { source: 'installed', name: 'micro', hash: other }), here);
  assert.deepEqual(pinnedLaneDir(set, 'micro', { source: 'builtin', name: 'micro' }), here);
  assert.deepEqual(pinnedLaneDir(set, 'micro', { source: 'public', name: 'micro', version: 2, hash: other }), here);
  assert.equal(pinnedLane(set, 'micro', { source: 'builtin', name: 'micro' })?.name, 'micro');
  assert.equal(pinnedLaneDir(set, 'gone', { source: 'builtin', name: 'gone' }), null, 'no installed lane of that name');
  assert.equal(pinnedLaneDir(set, 'micro', { source: 'mystery', name: 'micro' }), null, 'a source this pf does not know');
  assert.equal(pinnedLaneDir(set, 'micro', { source: 'workspace', name: 'micro', hash: other }), null, 'a workspace pin reads the workspace only');
  assert.equal(pinnedLaneDir(LaneSet.forWorkspace('', ''), 'micro', { source: 'builtin', name: 'micro' }), null);
});

test('laneExclusive: the integrate lane runs one batch per branch, not one item per project', T, () => {
  const set = LaneSet.forWorkspace(repoWorkflows, '');
  assert.equal(laneExclusive(set, 'integrate'), false);
  assert.equal(laneExclusive(set, 'nope'), false);
  const root = installed();
  fs.writeFileSync(join(root, 'micro', 'workflow.yaml'), fs.readFileSync(join(root, 'micro', 'workflow.yaml'), 'utf8').replace(/^max_rewinds:/m, 'exclusive: true\nmax_rewinds:'));
  assert.equal(laneExclusive(LaneSet.forWorkspace(root, ''), 'micro'), true);
});
