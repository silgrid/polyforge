// carries: packages/workflow/src/engine/script.ts, packages/workflow/src/engine/script-run.ts, packages/workflow/src/engine/commands.ts, packages/workflow/src/engine/guard.ts, packages/kernel/src/exec/group.ts
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { processStart } from '@polyforge/kernel';
import { freezeHeader, Slots, type LaneSnapshot, type VersionMark } from '@polyforge/workflow/host';
import { engine, id, owner, project, stage, type World } from './engine-world.ts';
import { until } from './stand-ins.ts';

const T = { timeout: 30_000 };
const butler = { kind: 'butler' } as const;
const mark = (head: string): VersionMark => ({ version: `app=${head}` });
const rows = (on: World, file: string): any[] =>
  existsSync(join(on.dir, file)) ? readFileSync(join(on.dir, file), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const alive = (pid: number) => spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().replace(/^Z.*/, '');
const gone = (pids: number[]) => until(() => !pids.some(alive));

function place(t: TestContext, body: string, opts: { owes?: object[]; done?: object[]; budget?: string } = {}) {
  const on = stage(t);
  const scripts = join(on.dir, 'lane', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, 'verify.ts'), body);
  const header = freezeHeader({
    lane: 'check',
    done: opts.done ?? [{ evidence: 'suite' }],
    steps: [
      { id: 'write', run: 'session', brief: 'write.md' },
      { id: 'verify', run: 'scripts/verify.ts', budget: opts.budget ?? '1m', owes: opts.owes ?? [{ evidence: 'suite' }] },
    ],
  } as unknown as Parameters<typeof freezeHeader>[0]);
  return Object.assign(on, { lane: { project, header } as unknown as LaneSnapshot });
}

test('a script records three commands with one failing, keeps separate logs and reads prior records', T, async t => {
  const on = place(t, `
    export default async ({ record, records }) => {
      const before = await records();
      const first = await record('suite', [process.execPath, '-e', 'console.log("ok-1")'], { unit: 'one' });
      const second = await record('suite', [process.execPath, '-e', 'console.error("bad-2"); process.exit(2)'], { unit: 'two' });
      const third = await record('suite', [process.execPath, '-e', 'console.log("ok-3")'], { unit: 'three' });
      const after = await records();
      return {
        status: second.exit === 0 ? 'done' : 'fail',
        text: [before.length, after.length, first.exit, second.exit, third.exit].join(','),
        fields: { before: before.length, after: after.length },
      };
    };
  `);
  const e = engine(on);
  await e.guard.open(id, on.lane, {});
  await e.dispatch('write');
  await e.counts(0);
  await e.handoff('write', 'done', 'Written.');
  await e.dispatch('verify');
  await until(() => !e.guard.get(id).tool);

  const all = await e.call(butler, '/run/evidence', { wi: id, label: 'suite' }) as any[];
  assert.equal(all.length, 3);
  assert.deepEqual(all.map(r => [r.unit, r.exit, r.passed]), [
    ['one', 0, true],
    ['two', 2, false],
    ['three', 0, true],
  ]);
  assert.equal(new Set(all.map(r => r.log)).size, 3);
  assert.match(readFileSync(join(on.dir, all[0].log), 'utf8'), /ok-1/);
  assert.match(readFileSync(join(on.dir, all[1].log), 'utf8'), /bad-2/);
  assert.match(readFileSync(join(on.dir, all[2].log), 'utf8'), /ok-3/);
  const handoff = rows(on, 'handoffs.jsonl').at(-1);
  assert.deepEqual([handoff.status, handoff.body.split('\n', 1)[0]], ['fail', '1,4,0,2,0']);
  await e.die();
});

test('record uses host heavy slots and releases them when the script is stopped', T, async t => {
  const on = place(t, `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    export default async ({ dir, record }) => {
      await record('suite', [process.execPath, '-e', \`
        require('node:fs').writeFileSync(\${JSON.stringify(join(dir, 'artifacts', 'cmd-pid'))}, String(process.pid));
        setInterval(() => {}, 1000);
      \`], { heavy: true });
      return { status: 'done', text: 'done' };
    };
  `);
  const jobs = new Slots({ job: 1, task: 1, heavy: 1 });
  const e = engine(on, { jobs });
  await e.guard.open(id, on.lane, {});
  await e.dispatch('verify');
  const cmdPid = await until(() => {
    const file = join(on.dir, 'artifacts', 'cmd-pid');
    return existsSync(file) ? Number(readFileSync(file, 'utf8')) : undefined;
  });
  assert.equal(jobs.snapshot().heavy, 1);
  await e.call(owner, '/run/stop', { wi: id });
  await gone([cmdPid]);
  assert.equal(jobs.snapshot().heavy, 0);
  assert.equal(jobs.gate.snapshot().held.length, 0);
  await e.die();
});

