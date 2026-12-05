// The AIHub client's workflow-registry methods (polyforge#286 dev.31
// REG-HUB): each puts the route's method, request URI and body on the wire
// (internal/aihub/server/server.go routes(), api/workflows.go), decodes the
// typed answer, hands the archive's bytes through untouched, and an AIHub
// without the registry (the router's plain-text 404) reads as
// registryAbsent. The archive vector is the one the Go store test pins
// (internal/aihub/core/workflows_test.go), so both sides read one format.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AihubClient, AihubError, registryAbsent, encodeWorkflowArchive, workflowArchiveHash, type HubExchange, type HubTransport } from '../src/aihub/index.ts';

interface Sent {
  method: string;
  uri: string;
  body: unknown;
}

/** A transport that records each exchange and answers the queued replies in order. */
function fake(replies: { status: number; body: string | Buffer; type?: string }[]): { t: HubTransport; sent: Sent[] } {
  const sent: Sent[] = [];
  const t: HubTransport = {
    async send(x: HubExchange) {
      sent.push({ method: x.method, uri: x.requestURI, body: x.body ? JSON.parse(x.body.toString('utf8')) : null });
      const r = replies.shift()!;
      return { status: r.status, headers: { 'content-type': [r.type ?? 'application/json'] }, body: Buffer.isBuffer(r.body) ? r.body : Buffer.from(r.body) };
    },
  };
  return { t, sent };
}

const files = [
  { path: 'workflow.yaml', bytes: Buffer.from('contract: 1\n') },
  { path: 'steps/build.md', bytes: Buffer.from('# build\n') },
];

test('the shared archive vector: the bytes and the hash the Go store pins', { timeout: 10_000 }, () => {
  const a = encodeWorkflowArchive(files);
  assert.equal(a.toString('latin1'), '14:steps/build.md\x008:# build\n13:workflow.yaml\x0012:contract: 1\n');
  assert.equal(workflowArchiveHash(a), 'sha256:c46d2df01a4d1a79732ddc7023319f9934c767c6b2ab90693e39227f8940a44f');
});

test('every registry method: method, request URI and body on the wire; the typed answer', { timeout: 10_000 }, async () => {
  const version = '{"name":"demo","version":2,"content_hash":"sha256:ab","contract":1,"size":20,"published_at":"t","files":[{"path":"workflow.yaml","size":12,"sha256":"cd"}]}';
  const workflow = '{"name":"demo","publisher_user_id":"usr_a","derived_from":null,"status":"active","scope":"project","project_id":"prj_1","project":"alpha","created_at":"t","latest_version":2}';
  const install = '{"project_id":"prj_1","name":"demo","version":2,"content_hash":"sha256:ab","installed_by":"usr_a","installed_at":"t","status":"active","latest_version":2}';
  const archive = encodeWorkflowArchive(files);
  const { t, sent } = fake([
    { status: 200, body: `{"workflows":[${workflow}]}` },
    { status: 200, body: `{"workflows":[]}` },
    { status: 200, body: workflow },
    { status: 200, body: version },
    { status: 200, body: archive, type: 'application/octet-stream' },
    { status: 201, body: version },
    { status: 200, body: workflow },
    { status: 200, body: workflow },
    { status: 200, body: `{"installs":[${install}]}` },
    { status: 200, body: `{"install":${install},"repinned":["wi_1"]}` },
    { status: 200, body: install },
    { status: 200, body: '{"id":"wi_1","lane_pin":{"source":"public","name":"demo","version":2,"hash":"sha256:ab"}}' },
  ]);
  const c = new AihubClient('http://hub.invalid', 'k', { transport: t });

  assert.equal((await c.workflowCatalog()).workflows?.[0]?.name, 'demo');
  await c.workflowCatalog(true);
  assert.equal((await c.getWorkflow('demo')).latest_version, 2);
  assert.equal((await c.getWorkflowVersion('demo', 2)).files?.[0]?.path, 'workflow.yaml');
  assert.deepEqual(await c.workflowArchive(workflowArchiveHash(archive)), archive);
  const req = { base: 0, scope: 'project', project: 'alpha', contract: 1, built_against: 'v0.3.0-dev.31', content_hash: workflowArchiveHash(archive), policy_summary: { steps: {} }, archive };
  assert.equal((await c.publishWorkflow('demo', req)).version, 2);
  await c.deleteWorkflow('demo');
  assert.equal((await c.widenWorkflow('demo')).scope, 'project');
  assert.equal((await c.projectWorkflows('alpha')).installs?.length, 1);
  assert.deepEqual((await c.installWorkflow('alpha', 'demo', { version: 2, repin_unclaimed: true })).repinned, ['wi_1']);
  await c.uninstallWorkflow('alpha', 'demo');
  assert.equal((await c.repinWorkItem('alpha#3', { version: 2 })).lane_pin?.version, 2);

  const hex = workflowArchiveHash(archive).slice('sha256:'.length);
  assert.deepEqual(sent.map((s) => `${s.method} ${s.uri}`), [
    'GET /api/v1/workflows',
    'GET /api/v1/workflows?include_deleted=1',
    'GET /api/v1/workflows/demo',
    'GET /api/v1/workflows/demo/versions/2',
    `GET /api/v1/workflow-archives/${hex}`,
    'POST /api/v1/workflows/demo/versions',
    'DELETE /api/v1/workflows/demo',
    'POST /api/v1/workflows/demo/widen',
    'GET /api/v1/projects/alpha/workflows',
    'PUT /api/v1/projects/alpha/workflows/demo',
    'DELETE /api/v1/projects/alpha/workflows/demo',
    'POST /api/v1/work-items/alpha%233/repin',
  ]);
  assert.deepEqual(sent[5]!.body, {
    base: 0, scope: 'project', project: 'alpha', contract: 1, built_against: 'v0.3.0-dev.31', content_hash: workflowArchiveHash(archive),
    policy_summary: { steps: {} }, archive: archive.toString('base64'),
  });
  assert.deepEqual(sent[7]!.body, {});
  assert.deepEqual(sent[9]!.body, { version: 2, repin_unclaimed: true });
  assert.deepEqual(sent[11]!.body, { version: 2 });
});

test('an AIHub without the registry: the plain-text 404 is registryAbsent, a typed CORE-404 is not', { timeout: 10_000 }, async () => {
  const { t } = fake([
    { status: 404, body: '404 page not found\n', type: 'text/plain; charset=utf-8' },
    { status: 404, body: '{"code":"CORE-404","detail":"workflow \\"demo\\""}' },
  ]);
  const c = new AihubClient('http://hub.invalid', 'k', { transport: t });
  await assert.rejects(c.workflowCatalog(), (e: unknown) => e instanceof AihubError && registryAbsent(e));
  await assert.rejects(c.getWorkflow('demo'), (e: unknown) => e instanceof AihubError && e.code === 'CORE-404' && !registryAbsent(e));
});
