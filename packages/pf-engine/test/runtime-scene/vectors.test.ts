// Gate G4 (polyforge#286 dev.29 D1f): the capsule tree a materialization leaves is Go's, entry for entry — path,
// kind, permission bits, size and sha256 (the three timestamped JSON files as text with the stamps blanked) — and
// so is every error text. The pinned cases come from internal/polyforge/runtime/d1f_vectors_test.go
// (conformance/tables/d1f-materialize.json); the built-in lanes of this checkout are cross-checked live against a
// fresh `go test` run of the same file.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { repoRoot, newJob, newRuntime, tempDir, testHost, workItem, unseal } from './helpers.ts';
import { materialize, sealReadOnly, stageCheckedLane } from '../../src/runtime/scene/index.ts';
import { materializeBundle } from '../../src/runtime/scene/materialize.ts';
import { walk } from '../../src/runtime/scene/goutil.ts';
import type { api } from '@polyforge/pf-core/contract';

interface VFile {
  text?: string;
  b64?: string;
  dir?: boolean;
  symlink?: string;
  mode?: string;
}
interface VEntry {
  path: string;
  kind: string;
  mode: string;
  size?: number;
  sha256?: string;
  text?: string;
  target?: string;
}
interface VResult {
  stage_err?: string;
  staged?: string[];
  err?: string;
  tree: VEntry[];
}
interface VCase {
  name: string;
  op: string;
  builtin?: Record<string, VFile>;
  builtin_dir?: string;
  user?: Record<string, VFile>;
  capsule?: Record<string, VFile>;
  no_workflows?: boolean;
  wi: string;
  project: string;
  bundle: string;
  item?: Partial<api.WorkItem> | null;
  repos?: api.ProjectRepo[] | null;
  prestage?: boolean;
  result?: VResult;
}

const tablePath = path.join(repoRoot, 'conformance', 'tables', 'd1f-materialize.json');

function lay(base: string, tree: Record<string, VFile> | undefined): void {
  if (!tree) return;
  const paths = Object.keys(tree).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const dirs: string[] = [];
  for (const rel of paths) {
    const f = tree[rel]!;
    const p = path.join(base, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o755 });
    if (f.dir) {
      fs.mkdirSync(p, { recursive: true, mode: 0o755 });
      dirs.push(rel);
    } else if (f.symlink) {
      fs.symlinkSync(f.symlink, p);
    } else {
      fs.writeFileSync(p, f.text !== undefined ? Buffer.from(f.text, 'utf8') : Buffer.from(f.b64 ?? '', 'base64'), { mode: 0o600 });
      fs.chmodSync(p, f.mode ? parseInt(f.mode, 8) : 0o644);
    }
  }
  for (const rel of dirs.reverse()) fs.chmodSync(path.join(base, rel), tree[rel]!.mode ? parseInt(tree[rel]!.mode!, 8) : 0o755);
}

const stampRe = /"(created_at|updated_at|completed_at)": "[^"]*"/g;
const keep = new Set(['runtime-state/work-item.json', 'runtime-state/children.json', 'runtime-state/epic-resume.json']);
const stamped = new Set(['capsule.json', 'runtime-state/work-item.json', 'sync/materialized.json']);

async function dump(capDir: string, all: boolean): Promise<VEntry[]> {
  const out: VEntry[] = [];
  try {
    await fsp.lstat(capDir);
  } catch {
    return out;
  }
  const skipped: string[] = [];
  await walk(capDir, async (p, info, err) => {
    if (err !== null) throw err;
    if (p === capDir) return;
    const rel = path.relative(capDir, p);
    if (skipped.some((s) => rel.startsWith(s + '/'))) return;
    if (!all && rel.startsWith('runtime-state/') && !keep.has(rel)) {
      if (info!.isDirectory()) skipped.push(rel);
      return;
    }
    const e: VEntry = { path: rel, kind: '', mode: (info!.mode & 0o777).toString(8).padStart(4, '0') };
    if (info!.isSymbolicLink()) {
      e.kind = 'symlink';
      e.target = await fsp.readlink(p);
    } else if (info!.isDirectory()) {
      e.kind = 'dir';
    } else {
      e.kind = 'file';
      const raw = await fsp.readFile(p);
      const text = new TextDecoder('utf-8', { fatal: true });
      let s: string | null = null;
      try {
        s = text.decode(raw);
      } catch {
        s = null;
      }
      if (stamped.has(rel) && s !== null) {
        e.text = s.replace(stampRe, '"$1": "<ts>"');
      } else {
        e.size = raw.length;
        e.sha256 = createHash('sha256').update(raw).digest('hex');
      }
    }
    out.push(e);
  });
  return out.map((e) => {
    const o: VEntry = { path: e.path, kind: e.kind, mode: e.mode };
    if (e.size) o.size = e.size;
    if (e.sha256) o.sha256 = e.sha256;
    if (e.text !== undefined) o.text = e.text;
    if (e.target) o.target = e.target;
    return o;
  });
}

function normalize(s: string, root: string, builtin: string): string {
  const tmp = os.tmpdir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return s.split(builtin).join('<builtin>').split(root).join('<root>').replace(new RegExp(tmp + '/pf-lane-[A-Za-z0-9]+', 'g'), '<scratch>');
}