test('record stamps the version when each command runs, so code changed afterwards is rejected', T, async t => {
  let rev = 'v1';
  const on = place(t, `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    export default async ({ dir, record }) => {
      const got = await record('suite', [process.execPath, '-e', 'console.log("passed")'], { unit: 'u1' });
      writeFileSync(join(dir, 'artifacts', 'bump'), 'now');
      return { status: got.exit === 0 ? 'done' : 'fail', text: 'tested then changed' };
    };
  `);
  const e = engine(on, {
    stamp: async () => {
      if (existsSync(join(on.dir, 'artifacts', 'bump'))) rev = 'v2';
      return mark(rev);
    },
  });
  await e.guard.open(id, on.lane, {});
  await e.dispatch('verify');
  await until(() => !e.guard.get(id).tool);

  const [recorded] = rows(on, 'evidence.jsonl').filter(r => r.label === 'suite');
  assert.equal(recorded.version, 'app=v1');
  const [stepRow] = rows(on, 'evidence.jsonl').filter(r => r.label === 'verify');
  assert.equal(stepRow.version, 'app=v2');
  const [handed] = rows(on, 'handoffs.jsonl');
  assert.equal(handed.version, 'app=v2');

  assert.deepEqual(await e.call(butler, '/run/check', { wi: id, step: 'verify' }), [{ owe: 'evidence:suite', status: 'stale' }]);
  await assert.rejects(e.decide('done', 'try'), /这是旧版本的结果/);
  await e.die();
});

test('restarting after the result is written uses the saved end version instead of reading a newer one', T, async t => {
  let rev = 'v1';
  const on = place(t, `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    export default async ({ dir }) => {
      writeFileSync(join(dir, 'artifacts', 'bump'), 'now');
      return { status: 'done', text: 'updated' };
    };
  `, { owes: [{ evidence: 'verify' }], done: [{ evidence: 'verify' }] });
  let e = engine(on, {
    stamp: async () => mark(existsSync(join(on.dir, 'artifacts', 'bump')) ? 'v2' : rev),
  });
  await e.guard.open(id, on.lane, {});
  await e.dispatch('verify');
  await until(() => !e.guard.get(id).tool);
  await e.guard.close();
  await e.die();

  const ledgerFile = join(on.dir, 'ledger.jsonl');
  const kept = readFileSync(ledgerFile, 'utf8').trim().split('\n').filter(line => JSON.parse(line).change.kind !== 'tool.done');
  writeFileSync(ledgerFile, `${kept.join('\n')}\n`);
  for (const file of ['handoffs.jsonl', 'evidence.jsonl', 'handoff.md']) rmSync(join(on.dir, file), { force: true });

  rev = 'v3';
  e = engine(on, { stamp: async () => mark('v3') });
  await e.guard.recover();
  assert.equal(rows(on, 'handoffs.jsonl')[0].version, 'app=v2');
  assert.equal(rows(on, 'evidence.jsonl')[0].version, 'app=v2');
  await e.die();
});

