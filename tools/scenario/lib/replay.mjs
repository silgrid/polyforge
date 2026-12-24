import { fork } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRepo } from './repo.mjs';
import { startHub } from './hub.mjs';
import { ticketClient } from './tickets.mjs';
import { localForge } from './forge.mjs';
import { inspectRun, rows } from './inspect.mjs';

export function prepare(world, fixture) {
  const root = join(fixture.env.HOME, 'capsules');
  const plans = join(fixture.env.HOME, 'plans');
  mkdirSync(root, { recursive: true });
  mkdirSync(plans, { recursive: true });
  if (world.lane !== 'develop') {
    cpSync(join(import.meta.dirname, '../lanes', world.lane),
      join(fixture.env.HOME, 'custom-workflows', world.lane), { recursive: true });
  }
  const tickets = Array.from({ length: world.tickets ?? 1 }, (_, i) => `W${i + 1}`);
  for (const wi of tickets) writeFileSync(join(plans, `${wi}.json`), JSON.stringify(world.plan));
  return { root, tickets, dispatch: dispatcher(root, plans, fixture.setRed, world.redOn),
    plans, redOn: world.redOn, lane: world.lane, workspace: fixture.env.HOME, forge: localForge(fixture) };
}

export function dispatcher(root, plans, setRed, redOn) {
  return function dispatch(wi, step) {
    const file = join(root, wi, 'logs/fakepi.jsonl');
    const n = 1 + rows(file).filter(e => e.type === 'by_step' && e.step === step).length;
    setRed(redOn?.[step]?.includes(n) ?? false);
    return { FAKEPI_PLANS: plans, PF_WI_ID: wi, FAKEPI_STEP: step, FAKEPI_STEP_N: String(n) };
  };
}

function observe(mounted, guard, tickets, events) {
  return async (principal, path, input, signal) => {
    const result = await mounted.call(principal, `socket POST ${path}`, { body: input, signal });
    if (path === '/run/check') {
      const { wi, step } = input;
      const seq = guard.get(wi).seq;
      tickets[wi].checks.push({ seq, step, rows: result });
      events.push({ kind: 'check', wi, step, seq });
    }
    return result;
  };
}

export async function assemble(setup, services, tickets, events) {
  const { scenario } = await import('../../../apps/station/src/faces/scenario.ts');
  const { toolOps } = await import('../../../packages/contract/src/ops/tools.ts');
  const { root, workspace, forge, dispatch } = setup;
  const { scenarioTools, options, workflow, factory } = services;
  const { lanes, handbook } = workflow({ factory, custom: join(workspace, 'custom-workflows') });
  const tools = scenarioTools({
    ...options, root, forge, snapshot: lanes.snapshot,
    dispatch(wi, step, round, hub) {
      const issued = options.dispatch(wi, step, round, hub);
      return { ...issued, env: { ...issued.env, ...dispatch(wi, step) } };
    },
  });
  const mounted = scenario({ bus: services.bus, mailbox: services.mailbox, tools, toolOps });
  const call = observe(mounted, options.guard, tickets, events);
  return { tools, call, handbook };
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
  const fixture = createRepo();
  const events = [];
  try {
    const setup = prepare(world, fixture);
    const hub = await startHub(runtime.aihub);
    try {
      const tickets = Object.fromEntries(setup.tickets.map(wi => [wi, {
        dir: join(setup.root, wi), checks: [], messages: [], comments: [],
      }]));
      const client = ticketClient(hub, runtime.runner, tickets);
      setup.user = client.project(fixture.repo);
      for (const wi of setup.tickets) client.create(wi, setup.lane);
      await runtime.run({ setup, hub, client, repo: fixture.repo, env: fixture.env, events, tickets, world, path });
      for (const wi of setup.tickets) {
        const item = JSON.parse(await client.getWorkItemRaw(wi));
        tickets[wi].comments = item.comments;
        tickets[wi].followups = await client.followups('scenario', item.id);
      }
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
