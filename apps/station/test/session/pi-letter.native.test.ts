// carries: packages/session/index.ts packages/session/src/adapters/pi.ts packages/session/src/pi-extensions/*
// A letter to a busy step with a real Pi (real-pi.ts).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createPiAdapter, sessions } from '@polyforge/session/service';
import { later } from '../../../../test/fixtures/teardown.ts';
import { owner } from '../../src/services.ts';
import { claude } from './adapters.ts';
import { piHome, pis, processEnv, real, textOf, toolsOf, until, type Wire } from './real-pi.ts';

const letter = 'LETTER: the review is back';

test('a letter to a busy Pi step leaves its running command alone and is in the next model call, once', {
  skip: !real, timeout: 60_000,
}, async t => {
  const commands = ['touch started; while [ ! -e release ]; do sleep 0.1; done; echo first-finished', 'echo second-finished'];
  const { agentDir, cwd, stateDir: state, requests, env } = await piHome(t, (_request, { n, say, call }) => {
    if (commands[n]) call('bash', { command: commands[n] });
    else say('all done');
  });
  processEnv(t, env);
  // A step takes the account's models and credentials, not its defaults, so its model is named below.
  const service = sessions({ state, workspace: cwd, adapters: { pi: createPiAdapter(() => pis[0].bin), claude } });
  const { id } = await service.start(owner, { harness: 'pi', cwd, requested: { model: { provider: 'fixture', id: 'station-fixture' } },
    profile: { kind: 'step', capsuleDir: cwd, stepAgent: { harnessRoot: state, operatorAgentDir: agentDir }, access: { files: 'workspace', network: 'open' }, env: { PF_STEP: 'build' } } });
  later(t, () => service.stop(owner, { id }));
  const ends: Wire[] = [];
  let settled = false;
  service.subscribe(owner, { id }, event => {
    if (event.type === 'tool_execution_end') ends.push(event);
    if (event.type === 'prompt_done') settled = true;
  });
  await service.deliver(owner, { id, text: 'do the work' });
  await until(() => existsSync(join(cwd, 'started')) || undefined, 'the first command');
  assert.ok(toolsOf(requests[0]!).includes('Agent'), 'the host extension is loaded');

  assert.equal(await service.deliver(owner, { id, text: letter }), 'queued');
  // Long enough for an interruption to show: the command holds until it is released.
  await delay(1_000);
  assert.equal(requests.length, 1);
  assert.equal(ends.length, 0);
  await writeFile(join(cwd, 'release'), '');
  await until(() => settled || undefined, 'the end of the run');

  const next = requests[1]!.messages as Wire[];
  assert.deepEqual(next.slice(-3).map(message => message.role), ['assistant', 'tool', 'user']);
  assert.equal(textOf(next.at(-2)).trim(), 'first-finished');
  assert.equal(textOf(next.at(-1)), letter);
  assert.equal(requests.length, 3);
  const last = requests[2]!.messages as Wire[];
  assert.equal(textOf(last.at(-1)).trim(), 'second-finished');
  assert.equal(last.filter(message => textOf(message).includes(letter)).length, 1);
  assert.deepEqual(ends.map(event => event.isError), [false, false]);
  const rows = service.history(owner, { id }).rows;
  assert.equal(rows.filter(row => row.kind === 'message' && row.message.text === letter).length, 1);
});
