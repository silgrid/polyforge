// The release patrol: version tickets filed only where a repository's clone carries the release procedure, and the
// gate run over the version tickets in preparation, with one log line per change and per distinct failure.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { api } from '@polyforge/pf-core/contract';
import { ReleasePatrol } from '../../src/release/patrol.ts';

const T = { timeout: 10_000 };

function wi(over: Partial<api.WorkItem>): api.WorkItem {
  return {
    id: 'wi_x', slug: 'p#0', seq: 0, project_id: 'prj', project: 'p', goal: 'g', content: '', parent_id: null, status: 'draft', priority: 'normal',
    milestone: null, labels: null, attrs: {}, reporter: 'u', assignee: null, waiting_on: null, bundle_name: null, source: 'human',
    created_at: '', updated_at: '', closed_at: null, ...over,
  };
}

function fakeHub(items: api.WorkItem[], repos: string[]) {
  const writes: string[] = [];
  const byId = new Map(items.map((w) => [w.id, w]));
  return {
    writes,
    async doRaw(_m: string, path: string) {
      if (path.startsWith('/api/v1/projects/')) return Buffer.from(JSON.stringify({ repos: repos.map((name) => ({ name })) }));
      return null;
    },
    async getWorkItem(ref: string) {
      const w = byId.get(ref) ?? [...byId.values()].find((x) => x.slug === ref);
      if (!w) throw Object.assign(new Error('CORE-404'), { code: 'CORE-404' });
      return structuredClone(w);
    },
    async listWorkItemsFilteredRaw(f: { status?: string; milestone?: string; attrs?: string[] | null }) {
      const out = [...byId.values()].filter((w) => (!f.status || w.status === f.status) && (!f.milestone || w.milestone === f.milestone) &&
        (f.attrs ?? []).every((a) => {
          const [path, value] = [a.slice(0, a.indexOf(':')), a.slice(a.indexOf(':') + 1)];
          let v: unknown = w.attrs;
          for (const k of path.split('.')) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined;
          return v === value;
        }));
      return Buffer.from(JSON.stringify({ items: out, next_cursor: '' }));
    },
    async listNotesRaw() {
      return Buffer.from('{"notes":[],"tickets":[]}');
    },
    async workItemNotesRaw() {
      return Buffer.from('{"notes":[],"tickets":[]}');
    },
    async patchWorkItem(id: string, body: Record<string, unknown> | null) {
      const w = byId.get(id)!;
      writes.push(`patch ${w.slug} ${Object.keys(body ?? {}).sort().join(',')}`);
      if (typeof body?.content === 'string') w.content = body.content;
      const tr = body?.transition as { to: string } | undefined;
      if (tr) w.status = tr.to;
      return null;
    },
    async transitionWorkItem(id: string, req: { to: string }) {
      byId.get(id)!.status = req.to;
      writes.push(`move ${id} ${req.to}`);
      return null;
    },
    async createWorkItemIdempotent(req: { milestone?: string | null; goal: string; attrs?: Record<string, unknown> | null; content?: string | null }, source = '') {
      const w = wi({ id: 'wi_n' + byId.size, slug: 'p#' + (50 + byId.size), goal: req.goal, milestone: req.milestone ?? null, attrs: req.attrs ?? {}, content: req.content ?? '', source });
      byId.set(w.id, w);
      writes.push(`create ${req.milestone} ${source}`);
      return { workItem: w, created: true };
    },
    async writeAttrs(id: string, req: { key: string; value: { text: string } }) {
      const w = byId.get(id)!;
      w.attrs = { ...(w.attrs ?? {}), [req.key]: JSON.parse(req.value.text) };
      writes.push(`attrs ${w.slug} ${req.key}`);
      return w;
    },
  };
}

test('release patrol: version tickets are filed only where a clone carries the release procedure', T, async () => {
  const ws = mkdtempSync(join(tmpdir(), 'r2rg-patrol-'));
  try {
    const hub = fakeHub([wi({ id: 'wi_1', slug: 'p#1', status: 'ready', milestone: 'v2' })], ['app', 'lib']);
    const lines: string[] = [];
    const p = new ReleasePatrol({ hub: hub as never, projects: () => ['p'], workspaceFor: () => ws, log: (l) => lines.push(l), now: () => Date.UTC(2026, 11, 7, 12) });
    await p.file();
    assert.deepEqual(hub.writes, [], 'no clone carries the procedure: nothing filed');
    mkdirSync(join(ws, '.repo', 'lib', '.polyforge'), { recursive: true });
    writeFileSync(join(ws, '.repo', 'lib', '.polyforge', 'release.sh'), '#!/bin/sh\n');
    await p.file();
    assert.deepEqual(hub.writes, ['create v2 schedule:release-ticket']);
    assert.deepEqual(lines, ['daemon: release: filed the version ticket of milestone v2 in project p']);
    await p.file();
    assert.equal(hub.writes.length, 1, 'filed once');
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test('release patrol: the gate judges the version tickets in preparation and hands a finished one over', T, async () => {
  const release = wi({ id: 'wi_r', slug: 'p#1', milestone: 'v2', attrs: { release: { milestone: 'v2' } }, content: '## 已定\n' });
  const hub = fakeHub([
    release,
    wi({ id: 'wi_2', slug: 'p#2', status: 'done', milestone: 'v2' }),
    wi({ id: 'wi_b', slug: 'p#3', status: 'done', attrs: { integration_batch: { branch: 'main', result: 'green', closed_at: '2026-12-07T10:00:00Z', main: { app: 'a'.repeat(40) }, landings: [] } } }),
  ], []);
  const lines: string[] = [];
  const p = new ReleasePatrol({ hub: hub as never, projects: () => ['p'], workspaceFor: () => '/nonexistent', log: (l) => lines.push(l), now: () => Date.UTC(2026, 11, 7, 12) });
  await p.gate();
  assert.deepEqual(hub.writes, ['patch p#1 content,transition', 'attrs p#1 release', 'attrs p#1 release_gate']);
  assert.deepEqual(lines, ['daemon: release: p#1 → needs_owner (the release gate\'s items 1–5 pass)', 'daemon: release: p#1: milestone v2 frozen']);
  hub.writes.length = 0;
  await p.gate();
  assert.deepEqual(hub.writes, [], 'nothing changed: nothing written');
});
