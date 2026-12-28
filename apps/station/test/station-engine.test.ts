// carries: apps/station/src/src.ts apps/station/src/assemble.ts
// The station as the launcher starts it: one process — the pages and the engine — with E6's
// launch flags. Its socket answers GET /status (with the harness facts the station probes), its pages read pf in process over that engine (the Cell registry, the
// Host file, the lanes, the version), and SIGTERM drains it to exit 0 with the socket gone.
import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { test } from 'node:test';
import { stationProcess, workflows } from './station-process.ts';

const T = { timeout: 90_000 };

test('the station starts its engine in process: the socket answers, the pages read pf over it, SIGTERM ends it 0', T, async t => {
  const { child, exited, said, sock, until, socketGet, signIn } = await stationProcess(t,
    () => `[hub.default]\nserver = "http://127.0.0.1:9"\nuser_id = "usr_owner"\n\n[host]\ndefault_models = ["pi:fixture/strong"]\n`,
    ['--server', 'http://127.0.0.1:9', '--api-key', 'k-f1', '--machine-id', 'm-f1']);

  // The engine serves its socket and the pages their port.
  const status = await until(() => socketGet('/status').catch(() => undefined));
  assert.equal(status.status, 200, status.body);
  const facts = JSON.parse(status.body);
  assert.equal(facts.machine_id, 'm-f1');
  assert.equal(facts.workflows_dir, workflows);
  // The engine answers each Cell's harness facts from the station's own probes (harnesses.ts statuses, F3).
  const withHarnesses = await socketGet('/status?harnesses=1');
  assert.equal(withHarnesses.status, 200, withHarnesses.body);
  const harnesses = JSON.parse(withHarnesses.body).harnesses;
  assert.ok(harnesses?.pi && harnesses?.claude, withHarnesses.body);
  assert.equal(harnesses.claude.found, false, 'the configured /nonexistent/claude is reported as not found');
  await until(() => said().includes('Workstation listening') || undefined, 30_000);

  // The settings page reads pf in this process over that engine: the registry (GET /profiles), the Host file, the
  // lanes (the engine's workflows dir) and the version.
  const settings = (await (await signIn())('/api/settings')).body;
  assert.equal(settings.version, 'dev', JSON.stringify(settings.failures ?? settings.issues));
  assert.deepEqual(settings.cells?.map((cell: { id: string }) => cell.id), ['default'], JSON.stringify(settings.failures ?? settings.issues));
  assert.deepEqual(settings.tiers?.find((tier: { id: string }) => tier.id === 'default')?.candidates, ['pi:fixture/strong']);
  assert.equal(settings.failures, undefined, JSON.stringify(settings.failures));

  child.kill('SIGTERM');
  assert.equal(await exited, 0, said());
  await assert.rejects(stat(sock), 'the socket is gone after the shutdown');
});
