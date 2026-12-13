// replay.test.ts — the cli-unit replay under node --test (polyforge#286 dev.29 CR → G1). Runs only with
// PF_UNDER_TEST set to the pf command to replay against (run.ts --pf takes the same), e.g.
//   PF_UNDER_TEST='node /tmp/cr-bin/pf' node --test apps/pf/test/replay/replay.test.ts
// One test per recorded test; an unreplayable one is skipped with its reason. CR_REPLAY_GROUPS=verbs,...
// narrows to the recorded test files (groups.json); node's --test-name-pattern narrows further.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { parseGolden, loadGoldenDir } from './golden.ts';
import { factsFor } from './known.ts';
import { replayTest, type ReplayOptions } from './replay.ts';
import { describeFailure, GOLDEN_DIR, REPO_ROOT, selectTests } from './suite.ts';

const PF = process.env.PF_UNDER_TEST ?? '';
const TIMEOUT = { timeout: 180_000 };

if (PF === '') {
  test('cli-unit replay', { skip: 'PF_UNDER_TEST is unset (the pf command to replay against)', timeout: 1_000 }, () => {});
} else {
  const groups = (process.env.CR_REPLAY_GROUPS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const opt: ReplayOptions = { pf: PF, repo: REPO_ROOT, hostPath: process.env.PATH ?? '', runTimeoutMs: 30_000 };
  const golden = selectTests(loadGoldenDir(GOLDEN_DIR), { groups });

  describe(`cli-unit replay against ${PF}`, { concurrency: 8, timeout: 1_800_000 }, () => {
    for (const g of golden) {
      test(g.name, TIMEOUT, async (t) => {
        const r = await replayTest(g, opt, factsFor(g.name));
        for (const n of r.notes) t.diagnostic(n);
        if (r.status === 'unreplayable') {
          t.skip(r.reason);
          return;
        }
        assert.equal(r.status, 'pass', describeFailure(r));
      });
    }
  });

  // The replay's own red-green against the pf under test: a recording this pf passes must fail once its
  // expected stdout is broken or one of its recorded requests is deleted — and, for what the extended
  // recording (CREC) carries, once a run's tree, its working directory, a raw fake's exchange or a recorded
  // write is broken.
  describe('red-green on the pf under test', { timeout: 120_000 }, () => {
    const name = 'TestVerbFileShowWaitingAndDeps';
    const text = readFileSync(join(GOLDEN_DIR, `${name}.jsonl`), 'utf8');
    const replay = (body: string) => replayTest(parseGolden(name, 'mem', body), opt, factsFor(name));

    test(`${name} as recorded`, TIMEOUT, async (t) => {
      const r = await replay(text);
      if (r.status !== 'pass') t.skip(`this pf does not pass ${name} yet: ${describeFailure(r)}`);
    });

    test(`${name} with a broken expected stdout fails`, TIMEOUT, async (t) => {
      if ((await replay(text)).status !== 'pass') return t.skip(`needs a pf that passes ${name}`);
      const broken = text.replace('"stdout":"\\npf-42 (wi_abc)', '"stdout":"\\npf-43 (wi_abc)');
      assert.notEqual(broken, text);
      assert.equal((await replay(broken)).status, 'fail');
    });

    test(`${name} with a deleted recorded request fails`, TIMEOUT, async (t) => {
      if ((await replay(text)).status !== 'pass') return t.skip(`needs a pf that passes ${name}`);
      const lines = text.split('\n').filter((l) => !l.includes('/dependencies"'));
      assert.ok(lines.length < text.split('\n').length);
      const r = await replay(lines.join('\n'));
      assert.equal(r.status, 'fail');
      assert.match(r.runs.flatMap((x) => x.problems).join('\n'), /unrecorded request: GET \/aihub\/api\/v1\/work-items\/pf-42\/dependencies/);
    });

    /** A recording with its lines mutated (null drops the line). */
    const mutated = (text: string, fn: (ev: Record<string, unknown>) => Record<string, unknown> | null): string =>
      text
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => fn(JSON.parse(l) as Record<string, unknown>))
        .filter((ev) => ev !== null)
        .map((ev) => JSON.stringify(ev))
        .join('\n') + '\n';

    const cases: { name: string; what: string; fn: (ev: Record<string, unknown>) => Record<string, unknown> | null; want: RegExp }[] = [
      {
        name: 'TestW286WorkflowsShowUserLane',
        what: 'a lane file dropped from the recorded tree',
        fn: (ev) => {
          const tree = ev.tree as Record<string, unknown> | undefined;
          if (ev.kind === 'run' && ev.run === 1 && tree) delete tree['<tmp>/001/ws/.polyforge/workflows/notes/steps/check.md'];
          return ev;
        },
        want: /stdout/,
      },
      {
        name: 'TestVerbCancelRequestShape',
        what: 'the station cancellation request deleted',
        fn: (ev) => ev.path === '/jobs/wi_abc/cancel' ? null : ev,
        want: /unrecorded request: POST \/jobs\/wi_abc\/cancel/,
      },
      {
        name: 'TestStepHandoffPostsTheCall',
        what: 'the recorded handoff status changed',
        fn: (ev) => ev.path === '/step/handoff' && ev.run === 1
          ? { ...ev, body: JSON.stringify({ ...JSON.parse(String(ev.body)), status: 'fail' }) } : ev,
        want: /unrecorded request: POST \/step\/handoff/,
      },
      {
        name: 'TestFileCreateInferenceSingleProject',
        what: 'the recorded cwd put back to the package dir',
        fn: (ev) => (ev.kind === 'run' && ev.run === 1 ? { ...ev, cwd: '<repo>/internal/polyforge/cli' } : ev),
        want: /exit: want 0|never made/,
      },
      {
        name: 'TestW291QueueListsEveryCellOfTheDirectory',
        what: 'a raw fake\'s recorded request deleted',
        fn: (ev) => (ev.kind !== 'run' && ev.run === 1 && ev.path === '/aihub/api/v1/projects/b1' ? null : ev),
        want: /unrecorded request: GET \/aihub\/api\/v1\/projects\/b1/,
      },
      {
        name: 'TestStepPlanAndCommandLease',
        what: 'the recorded command log changed',
        fn: (ev) => {
          const after = ev.tree_after as Record<string, { c?: string }> | undefined;
          const log = after?.['<tmp>/001/artifacts/runs/1.log'];
          if (ev.test === 'TestStepPlanAndCommandLease/heavyFailure' && log?.c !== undefined) log.c = log.c.replace('failure', 'success');
          return ev;
        },
        want: /write <tmp>\/001\/artifacts\/runs\/1\.log: content/,
      },
    ];
    for (const c of cases) {
      const recorded = readFileSync(join(GOLDEN_DIR, `${c.name}.jsonl`), 'utf8');
      const again = (body: string) => replayTest(parseGolden(c.name, 'mem', body), opt, factsFor(c.name));
      test(`${c.name} with ${c.what} fails`, TIMEOUT, async (t) => {
        if ((await again(recorded)).status !== 'pass') return t.skip(`needs a pf that passes ${c.name}`);
        const broken = mutated(recorded, c.fn);
        assert.notEqual(broken, mutated(recorded, (ev) => ev));
        const r = await again(broken);
        assert.equal(r.status, 'fail');
        assert.match(r.runs.flatMap((x) => x.problems).join('\n'), c.want);
      });
    }
  });
}
