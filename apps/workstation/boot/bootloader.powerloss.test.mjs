// carries: apps/workstation/boot/bootloader.mjs — CONTRACT.md §I1.21 power-loss matrix.
// For each flow, two reference runs count the durable-write steps (PF_BOOT_TEST_TRACE). Then, for every step k, a fresh
// volume runs the flow with PF_BOOT_TEST_CRASH_AT=k (stage 0 SIGKILLs itself just before the rename of a W, or just
// after its directory fsync), every fake stage 1 is SIGKILLed too (the container lost power), and `boot` restarts.
// After the restart the six invariants of §I1.21 must hold. Durations are scaled (PF_BOOT_TEST_SCALE=0.01).
// 附录 B6 adds two flows through the test channel on 127.0.0.1 (run inside `unshare -n` with lo up): the first boot of
// an empty volume (download, install, selection) and a dev.22–25 volume taking the downloaded candidate (adoption,
// candidate install, foster, offer, seed trial, commit); their extra invariants: no selection ever points at a
// release that is not installed in full, and a legacy volume never runs its legacy release without the candidate.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { image, jsonl, lines, waitFor } from './test/harness.mjs';

const V = n => `0.3.0-dev.${n}`;
const SCALE = '0.01';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isRef = r => r && Object.keys(r).sort().join() === 'id,version' && uuid.test(r.id);
const same = (a, b) => !!a && !!b && a.id === b.id && a.version === b.version;
const freshState = extra => ({ schema: 1, abi: 1, legacy: [], seedCandidate: null, seedRejected: [], crash: null, lastOutcome: null, ...extra });

/** §I1.5 consistency table. */
function consistent(t, s) {
  if (!t || !s) return false;
  switch (t.phase) {
    case 'requested': return same(s.current, t.from) && (s.pending === null || same(s.pending, t.to));
    case 'trial': return same(s.current, t.from) && same(s.pending, t.to) || same(s.current, t.to) && s.pending === null;
    case 'committed': return same(s.current, t.to) && s.pending === null;
    default: return same(s.current, t.from) && s.pending === null;
  }
}

/** Where B7 must land after a restart on the volume POST (selection, transition) — invariants 2 and 6. */
function b7(post, replay) {
  const { sel, tr } = post;
  if (tr && consistent(tr, sel)) {
    if (tr.phase === 'requested') return replay(post);
    if (tr.phase === 'trial') return same(sel.current, tr.to) ? tr.to : tr.from;
    return tr.phase === 'committed' ? tr.to : tr.from;
  }
  return replay(post);
}

const flows = {
  // First M boot of a dev.25 volume (unsigned previous on the legacy list), then an online upgrade that commits and
  // prunes that previous.
  'online upgrade, committed': {
    setup(t) {
      const img = image(t);
      const from = img.release(V(27));
      const prev = img.release(V(20), { signed: false });
      const to = img.release(V(28), { stash: true });
      img.write('selection.json', { current: from, previous: prev, pending: null });
      img.plan(from.version, [['cleanup'], ['alive', 10], ['send', 'READY'], ['request', { kind: 'upgrade', to: V(28) }], ['wait']]);
      return { img, from, to, legacy: [prev.id] };
    },
    kind: 'boot',
    done: (img, s) => s.lastOutcome?.outcome === 'upgraded',
    // A requested transition is carried on; without one the request replays unless it was already made and finished.
    expect: (post, { from, to, img }) => b7(post, p => p.tr || !existsSync(img.file(`requested-${from.version}-upgrade`)) ? to : p.sel.current),
  },
  'online upgrade, candidate fails → rolled back': {
    setup(t) {
      const img = image(t);
      const from = img.release(V(27));
      const to = img.release(V(28), { stash: true });
      img.write('selection.json', { current: from, previous: null, pending: null });
      img.write('boot-state.json', freshState());
      img.plan(from.version, [['cleanup'], ['alive', 10], ['send', 'READY'], ['request', { kind: 'upgrade', to: V(28) }], ['wait']]);
      img.plan(to.version, [['alive', 10], ['exit', 3]], { mode: 'trial' });
      return { img, from, to, legacy: [] };
    },
    kind: 'boot',
    done: (img, s) => s.lastOutcome?.outcome === 'rolled-back',
    expect: (post, { from }) => b7(post, () => from),
  },
  'crash loop → fallback committed': {
    setup(t) {
      const img = image(t);
      const cur = img.release(V(27));
      const prev = img.release(V(26));
      img.write('selection.json', { current: cur, previous: prev, pending: null });
      const now = Date.now();
      img.write('boot-state.json', freshState({ crash: { id: cur.id, failures: [4, 3, 2, 1].map(s => new Date(now - s * 1000).toISOString()), fallbackTried: false } }));
      img.plan(cur.version, [['cleanup'], ['alive', 10], ['exit', 1]]);
      return { img, from: cur, to: prev, legacy: [] };
    },
    kind: 'boot',
    done: (img, s) => s.lastOutcome?.outcome === 'fallback',
    // Without a transition the fallback replays unless the one attempt was already spent (then hold on current).
    expect: (post, { to }) => b7(post, p => p.state?.crash?.fallbackTried ? p.sel.current : to),
    hold: true,
  },
  'offline revert, settle succeeds': {
    setup(t) {
      const img = image(t);
      const cur = img.release(V(28));
      const prev = img.release(V(27));
      img.write('selection.json', { current: cur, previous: prev, pending: null });
      img.write('boot-state.json', freshState());
      return { img, from: cur, to: prev, legacy: [] };
    },
    kind: 'revert',
    expect: post => b7(post, p => p.sel.current),
  },
  'offline revert, settle fails': {
    setup(t) {
      const img = image(t);
      const cur = img.release(V(28));
      const prev = img.release(V(27));
      img.write('selection.json', { current: cur, previous: prev, pending: null });
      img.write('boot-state.json', freshState());
      writeFileSync(img.file(`settle-${prev.version}.json`), '{"exit":1}');
      return { img, from: cur, to: prev, legacy: [] };
    },
    kind: 'revert',
    expect: (post, { from }) => b7(post, () => from),
  },
  'first boot of a new volume (附录 B2: the channel Bundle)': {
    async setup(t) {
      const img = image(t);
      (await img.serve()).publish(V(28));
      return { img, legacy: [] };
    },
    kind: 'boot',
    done: (img, s) => s.state === 'running' && s.running?.ready,
    expect: post => post.sel ? post.sel.current : 'channel',
  },
  'dev.22–25 volume takes the downloaded candidate (附录 B3)': {
    async setup(t) {
      const img = image(t);
      (await img.serve()).publish(V(28));
      const from = img.release(V(25), { signed: false });
      img.write('selection.json', { current: from, previous: null, pending: null });
      img.plan(from.version, [['cleanup'], ['alive', 10], ['send', 'READY'], ['request', { kind: 'seed', to: '$seed' }], ['wait']]);
      return { img, from, legacy: [from.id] };
    },
    kind: 'boot',
    done: (img, s) => s.lastOutcome?.outcome === 'upgraded',
    // Before the request (or with it lost) the offer replays: the channel's version ends up current either way, unless
    // the fake stage 1 already made its one request (its marker, written before the transition: power lost in between
    // leaves the marker alone), as in the online upgrade.
    expect: (post, { from, img }) => post.tr && consistent(post.tr, post.sel) && post.tr.phase !== 'requested' ? b7(post) :
      post.tr || !existsSync(img.file(`requested-${from.version}-seed`)) ? 'channel' : post.sel.current,
  },
};

