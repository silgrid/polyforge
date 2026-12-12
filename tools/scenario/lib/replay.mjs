import { fork } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRepo } from './repo.mjs';
import { startHub } from './hub.mjs';
import { localForge } from './forge.mjs';
import { inspectRun, rows } from './inspect.mjs';

export function prepare(world, fixture) {
  const root = join(fixture.env.HOME, 'capsules');
  const plans = join(fixture.env.HOME, 'plans');
  mkdirSync(root);
  mkdirSync(plans);
  if (world.lane !== 'develop') {
    cpSync(join(import.meta.dirname, '../lanes', world.lane),
      join(fixture.env.HOME, '.polyforge/workflows', world.lane), { recursive: true });
  }
  const tickets = Array.from({ length: world.tickets ?? 1 }, (_, i) => `W${i + 1}`);
  for (const wi of tickets) writeFileSync(join(plans, `${wi}.json`), JSON.stringify(world.plan));
  function dispatch(wi, step) {
    const file = join(root, wi, 'logs/fakepi.jsonl');
    const n = 1 + rows(file).filter(e => e.type === 'by_step' && e.step === step).length;
    if (world.redOn?.[step]) fixture.setRed(world.redOn[step].includes(n));
    return { FAKEPI_PLANS: plans, PF_WI_ID: wi, FAKEPI_STEP: step, FAKEPI_STEP_N: String(n) };
  }
  return { root, tickets, dispatch, lane: world.lane, workspace: fixture.env.HOME, forge: localForge(fixture) };
}

export function observe(tools, guard, tickets, events) {
  return async (principal, path, input, signal) => {
    const result = await tools.call(principal, path, input, signal);
    if (path === '/run/check') {
      const { wi, step } = input;
      const seq = guard.get(wi).seq;
      tickets[wi].checks.push({ seq, step, rows: result });
      events.push({ kind: 'check', wi, step, seq });
    }
    return result;
  };
}

export function assemble(setup, services, tickets, events) {
  const { root, workspace, forge, dispatch } = setup;
  const { scenarioTools, options, workflow, factory, version } = services;
  const { lanes } = workflow({ workspace, factory, version });
  const tools = scenarioTools({
    ...options, root, forge, snapshot: lanes.snapshot,
    dispatch(wi, step, round, hub) {
      const issued = options.dispatch(wi, step, round, hub);
      return { ...issued, env: { ...issued.env, ...dispatch(wi, step) } };
    },
  });
  const call = observe(tools, options.guard, tickets, events);
  return { tools, call };
}

export async function interrupt(worker, { env, root, point, header }, events) {
  const child = fork(worker, [root, point, JSON.stringify(header)], {
    env, cwd: env.HOME, execArgv: ['--conditions=source'], timeout: 15000,
  });
  const closed = once(child, 'exit');
  const ready = await Promise.race([once(child, 'message'), closed]);
  const [message] = ready;
  if (message?.point !== point || !child.kill('SIGKILL')) {
    child.kill();
    await closed;
    throw Error(`child did not reach ${point}`);
  }
  const [, signal] = await closed;
  if (signal !== 'SIGKILL') throw Error(`unexpected shutdown at ${point}`);
  events.push({ point, seq: message.seq, signal });
}

export async function replay({ world, check }, n, path, runtime) {
  if (!runtime) throw Error('No approved real butler assembly; replay not executed');
  const fixture = createRepo();
  const events = [];
  try {
    const setup = prepare(world, fixture);
    const hub = await startHub(runtime.aihub);
    try {
      const tickets = Object.fromEntries(setup.tickets.map(wi => [wi, {
        dir: join(setup.root, wi), checks: [], messages: [], comments: [],
      }]));
      const connect = services => assemble(setup, services, tickets, events);
      await runtime.run({ ...setup, repo: fixture.repo, env: fixture.env, hub, connect, events, tickets,
        answer: world.answer, interrupt: world.interrupt, path });
      const artifacts = inspectRun(fixture.repo, tickets, events);
      writeFileSync(join(path, 'items.json'), JSON.stringify(artifacts.items, null, 2));
      await (await import(check)).default(artifacts);
    } finally {
      await hub.stop();
    }
  } finally {
    fixture.remove();
    writeFileSync(join(path, 'events.json'), JSON.stringify(events, null, 2));
  }
}
