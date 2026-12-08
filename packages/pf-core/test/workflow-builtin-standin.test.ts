// A host whose Bundle ships no lanes: a work item pinned to a built-in lane runs the same-named official lane its
// project installed — one whose content hash the Bundle's official set names — and nothing else.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeWorkflowArchive, workflowArchiveHash, type WorkflowArchiveFile } from '../src/aihub/index.ts';
import {
  buildOfficialSet, builtinStandIn, installedLanes, LaneCache, LaneSet, OfficialFile, pinnedLane, pinnedLaneDir, SourceBuiltin, SourcePublic,
} from '../src/workflow/index.ts';

const T = { timeout: 30_000 };
const repoWorkflows = new URL('../../../workflows', import.meta.url).pathname;

function tmp(): string {
  const d = fs.mkdtempSync(join(tmpdir(), 'standin-'));
  test.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function laneFiles(name: string, extra = ''): WorkflowArchiveFile[] {
  const src = join(repoWorkflows, name);
  const out: WorkflowArchiveFile[] = [];
  for (const e of fs.readdirSync(src, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const rel = join(e.parentPath, e.name).slice(src.length + 1);
    let bytes: Uint8Array = fs.readFileSync(join(src, rel));
    if (rel === 'workflow.yaml') bytes = Buffer.from(Buffer.from(bytes).toString('utf8') + extra);
    out.push({ path: rel, bytes });
  }
  return out;
}

/** A Bundle's workflows dir: the repository's shared trees and its official set, no lane directory. */
function bundleRoot(): string {
  const root = join(tmp(), 'workflows');
  fs.cpSync(repoWorkflows, root, { recursive: true });
  for (const e of fs.readdirSync(root, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith('_')) fs.rmSync(join(root, e.name), { recursive: true });
  fs.writeFileSync(join(root, OfficialFile), JSON.stringify(buildOfficialSet(repoWorkflows, '0.3.0-test')));
  return root;
}

async function installed(cacheRoot: string, files: WorkflowArchiveFile[], name: string) {
  const archive = encodeWorkflowArchive(files);
  const hash = workflowArchiveHash(archive);
  await new LaneCache(cacheRoot).ensure(hash, name, async () => archive);
  return installedLanes([{ name, version: 1, content_hash: hash, status: 'active' }], cacheRoot);
}

test('a built-in pin runs the installed official lane of its name when the Bundle ships none', T, async () => {
  const root = bundleRoot();
  const cache = join(tmp(), 'lanes');
  const inst = await installed(cache, laneFiles('micro'), 'micro');
  const set = LaneSet.forWorkspace(root, '', inst);
  const dirOf = (n: string, h: string) => new LaneCache(cache).dir(h, n);
  assert.equal(builtinStandIn(set, 'micro')?.hash, inst[0]!.hash);
  assert.deepEqual(pinnedLaneDir(set, 'micro', { source: SourceBuiltin, name: 'micro' }, dirOf), { dir: inst[0]!.dir, source: SourcePublic });
  assert.equal(pinnedLane(set, 'micro', { source: SourceBuiltin, name: 'micro' }, dirOf)?.name, 'micro');
});

test('no stand-in: a changed copy, another name, nothing installed, or a Bundle that still ships the lane', T, async () => {
  const root = bundleRoot();
  const cache = join(tmp(), 'lanes');
  const dirOf = (n: string, h: string) => new LaneCache(cache).dir(h, n);
  const pin = { source: SourceBuiltin, name: 'micro' };
  const changed = LaneSet.forWorkspace(root, '', await installed(cache, laneFiles('micro', '# edited\n'), 'micro'));
  assert.equal(builtinStandIn(changed, 'micro'), null, 'a copy whose hash the official set does not name');
  assert.equal(pinnedLane(changed, 'micro', pin, dirOf), null);
  assert.equal(pinnedLane(LaneSet.forWorkspace(root, ''), 'micro', pin, dirOf), null, 'nothing installed');
  const shipped = LaneSet.forWorkspace(repoWorkflows, '', await installed(cache, laneFiles('micro'), 'micro'));
  assert.deepEqual(pinnedLaneDir(shipped, 'micro', pin, dirOf), { dir: join(repoWorkflows, 'micro'), source: SourceBuiltin });
  const noSet = join(tmp(), 'workflows');
  fs.cpSync(root, noSet, { recursive: true });
  fs.rmSync(join(noSet, OfficialFile));
  assert.equal(builtinStandIn(LaneSet.forWorkspace(noSet, '', await installed(cache, laneFiles('micro'), 'micro')), 'micro'), null, 'a Bundle without an official set trusts no install');
});
