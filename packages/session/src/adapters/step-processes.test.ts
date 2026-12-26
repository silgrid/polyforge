// carries: claude.ts pi.ts acp.ts packages/session/src/runtime/proc/procinfo_darwin.ts fixtures/claude.mjs fixtures/pi.mjs fixtures/acp.mjs
// On a Mac each adapter writes its step's processes down before it ends the harness: the command the harness left in a
// group of its own, whose environment macOS hides, is still found by the sweep.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { later } from '../../../../test/fixtures/teardown.ts';
import { cleanup } from '../runtime/proc/index.ts';
import { alive, onMac, readPid } from '../../test/runtime-proc/helpers.ts';
import { createAcpAdapter } from './acp.ts';
import { createClaudeAdapter } from './claude.ts';
import { createPiAdapter } from './pi.ts';

const adapters = {
  pi: createPiAdapter, claude: (select: () => string) => createClaudeAdapter(select, '/nonexistent-test-state'),
  acp: (select: () => string) => createAcpAdapter(select, { env: { S4_ACP_FIXTURE_LOG: `${select()}.log` } }),
};

for (const [name, create] of Object.entries(adapters)) {
  test(`${name}: a command left by a closed step is ended on a Mac`, { skip: process.platform !== 'linux', timeout: 30_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'pf-step-processes-'));
    later(t, () => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const { HOME } = process.env;
    process.env.HOME = join(root, 'home');
    later(t, () => { process.env.HOME = HOME; });
    const binary = join(root, `${name}.mjs`);
    const pidFile = join(root, 'command.pid');
    await writeFile(binary, `#!${process.execPath}
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const command = spawn('/bin/sleep', ['300'], { detached: true, stdio: 'ignore' });
command.unref();
writeFileSync(${JSON.stringify(pidFile)}, String(command.pid));
process.argv[1] = ${JSON.stringify(fileURLToPath(new URL(`./fixtures/${name}.mjs`, import.meta.url)))};
await import(process.argv[1]);
`, { mode: 0o700 });
    const cwd = join(root, 'work'), stateDir = join(root, 'state');
    await mkdir(cwd);
    await mkdir(stateDir);
    const env = { PF_WI_ID: 'wi', PF_DAEMON_ID: 'station', PF_STEP_TOKEN: randomUUID(), CLAUDE_FIXTURE_LOG: `${binary}.log` };
    const exit = Promise.withResolvers<void>();
    const runtime = await create(() => binary).start({ id: randomUUID(), cwd, stateDir, access: undefined, dispatch: { kind: 'step', env },
      onEvent() {}, onExit: () => exit.resolve() });
    const command = await readPid(pidFile);
    later(t, () => { try { process.kill(command, 'SIGKILL'); } catch { /* gone */ } });
    onMac(t);
    void runtime.close();
    await exit.promise;
    assert.equal(await alive(command), true);
    const { err } = await cleanup({ wiID: env.PF_WI_ID, daemonID: env.PF_DAEMON_ID, stepToken: env.PF_STEP_TOKEN }, 5_000);
    assert.equal(err, null);
    assert.equal(await alive(command), false);
  });
}
