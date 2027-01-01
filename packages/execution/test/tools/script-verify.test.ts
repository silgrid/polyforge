// carries: packages/execution/src/tools/done.ts, packages/execution/src/tools/git.ts, packages/execution/src/tools/start.ts, packages/execution/src/actor.ts
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { LaneHeader } from '@polyforge/contract';
import { programOf, type ToolForge } from '@polyforge/execution';
import { commit, save, world } from './world.ts';

const T = { timeout: 30_000 };

async function until(fn: () => boolean, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}

function forge() {
  let published = '';
  let merged = '';
  let merges = 0;
  const service: ToolForge = {
    async inspect() { return { published, merged, head: published }; },
    async publish({ head }) { published = head; return 'pr'; },
    async merge({ head }) { merges++; merged = head; return { commit: head }; },
    async record() {},
    async clean() {},
  };
  return { service, merges: () => merges };
}

function makeLane(scriptFile: string, actions?: string[]): LaneHeader {
  return {
    format: 1,
    lane: 'script-merge',
    summary: 'script before merge',
    steps: [
      { id: 'sync', run: 'tool:sync' },
      { id: 'check', run: `scripts/${scriptFile}`, budget: '1m', ...(actions && { actions }) },
      { id: 'publish', run: 'tool:publish' },
      { id: 'merge', run: 'tool:merge' },
    ],
  };
}

function makeProgramHost(daemonID = 'm-test') {
  return {
    base: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
    commandPath: () => '',
    secrets: () => [],
    daemonID,
  };
}

test('a script returning done without record() does not verify commits for merge; a commit after record() is also refused; record() on current head passes', T, async t => {
  const cases = [
    {
      name: 'done without record',
      script: "export default () => ({ status: 'done', text: 'notified' });\n",
      shouldMerge: false,
      pattern: /没有验证过/,
    },
    {
      name: 'record then new commit',
      script: `
        import { writeFileSync } from 'node:fs';
        import { execFileSync } from 'node:child_process';
        export default async ({ record }) => {
          const res = await record('verify', [process.execPath, '-e', 'process.exit(0)'], { repo: 'r', unit: 'u1' });
          if (res.exit !== 0) return { status: 'fail', text: 'failed' };
          writeFileSync('repos/r/extra.txt', 'after-test\\n');
          execFileSync('git', ['add', 'extra.txt'], { cwd: 'repos/r' });
          execFileSync('git', ['commit', '-qm', 'post-test commit'], { cwd: 'repos/r' });
          return { status: 'done', text: 'committed after test' };
        };
      `,
      shouldMerge: false,
      pattern: /没有验证过/,
    },
    {
      name: 'record on current head',
      script: `
        export default async ({ record }) => {
          const res = await record('verify', [process.execPath, '-e', 'process.exit(0)'], { repo: 'r', unit: 'u1' });
          return { status: res.exit === 0 ? 'done' : 'fail', text: 'verified' };
        };
      `,
      shouldMerge: true,
    },
  ] as const;

  for (const item of cases) {
    const f = forge();
    const header = makeLane('check.ts');
    const w = world(t, header, {
      forge: f.service,
      workspaceOf: () => w.root,
      programs: makeProgramHost(),
    });
    save(w.root, `custom-workflows/${header.lane}/scripts/check.ts`, item.script);
    await w.start();
    save(w.repo, 'change.txt', `${item.name}\n`);
    commit(w.repo);
    await w.tools.call(w.owner, '/run/sync', { wi: w.wi });
    await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'check' });
    await until(() => !w.guard.get(w.wi).tool);
    const doneEntry = w.guard.ledger(w.wi).at(-1)!.change as { result?: { status?: string } };
    assert.equal(doneEntry.result?.status, 'done', item.name);
    await w.tools.call(w.owner, '/run/publish', { wi: w.wi });

    if (item.shouldMerge) {
      const merged = await w.tools.call(w.owner, '/run/merge', { wi: w.wi });
      assert.equal(merged.status, 'merged', item.name);
      assert.equal(f.merges(), 1, item.name);
    } else {
      await assert.rejects(w.tools.call(w.owner, '/run/merge', { wi: w.wi }), item.pattern, item.name);
      assert.equal(f.merges(), 0, item.name);
    }
  }
});