test('kill -9 of the host keeps recorded evidence, stops the whole script group and redispatches cleanly', T, async t => {
  const on = stage(t);
  const scripts = join(on.dir, 'lane', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, 'verify.ts'), `
    import { spawn } from 'node:child_process';
    import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    export default async ({ dir, record }) => {
      const doneFlag = join(dir, 'artifacts', 'second-pass');
      appendFileSync(join(dir, 'artifacts', 'starts'), process.pid + '\\n');
      if (existsSync(doneFlag)) {
        const res = await record('suite', [process.execPath, '-e', 'console.log("pass-2")'], { unit: 'u2' });
        return { status: res.exit === 0 ? 'done' : 'fail', text: 'second pass done' };
      }
      await record('suite', [process.execPath, '-e', 'console.log("kept-before-kill")'], { unit: 'u1' });
      const bg = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      writeFileSync(join(dir, 'artifacts', 'script-pids'), JSON.stringify([process.pid, bg.pid]));
      await record('suite', [process.execPath, '-e', \`
        require('node:fs').writeFileSync(\${JSON.stringify(join(dir, 'artifacts', 'cmd2-pid'))}, String(process.pid));
        setInterval(() => {}, 1000);
      \`], { unit: 'u2' });
      return { status: 'done', text: 'should not reach' };
    };
  `);
  const header = freezeHeader({
    lane: 'check',
    done: [{ evidence: 'suite' }],
    steps: [{ id: 'verify', run: 'scripts/verify.ts', budget: '1m', owes: [{ evidence: 'suite' }] }],
  } as unknown as Parameters<typeof freezeHeader>[0]);
  const lane = { project, header } as unknown as LaneSnapshot;

  const hostScript = `
    import { Guard, runs, runWords, serve, Slots } from '@polyforge/workflow/host';
    import { createBus } from '@polyforge/events';
    const root = ${JSON.stringify(on.root)};
    const runId = ${JSON.stringify(id)};
    const lane = ${JSON.stringify(lane)};
    const place = () => ${JSON.stringify(on.dir)};
    const bus = createBus();
    const slots = new Slots({ job: 1, task: 1, heavy: 1 });
    const guard = new Guard({ root, hub: 'here', bus, slots, stepTimeoutMs: 60_000, stop: async () => {}, pendingwrites: { async enqueue() {} } },
      { dir: place, copy: () => undefined, apart: () => undefined, unreachable: () => false, landing: () => ({ queues: () => false, async leave() {}, async recover() {} }) });
    const opts = { hub: 'here', guard, sessions: { start: async () => ({ id: 's' }), resume: async () => ({ id: 's' }), deliver: async () => ({}), stop: async () => {} }, dispatch: () => ({ env: {}, revoke() {} }) };
    const parts = { dir: place, words: runWords, ask: async () => {}, candidate: () => ({ harness: 'pi' }), prepare: () => ({}), opening: () => '', background: async () => [], cleanup() {}, program: async () => ({ workspace: root, env: {} }) };
    const { handlers } = runs(opts, parts);
    const call = serve(opts, handlers);
    await guard.open(runId, lane, {});
    await call({ kind: 'butler' }, '/agent/start', { wi: runId, role: 'step', step: 'verify' });
    setInterval(() => {}, 1000);
  `;

  const host = spawn(process.execPath, ['--input-type=module', '-e', hostScript], {
    cwd: join(import.meta.dirname, '..'),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let hostErr = '';
  host.stderr.setEncoding('utf8').on('data', chunk => { hostErr += chunk; });
  const killPids: number[] = [];
  t.after(() => {
    try { host.kill('SIGKILL'); } catch {}
    for (const pid of killPids) {
      try { process.kill(-pid, 'SIGKILL'); } catch {}
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  });

  const cmd2Pid = await until(() => {
    if (host.exitCode !== null) throw new Error(`host exited ${host.exitCode}: ${hostErr}`);
    const f = join(on.dir, 'artifacts', 'cmd2-pid');
    return existsSync(f) ? Number(readFileSync(f, 'utf8')) : undefined;
  });
  const [scriptPid, bgPid] = JSON.parse(readFileSync(join(on.dir, 'artifacts', 'script-pids'), 'utf8')) as number[];
  killPids.push(scriptPid, bgPid, cmd2Pid);
  assert.ok(alive(scriptPid) && alive(bgPid) && alive(cmd2Pid));
  const launch = JSON.parse(readFileSync(join(on.dir, 'scripts', 'verify@1.json'), 'utf8'));
  assert.equal(launch.pgid, scriptPid);

  process.kill(host.pid!, 'SIGKILL');
  await new Promise<void>(resolve => host.once('close', () => resolve()));

  const e = engine(on);
  await e.guard.recover();
  await gone([scriptPid, bgPid, cmd2Pid]);
  assert.equal(e.guard.get(id).awaiting, 'butler');
  const ledgerLast = e.guard.ledger(id).at(-1)!.change as any;
  assert.deepEqual(ledgerLast, { kind: 'tool.done', tool: 'script', cause: 'station_restart' });

  const kept = rows(on, 'evidence.jsonl');
  assert.equal(kept.length, 1);
  assert.equal(kept[0].unit, 'u1');
  assert.match(readFileSync(join(on.dir, kept[0].log), 'utf8'), /kept-before-kill/);

  writeFileSync(join(on.dir, 'artifacts', 'second-pass'), 'yes');
  await e.dispatch('verify');
  await until(() => !e.guard.get(id).tool);
  assert.equal(readFileSync(join(on.dir, 'artifacts', 'starts'), 'utf8').trim().split('\n').length, 2);
  await e.decide('done', 'recovered and passed');
  await e.die();
});

test('recovery stops a lingering script process group recorded in launch metadata', T, async t => {
  const on = place(t, `export default () => ({ status: 'done', text: 'ok' });`);
  const e = engine(on);
  await e.guard.open(id, on.lane, {});
  await e.guard.apply(id, { kind: 'tool.started', tool: 'script', step: 'verify' });

  const rogue = spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    process.on('SIGTERM', () => {});
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    writeFileSync(${JSON.stringify(join(on.dir, 'artifacts', 'rogue-child'))}, String(child.pid));
    setInterval(() => {}, 1000);
  `], { detached: true, stdio: 'ignore' });
  t.after(() => {
    try { process.kill(-rogue.pid!, 'SIGKILL'); } catch {}
  });
  const childPid = await until(() => {
    const f = join(on.dir, 'artifacts', 'rogue-child');
    return existsSync(f) ? Number(readFileSync(f, 'utf8')) : undefined;
  });

  mkdirSync(join(on.dir, 'scripts'), { recursive: true });
  const rogueStart = processStart(rogue.pid!);
  assert.ok(rogueStart);
  writeFileSync(join(on.dir, 'scripts', 'verify@1.json'), JSON.stringify({
    id: '1', log: 'artifacts/runs/1.log', started: new Date().toISOString(), pgid: rogue.pid, start: `${rogueStart}-wrong`,
    scripts: join(on.dir, 'lane', 'scripts'), script: join(on.dir, 'lane', 'scripts', 'verify.ts'),
    result: join(on.dir, 'scripts', 'verify@1.result.json'), input: { params: {}, dir: on.dir, workspace: on.root },
  }));
  await e.guard.close();
  await e.die();

  const wrong = engine(on);
  await wrong.guard.recover();
  assert.ok(alive(rogue.pid!) && alive(childPid));
  await wrong.die();

  const ledgerFile = join(on.dir, 'ledger.jsonl');
  const kept = readFileSync(ledgerFile, 'utf8').trim().split('\n').filter(line => JSON.parse(line).change.kind !== 'tool.done');
  writeFileSync(ledgerFile, `${kept.join('\n')}\n`);
  rmSync(join(on.dir, 'scripts', 'verify@1.result.json'), { force: true });
  writeFileSync(join(on.dir, 'scripts', 'verify@1.json'), JSON.stringify({
    id: '1', log: 'artifacts/runs/1.log', started: new Date().toISOString(), pgid: rogue.pid, start: rogueStart,
    scripts: join(on.dir, 'lane', 'scripts'), script: join(on.dir, 'lane', 'scripts', 'verify.ts'),
    result: join(on.dir, 'scripts', 'verify@1.result.json'), input: { params: {}, dir: on.dir, workspace: on.root },
  }));

  const next = engine(on);
  await next.guard.recover();
  await gone([rogue.pid!, childPid]);
  assert.equal(next.guard.get(id).awaiting, 'butler');
  await next.die();
});

test('a script does not run user code before host start signal and cleans up SIGTERM-ignoring children on disconnect', T, async t => {
  const on = place(t, `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    export default ({ dir }) => {
      writeFileSync(join(dir, 'artifacts', 'ran-early'), 'yes');
      return { status: 'done', text: 'early' };
    };
  `);
  const launch = join(on.dir, 'early-launch.json');
  writeFileSync(launch, JSON.stringify({
    scripts: join(on.dir, 'lane', 'scripts'),
    script: join(on.dir, 'lane', 'scripts', 'verify.ts'),
    result: join(on.dir, 'early-result.json'),
    input: { params: {}, dir: on.dir, workspace: on.root },
  }));
  const entry = new URL('../src/engine/script-run.ts', import.meta.url).pathname;
  const child = spawn(process.execPath, [entry, launch], { cwd: on.dir, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  t.after(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch {} });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(existsSync(join(on.dir, 'artifacts', 'ran-early')), false);
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  child.disconnect();
  await exited;
  assert.equal(existsSync(join(on.dir, 'artifacts', 'ran-early')), false);

  const onStubborn = place(t, `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    export default async ({ dir, record }) => {
      const stubborn = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: 'ignore' });
      writeFileSync(join(dir, 'artifacts', 'stubborn-pid'), String(stubborn.pid));
      await record('suite', [process.execPath, '-e', 'setInterval(() => {}, 1000)'], { unit: 'u' });
      return { status: 'done', text: 'never' };
    };
  `);
  const launch2 = join(onStubborn.dir, 'stubborn-launch.json');
  const log2 = join(onStubborn.dir, 'artifacts', 'runs', '1.log');
  mkdirSync(join(onStubborn.dir, 'artifacts', 'runs'), { recursive: true });
  writeFileSync(log2, '');
  writeFileSync(launch2, JSON.stringify({
    scripts: join(onStubborn.dir, 'lane', 'scripts'),
    script: join(onStubborn.dir, 'lane', 'scripts', 'verify.ts'),
    result: join(onStubborn.dir, 'stubborn-result.json'),
    input: { params: {}, dir: onStubborn.dir, workspace: onStubborn.root },
  }));
  const child2 = spawn(process.execPath, [entry, launch2], { cwd: onStubborn.dir, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  t.after(() => { try { process.kill(-child2.pid!, 'SIGKILL'); } catch {} });
  let began = false;
  child2.on('message', (msg: any) => {
    if (msg.op === 'record.begin') {
      began = true;
      child2.send({ id: msg.id, ok: true, value: { id: '1', log: 'artifacts/runs/1.log', cwd: onStubborn.dir, path: log2 } });
    }
  });
  child2.send({ op: 'start' });
  const stubbornPid = await until(() => {
    const f = join(onStubborn.dir, 'artifacts', 'stubborn-pid');
    return began && existsSync(f) ? Number(readFileSync(f, 'utf8')) : undefined;
  });
  assert.ok(alive(stubbornPid));
  const exited2 = new Promise<void>(resolve => child2.once('exit', () => resolve()));
  child2.disconnect();
  await exited2;
  await gone([child2.pid!, stubbornPid]);
});

test('a throwing script stamps the end version after changing code instead of falling back to the start version', T, async t => {
  const on = place(t, `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    export default ({ dir }) => {
      writeFileSync(join(dir, 'artifacts', 'bump'), 'now');
      throw new Error('after change');
    };
  `, { owes: [{ evidence: 'verify' }], done: [{ evidence: 'verify' }] });
  const e = engine(on, {
    stamp: async () => mark(existsSync(join(on.dir, 'artifacts', 'bump')) ? 'v2' : 'v1'),
  });
  await e.guard.open(id, on.lane, {});
  await e.dispatch('verify');
  await until(() => !e.guard.get(id).tool);
  assert.equal(rows(on, 'handoffs.jsonl')[0].version, 'app=v2');
  assert.equal(rows(on, 'evidence.jsonl')[0].version, 'app=v2');
  await e.die();
});

test('a script reads the latest step parameters updated concurrently before it enters the ledger', T, async t => {
  const on = stage(t);
  const scripts = join(on.dir, 'lane', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, 'verify.ts'), `
    export default ({ params, inputs }) => ({ status: 'done', text: params.target + '|' + inputs.target });
  `);
  const header = freezeHeader({
    lane: 'params-live',
    params: { target: 'old' },
    steps: [{ id: 'verify', run: 'scripts/verify.ts', budget: '1m', inputs: { target: 'param:target' } }],
  } as unknown as Parameters<typeof freezeHeader>[0]);
  const reached = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  const e = engine(on, {
    program: async () => {
      reached.resolve();
      await go.promise;
      return { workspace: on.root, env: {} };
    },
  });
  await e.guard.open(id, { project, header } as unknown as LaneSnapshot, {});
  const starting = e.dispatch('verify');
  await reached.promise;
  await e.guard.settings(id, run => ({ settings: { ...run.settings, step: { verify: { params: { target: 'new' } } } }, result: undefined }));
  go.resolve();
  await starting;
  await until(() => !e.guard.get(id).tool);
  assert.equal(rows(on, 'handoffs.jsonl')[0].body, 'new|new');
  await e.die();
});

test('failing to persist launch metadata after spawn stops the waiting script child instead of leaking it', T, async t => {
  const on = place(t, `export default () => ({ status: 'done', text: 'never' });`);
  const launchPath = join(on.dir, 'scripts', 'verify@1.json');
  const origRename = fs.renameSync;
  let spawnedPid = 0;
  t.mock.method(fs, 'renameSync', (oldPath: fs.PathLike, newPath: fs.PathLike) => {
    if (String(newPath) === launchPath) {
      const data = JSON.parse(readFileSync(oldPath, 'utf8'));
      if (data.pgid) {
        spawnedPid = data.pgid;
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
    }
    return origRename(oldPath, newPath);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (spawnedPid > 1) try { process.kill(-spawnedPid, 'SIGKILL'); } catch {}
  });
  const e = engine(on);
  await e.guard.open(id, on.lane, {});
  await e.dispatch('verify');
  await until(() => !e.guard.get(id).tool);
  assert.ok(spawnedPid > 1);
  await gone([spawnedPid]);
  await e.die();
});

test('settle passes end version and fresh rows to checkOwe on normal finish and restart recovery', T, async t => {
  let rev = 'v1';
  const seen: Array<{ current: unknown; selected: number; valid: number }> = [];
  const on = place(t, `
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    export default async ({ dir, record }) => {
      await record('suite', [process.execPath, '-e', 'console.log("ok")'], { unit: 'u1' });
      writeFileSync(join(dir, 'artifacts', 'bump'), 'now');
      return { status: 'done', text: 'all green' };
    };
  `);
  const checkOwe = async ({ current, selected, valid }: { current: VersionMark; selected: unknown[]; valid: unknown[] }) => {
    seen.push({ current, selected: selected.length, valid: valid.length });
    return valid.length ? undefined : { status: 'stale' as const, why: 'head moved during run' };
  };
  let e = engine(on, {
    stamp: async () => mark(existsSync(join(on.dir, 'artifacts', 'bump')) ? 'v2' : rev),
    checkOwe,
  });
  await e.guard.open(id, on.lane, {});
  await e.dispatch('verify');
  await until(() => !e.guard.get(id).tool);
  assert.equal(rows(on, 'handoffs.jsonl').at(-1).status, 'fail');
  assert.match(rows(on, 'handoffs.jsonl').at(-1).body, /head moved during run/);
  assert.deepEqual(seen, [{ current: { version: 'app=v2' }, selected: 1, valid: 0 }]);
  await e.guard.close();
  await e.die();

  const ledgerFile = join(on.dir, 'ledger.jsonl');
  const kept = readFileSync(ledgerFile, 'utf8').trim().split('\n').filter(line => JSON.parse(line).change.kind !== 'tool.done');
  writeFileSync(ledgerFile, `${kept.join('\n')}\n`);
  for (const file of ['handoffs.jsonl', 'handoff.md']) rmSync(join(on.dir, file), { force: true });

  rev = 'v3';
  e = engine(on, { stamp: async () => mark('v3'), checkOwe });
  await e.guard.recover();
  assert.equal(rows(on, 'handoffs.jsonl').at(-1).status, 'fail');
  assert.equal(rows(on, 'handoffs.jsonl').at(-1).version, 'app=v2');
  assert.deepEqual(seen.at(-1), { current: { version: 'app=v2' }, selected: 1, valid: 0 });
  await e.die();
});

test('settle turns a throwing checkOwe into a failed tool.done both normally and on restart recovery', T, async t => {
  const on = place(t, `
    export default async ({ record }) => {
      await record('suite', [process.execPath, '-e', 'console.log("ok")'], { unit: 'u1' });
      return { status: 'done', text: 'all green' };
    };
  `);
  const checkOwe = async () => {
    throw new Error('plan directory removed');
  };
  let e = engine(on, { checkOwe });
  await e.guard.open(id, on.lane, {});
  await e.dispatch('verify');
  await until(() => !e.guard.get(id).tool);
  const handoff = rows(on, 'handoffs.jsonl').at(-1);
  assert.equal(handoff.status, 'fail');
  assert.match(handoff.body, /欠项核对出错.*plan directory removed/);
  assert.equal(rows(on, 'ledger.jsonl').at(-1).change.cause, 'script_error');
  await e.guard.close();
  await e.die();

  const ledgerFile = join(on.dir, 'ledger.jsonl');
  const kept = readFileSync(ledgerFile, 'utf8').trim().split('\n').filter(line => JSON.parse(line).change.kind !== 'tool.done');
  writeFileSync(ledgerFile, `${kept.join('\n')}\n`);
  for (const file of ['handoffs.jsonl', 'handoff.md']) rmSync(join(on.dir, file), { force: true });

  e = engine(on, { checkOwe });
  await e.guard.recover();
  assert.equal(e.guard.get(id).tool, undefined);
  assert.equal(rows(on, 'ledger.jsonl').at(-1).change.cause, 'script_error');
  assert.match(rows(on, 'handoffs.jsonl').at(-1).body, /欠项核对出错.*plan directory removed/);
  await e.die();
});
