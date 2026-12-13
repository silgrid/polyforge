// cellconfig.test.ts: a named Cell's assembled configuration runs on the default Cell's model credentials whatever
// its file says about them — no [model] table, or an older release's [model] source of any kind, leaves the
// execution plane open and the operator agent dir the Host's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { hubConfig, type HubBase, type HubBuildInput } from '../../src/engine/cellconfig.ts';
import { HubEngine, type HostServices } from '../../src/engine/cell.ts';
import { heartbeatRequest, profileInfo } from '../../src/cells/index.ts';
import { configOf, tempDir, testHubContext } from '../cells/harness.ts';

const T = { timeout: 30_000 };

function baseOf(agentDir: string): HubBase {
  return {
    displayName: 'beta', socketPath: '/tmp/none.sock', flagPinned: new Set(), workflowsDir: '', piBin: '',
    operatorAgentDir: agentDir, operatorAgentDirExplicit: true, python: '', containerEngine: '', maxConcurrent: 2, recallTopK: 0,
    heartbeatEveryMs: 60_000, launcher: '', envWarnings: [],
    supervision: { silenceWindowMs: 0, toolWindowMs: 0, stepTimeoutMs: 0, stallWindowMs: 0, modelErrorGraceMs: 0, revalidateEveryMs: 0 },
  };
}

test('connection readiness follows recovery; activity and client identity stay on the routed hub', T, async t => {
  const root = tempDir(t);
  const file = configOf('server = "http://hub.test:1"\napi_key = "test-key"\n');
  const { core, rt } = testHubContext({ dataDir: root, file });
  const host: HostServices = {
    ports(profile) { assert.equal(profile, 'beta'); return core.ports; },
    hubTransport: { async send() { throw new Error('offline'); } },
    hubTargets: () => [{ profile: 'other', server: 'http://other.test' }],
    defaultLive: () => null, crossHubConflict: () => '', reinstallHub() {},
    now: () => new Date(), log() {}, loadFile: () => file, env: {},
  };
  const cfg = await hubConfig({ ...baseOf(root), heartbeatEveryMs: 0 }, {
    profile: 'beta', file, hostRoot: root, configPath: join(root, 'cli-beta.toml'), harnessRoot: '', gitRemoteBase: '',
    flagServer: '', flagAPIKey: '', flagMachineID: '', flagClaudeBin: '', flagStepTimeout: false, flagStallWindow: false, flagHeartbeat: false,
  });
  const c = await HubEngine.assemble(cfg, host);
  t.after(() => c.shutdown('test'));
  let recovered = false;
  await c.run(async () => {
    assert.equal(c.ready(), false);
    assert.ok(c.core.machineKey);
    rt.jobs.push({ workItem: 'held', project: 'p', state: 'running' });
    rt.running = 1;
    rt.pending = 2;
    recovered = true;
  });
  assert.ok(recovered && c.ready());
  assert.equal(c.core.ports.hub, c.hub);
  assert.equal(c.core.ports.serverHolder('http://other.test:80'), 'other');
  assert.deepEqual(heartbeatRequest(c.core, true).live_wi_ids, ['held']);
  const info = profileInfo(c.core, c.profile, cfg.configPath);
  assert.deepEqual([info.running, info.pending], [1, 2]);
  await c.shutdown('stop');
  await c.stopped;
  assert.equal(c.ready(), false);
  const retry = await HubEngine.assemble(cfg, host);
  await assert.rejects(retry.run(async () => { throw new Error('recovery failed'); }), /recovery failed/);
  assert.equal(retry.ready(), false);
  await retry.stopped;

  const started = Promise.withResolvers<AbortSignal>();
  const offline = await HubEngine.assemble({ ...cfg, heartbeatEveryMs: 60_000 }, {
    ...host,
    hubTransport: {
      async send({ signal }) {
        started.resolve(signal);
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('offline')), { once: true }));
      },
    },
  });
  await offline.run(async () => {});
  const active = await started.promise;
  const stopped = offline.shutdown('disconnect');
  assert.equal(active.aborted, true, 'shutdown cancels a heartbeat waiting for the disconnected hub');
  await stopped;
});

test('a named Cell runs on the default Cell\'s model credentials, with or without a retired [model] source', T, async (t) => {
  const root = tempDir(t, 'modelsrc-');
  const agentDir = join(root, 'operator-agent');
  const head = 'server = "http://hub-b.test:1"\napi_key = "kb"\n';
  for (const [name, tail] of [
    ['no [model] table', ''],
    ['shared-default', '\n[model]\nsource = "shared-default"\n'],
    ['a directory', `\n[model]\nsource = "${join(root, 'own-agent')}"\n`],
    ['a relative path', '\n[model]\nsource = "rel"\n'],
  ] as const) {
    const path = join(root, 'cli-beta.toml');
    const inp: HubBuildInput = {
      profile: 'beta', file: configOf(head + tail, path), hostRoot: join(root, 'data'), configPath: path, harnessRoot: '', gitRemoteBase: '',
      flagServer: '', flagAPIKey: '', flagMachineID: '', flagClaudeBin: '', flagStepTimeout: false, flagStallWindow: false, flagHeartbeat: false,
    };
    const c = await hubConfig(baseOf(agentDir), inp);
    assert.deepEqual([c.executionDisabled, c.operatorAgentDir, c.operatorAgentDirExplicit], ['', agentDir, true], name);
  }
});
