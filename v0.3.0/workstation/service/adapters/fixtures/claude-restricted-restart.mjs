import assert from 'node:assert/strict';
import { claude } from './claude-adapter.ts';

const [id, cwd, stateDir, model] = process.argv.slice(2);
const { promise: done, resolve: settled, reject: promptFailed } = Promise.withResolvers();
const { promise: exited, resolve: onExit } = Promise.withResolvers();
const runtime = await claude.start({
  id, cwd, stateDir, permissionProfile: 'workspace', requested: { model: { id: model } },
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
  assert.equal(runtime.permissionProfile(), undefined);
  await runtime.prompt('HISTORY_WORKSPACE_RESTART');
  await done;
  assert.equal(runtime.permissionProfile(), 'workspace');
} finally {
  runtime.close();
  assert.equal(await exited, undefined);
}