function snapshot(img) {
  let sel, selValid = true;
  try { sel = JSON.parse(readFileSync(join(img.c, 'selection.json'), 'utf8')); } catch (error) { selValid = error.code === 'ENOENT'; }
  return { sel, selValid, tr: img.read('transition.json'), state: img.read('boot-state.json') };
}

/** Runs FLOW once (CRASH = step to die at). Returns {crashed, steps}. */
async function runFlow(name, flow, ctx, crash) {
  const { img, from, to } = await ctx;
  const trace = img.file(`trace-${crash ?? 'ref'}`);
  const env = { PF_BOOT_TEST_SCALE: SCALE, PF_BOOT_TEST_TRACE: trace, ...(crash ? { PF_BOOT_TEST_CRASH_AT: String(crash) } : {}) };
  let crashed = false;
  if (flow.kind === 'revert') {
    const r = spawnSync(process.execPath, [img.bundle, 'revert', '--expect-current', from.id, '--to', to.id],
      { env: { ...img.env, ...env }, encoding: 'utf8', timeout: 60000 });
    crashed = r.signal === 'SIGKILL';
    if (!crash) assert.ok([0, 5].includes(r.status), r.stderr);
  } else {
    const h = img.boot({ env });
    const end = await waitFor(() => {
      const s = img.read('boot-state.json');
      return h.proc.exitCode !== null || h.proc.signalCode ? 'exit' : s && flow.done(img, s) && !img.exists('transition.json') ? 'done' : null;
    }, () => `${name} crash=${crash}\n${h.stderr}`);
    if (end === 'done') await h.stop();
    const result = await h.exited;
    crashed = result.signal === 'SIGKILL';
  }
  const steps = lines(trace).filter(l => l.startsWith('step ')).length;
  return { crashed, steps };
}

