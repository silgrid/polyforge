import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';

export function stationRuntime(startStation) {
  if (Object.keys(networkInterfaces()).some(name => name !== 'lo')) throw Error('Use tools/netns-run.sh');
  const bin = mkdtempSync(join(tmpdir(), 'scenario-bin-'));
  const aihub = join(bin, 'aihub');
  const fakepi = join(bin, 'fakepi');
  const runner = join(bin, 'client');
  function close() { rmSync(bin, { recursive: true, force: true }); }
  try {
    for (const [file, pkg] of [[aihub, './cmd/aihub'], [fakepi, './test/fakepi'], [runner, './conformance/go/aihubcall/runner']]) {
      execFileSync('go', ['build', '-o', file, pkg], { env: { ...process.env, GOWORK: 'off', GOPROXY: 'off' } });
    }
  } catch (error) { close(); throw error; }

  async function run({ setup, repo, env, hub, tickets, client, events, path, world }) {
    if (!startStation) throw Error('Isolated station/session assembly unavailable; replay not executed');
    const station = await startStation({
      workspace: setup.workspace, root: setup.root, repo, env, hub, fakepi, dispatch: setup.dispatch,
      forge: setup.forge, lane: setup.lane, tickets, client, events, path, user: setup.user, redOn: setup.redOn,
    });
    try {
      const responses = await station.run({ answer: world.answer, interrupt: world.interrupt });
      if (!Number.isInteger(responses) || responses < 1) throw Error('No butler response');
    } finally { await station.stop(); }
  }
  return { aihub, fakepi, runner, run, close };
}
