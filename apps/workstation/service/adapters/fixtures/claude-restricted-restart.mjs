import assert from 'node:assert/strict';
import { presets } from '@polyforge/harness/access';
import { claude } from './claude-adapter.ts';

const [id, cwd, stateDir, model] = process.argv.slice(2);
const { promise: done, resolve: settled, reject: promptFailed } = Promise.withResolvers();
const { promise: exited, resolve: onExit } = Promise.withResolvers();
const runtime = await claude.start({
  id, cwd, stateDir, access: presets.workspace, requested: { model: { id: model } },
  onEvent(event) {
    if (event.type === 'prompt_error') promptFailed(new Error(String(event.errorMessage)));
    if (event.type === 'agent_settled') settled();
  },
  onExit(error) {
    if (error) promptFailed(error);
    onExit(error);
  },
});
try {
  assert.equal(runtime.access(), undefined);
  await runtime.prompt('HISTORY_WORKSPACE_RESTART');
  await done;
  assert.equal(runtime.access(), presets.workspace);
} finally {
  runtime.close();
  assert.equal(await exited, undefined);
}
