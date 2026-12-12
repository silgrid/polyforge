// Gate G2 precondition (polyforge#286 dev.29 D1c; TS-SPLIT §4): the production spawner derives each harness's Go
// test double — fakepi (--pi-bin) and its claude persona (--claude-bin) — and one dispatch runs end to end: spawn,
// the initial prompt and its frames back, the records through HX1's translator into D3c's Tracker, an owner
// message delivered, the teardown, the exit report, the token revoked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { newClaude, newPi } from '@polyforge/harness/parse';
import { DispositionStarted, type ExitInfo } from '../../../harness/src/index.ts';
import { Link } from '../../src/supervise/index.ts';
import { defaultSpawner } from '../../src/runtime/spawn/index.ts';
import { claudeHome, cleanup, fakepiWrapper, tempDir, testSession, tokenOpts, until } from './helpers.ts';
import { gateCapsule, journalTo } from './gates.ts';

const T = { timeout: 120_000 };

for (const h of ['pi', 'claude'] as const) {
  test(`G2 precondition (${h}): spawn → frames → translator/Tracker → message → terminate → exit`, T, async (t) => {
    await claudeHome(t);
    const wi = `wi_g2_${h}_${process.pid}`;
    const c = await gateCapsule(t, wi);
    const data = await tempDir(t, 'D1c-g2-data-');
    const bin = await fakepiWrapper(await tempDir(t), c.plans, h);
    const opts = tokenOpts();
    const sp = defaultSpawner({ piBin: bin, claudeBin: bin, machineID: 'm-g2', dataDir: data, operatorAgentDir: await tempDir(t) }, opts);
    const link = new Link(wi);
    const tracker = link.tracker(1);
    const translator = h === 'pi' ? newPi(tracker) : newClaude(tracker);
    const types: string[] = [];
    let exit: ExitInfo | null = null;
    const step = await sp.spawn(new AbortController().signal, {
      workItemID: wi, capsuleDir: c.dir, sessionHandle: 'fp', spawnN: 1, stepID: 'build', round: 1, harness: h,
      harnessSession: h === 'claude' ? testSession : '', initialPrompt: 'begin the step',
      journal: journalTo(c, 'build', 1, h, h === 'claude' ? testSession : ''),
      onRecord: (line) => {
        types.push((JSON.parse(line) as { type: string }).type);
        translator.feed(line);
      },
      onExit: (e) => {
        exit = e;
        translator.exit({ code: e.code, signal: e.signal });
      },
    });
    cleanup(t, () => step.terminate(3_000).catch(() => {}));
    // the first turn: pi settles (agent_settled), claude ends it with a result record
    const turnEnd = h === 'pi' ? 'agent_settled' : 'result';
    await until(`the ${h} fake answered the prompt and ended its turn`, () => types.includes(turnEnd) && !step.turnRunning(), 30_000);
    const snap = tracker.snapshot(new Date());
    assert.ok(snap.workSignals > 0 || snap.turnEnded, `the translator fed the Tracker: ${JSON.stringify({ work: snap.workSignals, ended: snap.turnEnded })}`);
    assert.equal(step.alive(), true, 'the process is resident across turns');
    // an owner message: idle, so it opens a turn of its own
    const d = await step.sendMessage(AbortSignal.timeout(10_000), { key: 'k1', text: 'owner says: go on' });
    assert.deepEqual(d, { commandID: 'pf-msg-1-1', disposition: DispositionStarted });
    await until(`the ${h} fake ended the message's turn`, () => types.filter((x) => x === turnEnd).length >= (h === 'pi' ? 3 : 2), 30_000);
    // the teardown: stdin closed, the group killed; the exit is reported once, after every record
    const pid = step.pid();
    await step.terminate(5_000);
    const info = await step.exited;
    assert.ok(step.done() && !step.alive());
    assert.deepEqual(exit, info);
    assert.equal(step.exitInfo().code, info.code);
    await until('the token was revoked with the process', () => opts.tokens.size() === 0);
    // the fake journaled its own derivation under the pid the station journaled
    const own = (await readFile(join(c.dir, 'logs', h === 'pi' ? 'fakepi.jsonl' : 'fakeclaude.jsonl'), 'utf8')).trim().split('\n')
      .map((l) => JSON.parse(l) as { type?: string; pid?: number; event?: string });
    assert.ok(own.some((e) => e.pid === pid), `the ${h} fake recorded its pid ${pid}`);
  });
}