describe('§I1.21 power loss at every durable-write step', () => {
  for (const [name, flow] of Object.entries(flows)) {
    describe(name, { concurrency: 6 }, async () => {
      // Reference runs (while the suite is being defined): the number of write steps of the whole flow, the fewer of two
      // runs. A stage 1 slow to start on a loaded host can miss the scaled watchdog (60 s x SCALE) and add a crash, a
      // backoff and a restart to one run; steps only such a run writes cannot be reached by the runs that kill at them.
      let total = Infinity;
      for (let run = 0; run < 2; run++) {
        const cleanups = [];
        const { steps } = await runFlow(name, flow, await flow.setup({ after: fn => cleanups.push(fn) }));
        for (const fn of cleanups) await fn();
        total = Math.min(total, steps);
      }
      test(`reference run: ${total} write steps`, () => assert.ok(total >= 6, `only ${total} steps`));
      for (let k = 1; k <= total; k++) {
        test(`killed at step ${k}`, async t => {
          const ctx = await flow.setup(t);
          const { img } = ctx;
          const { crashed } = await runFlow(name, flow, ctx, k);
          assert.ok(crashed, `step ${k} of ${total} was not reached`);
          img.killAll();
          const post = snapshot(img);
          const label = lines(img.file(`trace-${k}`)).filter(l => l.startsWith('step ')).at(-1);
          // Invariant 1: selection parses and is valid (or does not exist yet on a new volume).
          assert.ok(post.selValid, `${label}: selection unreadable`);
          if (post.sel) assert.ok(isRef(post.sel.current) && [post.sel.previous, post.sel.pending].every(r => r === null || isRef(r)), label);
          // Invariant 4: every referenced release directory exists in full.
          for (const r of [post.sel?.current, post.sel?.previous, post.sel?.pending, post.tr?.from, post.tr?.to].filter(Boolean)) {
            if (!post.tr || consistent(post.tr, post.sel) || ![post.tr.from, post.tr.to].includes(r)) {
              assert.ok(existsSync(join(img.c, 'releases', r.id, 'bin/pf')), `${label}: ${r.id} missing`);
            }
          }
          const expected = flow.expect(post, ctx);
          // Restart.
          const h = img.boot({ env: { PF_BOOT_TEST_SCALE: SCALE } });
          const holdOnFrom = flow.hold && expected !== 'channel' && same(expected, post.sel?.current) && !same(expected, ctx.to);
          await waitFor(() => {
            const s = img.read('boot-state.json');
            const sel = img.read('selection.json');
            if (holdOnFrom) return s?.state === 'hold';
            return s?.state === 'running' && s.running?.ready && !img.exists('transition.json') && sel?.pending === null &&
              s.running.id === sel.current.id && (expected === 'channel' ? sel.current.version === V(28) : same(sel.current, expected));
          }, () => `${label}: expected ${expected.version ?? expected} to run\n${h.stderr}`);
          const sel = img.read('selection.json');
          const state = img.read('boot-state.json');
          // Invariants 2 and 6: B7 decided as the table says; committed stays committed, uncommitted rolls back.
          if (expected === 'channel') assert.equal(sel.current.version, V(28), label);
          else assert.deepEqual(sel.current, expected, `${label}: expected ${expected.version}, got ${sel.current.version}`);
          if (!holdOnFrom) assert.equal(state.running.id, sel.current.id, label);
          assert.deepEqual(jsonl(img.file('overlap.jsonl')), [], `${label}: two stage 1 at once`);
          // Invariant 3: no transition left inconsistent with selection.
          const tr = img.read('transition.json');
          if (tr) assert.ok(consistent(tr, sel), `${label}: inconsistent transition`);
          // Invariant 5: legacy never grows after the first M boot.
          for (const id of state.legacy) assert.ok(ctx.legacy.includes(id), `${label}: legacy grew by ${id}`);
          // Release directories: only referenced ones (plus a still-unreferenced fresh install) remain.
          if (name.startsWith('first boot')) assert.deepEqual(readdirSync(join(img.c, 'releases')), [sel.current.id], label);
          // 附录 B6: a legacy release never ran without the candidate's launcher (no stage 1 from outside a release).
          for (const run of img.runs()) assert.match(run.argv[1], new RegExp(`^${img.c}/releases/[0-9a-f-]{36}/station/launcher/`), label);
          await h.stop();
        });
      }
    });
  }
});

describe('附录 B6 power loss during the first-boot download (between write steps)', () => {
  test('killed while a ZIP is in flight: nothing selected; the restart resumes (finished ZIPs are not fetched again) and installs', async t => {
    const img = image(t);
    const ch = await img.serve();
    const b = ch.publish(V(28));
    const shas = JSON.parse(Buffer.from(b.envelope.payload, 'base64')).components.map(c => c.sha256);
    let hang = true;
    ch.status = path => hang && path.endsWith(shas[2]) ? 'hang' : null;
    const h = img.boot({ env: { PF_BOOT_TEST_SCALE: SCALE } });
    await waitFor(() => ch.requests.some(r => r.path.endsWith(shas[2])), () => h.stderr);
    img.killAll();
    await h.exited;
    assert.equal(existsSync(join(img.c, 'selection.json')), false);
    assert.deepEqual(readdirSync(join(img.c, 'releases')), []);
    hang = false;
    const again = img.boot({ env: { PF_BOOT_TEST_SCALE: SCALE } });
    await waitFor(() => img.read('boot-state.json')?.running?.ready, () => again.stderr);
    const count = sha => ch.requests.filter(r => r.path.endsWith(sha)).length;
    assert.deepEqual(shas.map(count), [1, 1, 2, 1]);
    assert.equal(img.read('selection.json').current.version, V(28));
    assert.deepEqual(readdirSync(join(img.c, 'releases')), [img.read('selection.json').current.id]);
    await again.stop();
  });
});
