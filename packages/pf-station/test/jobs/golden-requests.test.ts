// golden requests (polyforge#286 dev.29 E2, gate G2 prerequisite): every request the Go CLI's golden runs sent to
// the eight job rows (conformance/golden/cli-unit/*.jsonl, kind "daemon") decodes in the TS station — none is
// refused for its shape (a "body: "/"decode: " DAEMON-400, a missing step or an ambiguous overlay action). The
// answers in those records are the CLI tests' scripted fakes (some deliberately arbitrary), so they judge nothing
// here. The full replay (TS pf against the TS station) is gate G2 once E6 assembles the station.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { T, bench, benchCell, json } from './fakes.ts';

const GOLDEN = join(import.meta.dirname, '../../../../conformance/golden/cli-unit');
const ROW = /^\/jobs\/[^/]+\/(answer|claim|adopt|resume-paused|pause|wrap|overrides)$/;

interface Rec {
  kind: string;
  method: string;
  path: string;
  body: string;
  headers: Record<string, string>;
  status: number;
  response: string;
  test: string;
}

async function records(): Promise<Rec[]> {
  const out: Rec[] = [];
  for (const f of (await readdir(GOLDEN)).filter((n) => n.endsWith('.jsonl'))) {
    for (const line of (await readFile(join(GOLDEN, f), 'utf8')).split('\n')) {
      if (line.trim() === '') continue;
      const r = JSON.parse(line) as Rec;
      if (r.kind === 'daemon' && ROW.test(r.path.split('?')[0]!)) out.push(r);
    }
  }
  return out;
}

// resume-paused has no golden since pf resume went; routes.test.ts covers it
const ROWS = ['POST answer', 'POST claim', 'POST adopt', 'POST pause', 'POST wrap', 'GET overrides', 'POST overrides'];

test('every golden request to a job row decodes in the TS station', T, async () => {
  const recs = await records();
  assert.ok(recs.length >= 90, `golden requests found: ${recs.length}`);
  const b = bench(benchCell());
  const seen = new Map<string, number>();
  for (const r of recs) {
    const row = `${r.method} ${ROW.exec(r.path.split('?')[0]!)![1]}`;
    seen.set(row, (seen.get(row) ?? 0) + 1);
    const res = await b.call(r.method, r.path, undefined, { raw: r.body, headers: r.headers });
    if (res.status === 400) {
      const detail: string = json(res).detail;
      assert.doesNotMatch(detail, /^(body|decode): /, `${r.test}: ${r.method} ${r.path} ${r.body}`);
      assert.notEqual(detail, 'step: the step id is required', r.test);
      assert.doesNotMatch(detail, /^exactly one action per request/, r.test);
    }
  }
  assert.deepEqual([...seen.keys()].sort(), [...ROWS].sort());
});