async function runCase(t: import('node:test').TestContext, c: VCase): Promise<VResult> {
  const root = tempDir(t);
  const builtin = c.builtin_dir ?? path.join(root, 'builtin');
  if (!c.builtin_dir) lay(builtin, c.builtin);
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  lay(path.join(ws, '.polyforge', 'workflows'), c.user);
  const capDir = path.join(root, 'capsules', c.wi);
  lay(capDir, c.capsule);
  const { r } = newRuntime(root, { workflowsDir: c.no_workflows ? '' : builtin });
  const host = testHost(r, ws);
  const j = newJob(root, c.wi, {
    project: c.project, bundleName: c.bundle, capsuleDir: capDir,
    item: c.item ? workItem(c.item) : null, repos: c.repos ?? null,
  });
  j.git.capsuleDir = capDir;
  const norm = (e: unknown): string => normalize(e instanceof Error ? e.message : String(e), root, builtin);
  const res: VResult = { tree: [] };
  const stage = async (): Promise<boolean> => {
    try {
      const st = await stageCheckedLane(r, host, c.wi, c.project, c.bundle);
      j.lane = st;
      if (st !== null && c.op === 'stage') {
        res.staged = [...st.files].map(([rel, raw]) => rel + ' ' + createHash('sha256').update(raw).digest('hex'))
          .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      }
      return true;
    } catch (e) {
      res.stage_err = norm(e);
      return false;
    }
  };
  if (c.op === 'stage') {
    await stage();
  } else if (c.op === 'materialize' || c.op === 'bundle') {
    if (!c.prestage || (await stage())) {
      try {
        if (c.op === 'materialize') await materialize(r, host, null, j);
        else await materializeBundle(r, host, j);
      } catch (e) {
        res.err = norm(e);
      }
    }
  } else if (c.op === 'seal') {
    try {
      await sealReadOnly(capDir);
    } catch (e) {
      res.err = norm(e);
    }
  } else {
    throw new Error(`case ${c.name}: unknown op ${c.op}`);
  }
  res.tree = await dump(capDir, c.op === 'seal');
  unseal(capDir);
  const out: VResult = {} as VResult;
  if (res.stage_err) out.stage_err = res.stage_err;
  if (res.staged) out.staged = res.staged;
  if (res.err) out.err = res.err;
  out.tree = res.tree;
  return out;
}

test('G4: the pinned materialization vectors (d1f-materialize.json) replay byte for byte', { timeout: 120_000 }, async (t) => {
  const table = JSON.parse(fs.readFileSync(tablePath, 'utf8')) as { cases: VCase[] };
  assert.ok(table.cases.length >= 20, 'the pinned table carries its cases');
  for (const c of table.cases) {
    await t.test(c.name, { timeout: 30_000 }, async (st) => {
      const got = await runCase(st, c);
      assert.deepStrictEqual(got, c.result);
    });
  }
});

// The checkout's built-in lanes (workflows/), each materialized fresh and over its own pre-claim stage, by Go
// (a fresh `go test` run of d1f_vectors_test.go) and by TS: the two trees and errors must be equal.
test('G4: the built-in lanes of this checkout materialize as Go materializes them', { timeout: 300_000 }, async (t) => {
  const wf = path.join(repoRoot, 'workflows');
  const lanes = fs.readdirSync(wf, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('_') && e.name !== 'epic' && fs.existsSync(path.join(wf, e.name, 'workflow.yaml')))
    .map((e) => e.name).sort();
  assert.ok(lanes.length >= 3, `built-in lanes found: ${lanes.join(', ')}`);
  const item = (wi: string): Partial<api.WorkItem> => ({ id: wi, slug: 'proj#3', seq: 3, project: 'proj', goal: 'g', status: 'queued', priority: 'normal' });
  const cases: VCase[] = [];
  for (const lane of lanes) {
    for (const prestage of [false, true]) {
      const wi = `wi_${lane.replace(/[^a-z0-9]/g, '')}${prestage ? 'p' : 'f'}`;
      cases.push({ name: `${lane}-${prestage ? 'prestaged' : 'fresh'}`, op: 'materialize', builtin_dir: wf, wi, project: 'proj', bundle: lane, item: item(wi), prestage });
    }
    cases.push({ name: `${lane}-stage`, op: 'stage', builtin_dir: wf, wi: 'wi_stage', project: 'proj', bundle: lane });
  }
  const dir = tempDir(t);
  const spec = path.join(dir, 'spec.json');
  const out = path.join(dir, 'out.json');
  fs.writeFileSync(spec, JSON.stringify(cases));
  const go = spawnSync('go', ['test', '-count=1', '-run', '^TestD1FMaterializeVectors$', './internal/polyforge/runtime/'], {
    cwd: repoRoot, encoding: 'utf8', env: { ...process.env, GOWORK: 'off', PF_D1F_XVAL_SPEC: spec, PF_D1F_XVAL_OUT: out },
    timeout: 280_000,
  });
  assert.equal(go.status, 0, `go test: ${go.stdout}${go.stderr}`);
  const goCases = JSON.parse(fs.readFileSync(out, 'utf8')) as VCase[];
  assert.equal(goCases.length, cases.length);
  for (const gc of goCases) {
    await t.test(gc.name, { timeout: 60_000 }, async (st) => {
      const got = await runCase(st, { ...gc, result: undefined });
      assert.ok(gc.result!.tree.length > 0 || gc.op === 'stage', `${gc.name}: Go materialized a tree`);
      assert.deepStrictEqual(got, gc.result);
    });
  }
});
