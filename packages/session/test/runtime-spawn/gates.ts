import { createAntigravityAdapter, createClaudeAdapter, createPiAdapter, sessions, type Adapter, type Harness, type StepAccess } from '@polyforge/session/service';
import { TokenRegistry } from '@polyforge/identity';
import { scanEnvMarker } from '../../src/runtime/proc/cleanup.ts';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { mkdirp, tempDir, until } from './helpers.ts';

export interface GateCapsule {
  dir: string;
  wi: string;
  plans: string;
}

/** A capsule for fakepi: runtime-state/, session/, and the plan <plans>/<wi>.json. */
export async function gateCapsule(t: TestContext, wi: string, plan: object = { actions: [] }): Promise<GateCapsule> {
  const root = await tempDir(t, 'D1c-gate-');
  const dir = await mkdirp(join(root, 'capsules', 'polyforge-286'));
  await mkdirp(join(dir, 'runtime-state'));
  await mkdirp(join(dir, 'session'));
  const plans = await mkdirp(join(root, 'plans'));
  await writeFile(join(plans, `${wi}.json`), JSON.stringify(plan));
  return { dir, wi, plans };
}

/** Every regular file under root (symlinks not followed) whose bytes contain needle. */
export async function filesContaining(root: string, needle: string): Promise<string[]> {
  const hits: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && (await readFile(p).catch(() => Buffer.alloc(0))).includes(needle)) hits.push(p);
    }
  };
  await walk(root);
  return hits;
}

export const principal = { kind: 'butler' };
export async function launchStep(dir: string, wi: string, state: string, daemon: string, harness: Harness = 'pi',
  secrets: string[] = [], access?: StepAccess, record?: (line: string) => void, binary?: string) {
  // No journal names the step — the pid is found the way the reap finds the process, by the markers
  // its environ carries. A previous step of the same WI may still be dying: only a pid NOT marked before this
  // launch is this derivation's.
  const before = new Set(await scanEnvMarker(wi, daemon));
  const select = () => binary ?? join(import.meta.dirname, '../fixtures/session-script.mjs');
  const adapters: Record<Harness, Adapter> = { pi: createPiAdapter(select), claude: createClaudeAdapter(select, state),
    antigravity: createAntigravityAdapter(select, state) };
  const adapter = adapters[harness];
  const tokens = new TokenRegistry();
  const token = tokens.mint({ kind: 'step', wi, step: 'build', spawnN: 1, round: 1, cell: 'default' });
  const exit = Promise.withResolvers<Error | undefined>();
  const svc = sessions({ state, workspace: dir, adapters, stepAdapters: { [harness]: {
    ...adapter, start: (input: import('@polyforge/session/service').RuntimeInput) => adapter.start({ ...input,
      onRecord(line) { record?.(line); input.onRecord?.(line); },
      onExit(error) { input.onExit(error); tokens.revokeDispatch(wi, 'build', 1); exit.resolve(error); },
    }),
  } } });
  const { id } = await svc.start(principal, { harness, cwd: dir, profile: { kind: 'step', capsuleDir: dir, secrets, access,
    env: { PF_STEP_TOKEN: token, PF_STEP: 'build', PF_ROUND: '1', PF_CAPSULE: dir, PF_WI_ID: wi, PF_DAEMON_ID: daemon, PF_DAEMON_SOCKET: join(state, 'daemon.sock') },
  } });
  try {
    const input = { id, text: 'begin the step' };
    if (daemon === 'm-g3' && harness === 'claude') {
      const started = Promise.withResolvers<void>();
      const unsubscribe = svc.subscribe(principal, input, event => {
        if (event.type === 'tool_execution_start') started.resolve();
      });
      try {
        await svc.deliver(principal, input);
        await Promise.race([started.promise, exit.promise.then(() => { throw new Error('Claude exited before tool start'); })]);
      } finally { unsubscribe(); }
    } else await svc.turn(principal, input);
  }
  catch (error) { svc.stop(principal, { id }); throw error; }
  let pid = 0;
  await until('the step process appeared', async () => {
    pid = (await scanEnvMarker(wi, daemon)).find((p) => !before.has(p)) ?? 0;
    return pid > 0;
  });
  return { id, pid, svc, tokens, exit: exit.promise, stop: () => svc.stop(principal, { id }) };
}