test('claiming a ticket refuses a lane whose script declares an unprovided or exclusive action', T, async t => {
  const exclusiveHeader = makeLane('check.ts', ['merge']);
  const wExclusive = world(t, exclusiveHeader, {
    workspaceOf: () => wExclusive.root,
    programs: makeProgramHost(),
  });
  save(wExclusive.root, `custom-workflows/${exclusiveHeader.lane}/scripts/check.ts`, "export default () => ({ status: 'done', text: 'ok' });\n");
  await assert.rejects(wExclusive.tools.call(wExclusive.owner, '/run/start', { wi: wExclusive.wi }), /merge.*独占/);

  const unprovidedHeader = makeLane('check.ts', ['notify']);
  const wUnprovided = world(t, unprovidedHeader, {
    workspaceOf: () => wUnprovided.root,
    programs: makeProgramHost(),
    snapshot: async (_name, dir) => {
      mkdirSync(join(dir, 'scripts'), { recursive: true });
      writeFileSync(join(dir, 'scripts/check.ts'), "export default () => ({ status: 'done', text: 'ok' });\n");
      return { header: unprovidedHeader, pin: wUnprovided.pin };
    },
  });
  await assert.rejects(wUnprovided.tools.call(wUnprovided.owner, '/run/start', { wi: wUnprovided.wi }), /notify.*没有提供/);
});

test('calling pf wrap or pf pause from inside a script step is refused without contacting the station', T, async t => {
  const sockDir = mkdtempSync(join(tmpdir(), 'pf-script-sock-'));
  t.after(() => rmSync(sockDir, { recursive: true, force: true }));
  const socketPath = join(sockDir, 'station.sock');
  let hits = 0;
  const server = createServer(socket => {
    hits++;
    socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}');
  });
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));

  const pfMain = new URL('../../../../apps/pf/src/main.ts', import.meta.url).href;
  const pfShim = join(sockDir, 'pf-cli.mjs');
  writeFileSync(pfShim, `import { main } from ${JSON.stringify(pfMain)};\nawait main(process.argv.slice(2));\n`);
  const header = makeLane('try-pf.ts');
  const scriptBody = `
    import { spawnSync } from 'node:child_process';
    export default () => {
      const env = { ...process.env, PF_DAEMON_SOCKET: ${JSON.stringify(socketPath)} };
      const wrap = spawnSync(process.execPath, ['--conditions=source', ${JSON.stringify(pfShim)}, 'wrap', process.env.PF_WI_ID!], { env, encoding: 'utf8' });
      const pause = spawnSync(process.execPath, ['--conditions=source', ${JSON.stringify(pfShim)}, 'pause', '--host'], { env, encoding: 'utf8' });
      return {
        status: 'done',
        text: JSON.stringify({
          wrapCode: wrap.status, wrapErr: wrap.stderr.trim(),
          pauseCode: pause.status, pauseErr: pause.stderr.trim(),
        }),
      };
    };
  `;
  const w = world(t, header, {
    workspaceOf: () => w.root,
    programs: {
      base: { PATH: process.env.PATH ?? '', HOME: sockDir, XDG_CONFIG_HOME: join(sockDir, 'xdg') },
      commandPath: () => '',
      secrets: () => [],
      daemonID: 'm-script-guard',
    },
  });
  mkdirSync(join(sockDir, 'xdg'), { recursive: true });
  save(w.root, `custom-workflows/${header.lane}/scripts/try-pf.ts`, scriptBody);
  const envCheck = await programOf(w.options.programs!, w.wi, w.dir);
  assert.equal(envCheck.PF_WI_ID, w.wi);
  assert.equal(envCheck.PF_DAEMON_ID, 'm-script-guard');
  assert.equal(envCheck.PF_STEP_TOKEN, undefined);

  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'check' });
  await until(() => !w.guard.get(w.wi).tool);
  const done = w.guard.ledger(w.wi).at(-1)!.change as { result?: { status?: string; text?: string } };
  assert.equal(done.result?.status, 'done');
  const report = JSON.parse(done.result!.text!) as { wrapCode: number; wrapErr: string; pauseCode: number; pauseErr: string };
  assert.notEqual(report.wrapCode, 0, report.wrapErr);
  assert.match(report.wrapErr, /DAEMON-403/);
  assert.notEqual(report.pauseCode, 0, report.pauseErr);
  assert.match(report.pauseErr, /DAEMON-403/);
  assert.equal(hits, 0);
});
