// golden.test.ts — the watch face against Go's own answers (polyforge#286 dev.29 E3). conformance/tables/e3-golden/
// holds a sealed blocked capsule, its aihub record and the dev.28 daemon's raw answers to nine GETs over the four
// watch rows — frozen goldens: the Go oracle that wrote them (conformance/go/e3xval, a98f1aaf) is deleted with the Go
// pf (polyforge#286 dev.29 GS), so they cannot be regenerated, only kept. The TS station
// gets the same Cell — the capsule under the mapped workspace, the record at aihub, no job, an observe lane with no
// events, no machine face — and must answer every request byte for byte: `pf watch --once --json` prints the watch
// body verbatim, so this is the `watch --once` golden.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { decode, api } from '@polyforge/pf-core/contract';
import { T, dec, fakeCell, fakeHub, fakeRT, station, tempDir } from './fixtures.ts';
import type { WatchObserve } from '../../src/watch/index.ts';

const FIXTURE = fileURLToPath(new URL('../../../../conformance/tables/e3-golden/', import.meta.url));

interface Golden {
  path: string;
  status: number;
  body: string;
}

/** An observe lane that monitors nothing and logged nothing (Go's testDaemon for a work item it never held). */
const quietObserve: WatchObserve = {
  markClosing: () => {},
  progress: async () => null,
  events: () => ({ append: async () => {}, sinceAfter: async () => [], lastSeq: async () => 0 }),
};

test('the four watch rows answer the Go goldens byte for byte (conformance/tables/e3-golden)', T, async (t) => {
  const ws = await tempDir(t);
  await cp(join(FIXTURE, 'capsule'), join(ws, 'capsules', 'proj-7'), { recursive: true });
  const item = decode(api.WorkItem, await readFile(join(FIXTURE, 'item.json'), 'utf8'));
  const goldens = JSON.parse(await readFile(join(FIXTURE, 'goldens.json'), 'utf8')) as Golden[];
  const cell = fakeCell({
    rt: fakeRT(),
    hub: fakeHub([item]),
    plan: () => ({
      workspaceFor(p: string) {
        if (p !== 'proj') throw new Error(`project ${p} is not mapped`);
        return ws;
      },
    }),
    obs: quietObserve,
  });
  const st = station(cell);
  assert.equal(goldens.length, 9);
  for (const g of goldens) {
    await t.test(`GET ${g.path}`, T, async () => {
      const res = await st.get(g.path);
      assert.equal(res.status, g.status);
      assert.equal(dec(res.body), g.body);
    });
  }
});
