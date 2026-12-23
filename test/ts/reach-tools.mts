import assert from 'node:assert/strict';
import { toolCommand } from '@polyforge/pf/verbs/run';
import { toolOps, type Principal } from '@polyforge/contract';
import type { ScenarioPorts } from '../../apps/station/src/faces/scenario.ts';
import { assembleScenario } from '../../apps/station/src/assemble-scenario.ts';
import { commit, git, save, world } from '../../packages/execution/test/tools/world.ts';

/** Exercise each manager in a fresh run: deciding or wrapping changes the available next operations. */
export async function reachTools(ports: Required<Pick<ScenarioPorts, 'bus' | 'mailbox' | 'workflow'>>) {
  const results = new Map<string, { kind: Principal['kind']; path: string }>();
  const cleanup: (() => void)[] = [];
  const manager = async (kind: 'user' | 'butler') => {
    const attrs: Record<string, unknown> = {};
    const w = world({ after: fn => cleanup.push(fn) }, {
      format: 1, lane: 'sample', summary: 'Scenario reach', steps: [
        { id: 'work', run: 'session', brief: 'work.md' },
        { id: 'sync', run: 'tool:sync' }, { id: 'publish', run: 'tool:publish' }, { id: 'merge', run: 'tool:merge' },
      ],
    }, {
      project: async () => ({ branch: 'main', items: [], repos: [] }),
      async attrs(_, patch) { Object.assign(attrs, patch); }, workItem: async () => ({ attrs }),
      forge: {
        async inspect() { return {}; }, async publish() { return 'pr'; }, async merge({ head }) { return head; },
        async record() {}, async clean() {},
      },
    });
    const { tools, face } = assembleScenario(w.options, ports);
    const mounted = face.operations.filter(o => toolOps.includes(o));
    assert.deepEqual(mounted.map(o => o.path).sort(), tools.paths.toSorted());
    assert.deepEqual(tools.paths.toSorted(), toolOps.map(o => o.path).sort());
    const seen = new Set<string>();
    const principal = { kind, ...(kind === 'butler' ? { wi: w.wi } : {}) };
    async function cli(verb: 'run' | 'step', ...args: string[]) {
      const caller = verb === 'step' ? w.worker : principal;
      const result = await toolCommand([verb, ...args], async (path, body, signal) => {
        const value = await face.call(caller, `socket POST ${path}`, { body, signal });
        results.set(`${caller.kind} ${path}`, { kind: caller.kind, path });
        seen.add(path);
        return value;
      }, undefined, 'p');
      assert.equal(result.exit, 0, `${verb} ${args[0]}`);
    }
    const run = (sub: string, ...args: string[]) => cli('run', sub, w.wi, ...args);
    const start = (step: string, ...args: string[]) => toolCommand(['agent', 'start', '--role', 'step', w.wi, step, ...args],
      async (path, body, signal) => {
        const value = await face.call(principal, `socket POST ${path}`, { body, signal });
        results.set(`${kind} ${path}`, { kind, path });
        seen.add(path);
        return value;
      }, undefined, 'p');
    await run('start');
    await start('work');
    await run('stop');
    await start('work', '--resume');
    for (const row of mounted) {
      const key = `socket POST ${row.path}`;
      const isStep = row.path.startsWith('/step/');
      for (const principal of ['none', 'device', 'task', 'user', 'butler', 'step'] as const) {
        if (isStep ? principal === 'step' : principal === 'user' || principal === 'butler') continue;
        await assert.rejects(face.call({ ...w.worker, kind: principal }, key, { body: { wi: w.wi } }), { code: 'DAEMON-403' });
      }
      if (isStep) await assert.rejects(face.call({ ...w.worker, session: 'ended' }, key,
        { body: { session: w.worker.session, wi: w.wi } }), /Forbidden/);
    }
    git(w.repo, 'config', 'user.name', 'Fixture');
    git(w.repo, 'config', 'user.email', 'fixture@example.invalid');
    save(w.repo, 'two', 'second\n');
    const head = commit(w.repo);
    await cli('step', 'plan', '--tier', 'light');
    await cli('step', 'run', '--repo', 'r', '--label', 'fixture', '--', process.execPath, '-e', 'process.exit(0)');
    await cli('step', 'handoff', '--status', 'done', '--body', 'ready');
    await assert.rejects(face.call(w.worker, 'socket POST /step/plan'), /Forbidden/);
    await run('show');
    await run('evidence', '--head', head);
    await run('check', 'work');
    await run('sync');
    await run('publish');
    await run('merge');
    save(w.dir, 'artifacts/wrap.md', 'done');
    await run('wrap');
    assert.deepEqual(attrs.wrap_report, { summary: 'done', followups: [], encode_checks: [], conclusion: 'done' });
    await run('decide', '--done', '--why', 'landed', '--expect', `merge@${w.guard.get(w.wi).round}`);
    for (const sub of ['landings', 'known-red', 'release-object']) await cli('run', sub);
    assert.deepEqual([...seen].sort(), tools.paths.toSorted());
    return face;
  };
  try {
    const fixture = await manager('user');
    await manager('butler');
    const measured = new Map(fixture.operations.filter(o => toolOps.includes(o)).map(row => [row,
      [...results.values()].filter(r => r.path === row.path).map(r => r.kind === 'user' ? 'host' : r.kind)]));
    return { fixture, measured };
  } finally { for (const fn of cleanup) fn(); }
}
