// carries: packages/session/src/pi-extensions.ts, packages/session/src/pi-extensions/subagents/settings.ts
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPiExtensions } from '../src/pi-extensions.ts';

test('a native Pi start leaves the subagents extension out while it is turned off; the self-check is unchanged', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-subagents-launch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // A stand-in Pi that passes the self-check: both handshakes, then the get_state answer.
  const extensions = join(root, 'pi-extensions');
  for (const id of ['bg-tasks', 'subagents']) {
    await mkdir(join(extensions, id), { recursive: true });
    await writeFile(join(extensions, id, 'index.ts'), '');
  }
  const pi = join(root, 'pi');
  await writeFile(pi, `#!/usr/bin/env node
const hello = (id, tools) => console.log(JSON.stringify({ type: 'extension_ui_request', method: 'notify', message: JSON.stringify({ polyforgeExtension: id, protocol: 2, version: '2.0.0', tools }) }));
hello('bg-tasks', ['bg_run', 'bg_status', 'bg_output', 'bg_stop']);
hello('subagents', ['Agent', 'steer_subagent', 'get_subagent_result']);
process.stdin.once('data', () => { console.log(JSON.stringify({ type: 'response', id: 'polyforge-extension-check' })); process.stdin.on('end', () => process.exit(0)); });
`);
  await chmod(pi, 0o700);
  let off: string[] = [];
  const service = createPiExtensions({ root: extensions, disabled: () => off });
  const all = await service.launch(pi);
  assert.deepEqual(all?.tools, ['bg_run', 'bg_status', 'bg_output', 'bg_stop', 'Agent', 'steer_subagent', 'get_subagent_result']);
  assert.equal(all?.args.length, 4);
  off = ['subagents'];
  const without = await service.launch(pi);
  assert.deepEqual(without?.tools, ['bg_run', 'bg_status', 'bg_output', 'bg_stop']);
  assert.deepEqual(without?.args, all!.args.slice(0, 2));
  assert.match(without!.args[1], /\/bg-tasks\/index\.ts$/);
  assert.deepEqual(await service.status(pi), { state: 'enabled' });
});
