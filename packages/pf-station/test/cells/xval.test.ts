// xval (polyforge#286 dev.29 E5, gate G4): the Cell face's state-dir files, texts and the exclusive create body,
// Go against TS. conformance/go/e5xval/daemon_e5xval_test.go is overlaid into internal/polyforge/daemon and run once
// (GOWORK=off go test -tags e5xval -overlay); every Go value comes from the daemon's own unexported writers,
// readers and refusals. Both sides write the same inputs; the files must be byte-identical and each side must read
// the other's back. verify-key's refusals are compared against a key-to-user hub (the red-green slice of the brief).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { asPfError } from '@polyforge/pf-core/errors';
import {
  ChosenRoleFile,
  DaemonIDFile,
  EffectiveFile,
  IdentityFile,
  MachineKeyFile,
  exclusiveCreate,
  identityMismatch,
  loadOrCreateMachineKey,
  readChosenRole,
  readEffective,
  readIdentity,
  resolveDaemonID,
  setMachineKey,
  verifyCandidateKey,
  writeEffective,
  writeIdentity,
} from '../../src/cells/index.ts';
import { keyUserHub, realHub, tempDir, testCell, writeLane } from './harness.ts';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const goSkip = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0 ? '' : 'go is not on PATH: the Go side cannot be built';
const T = { timeout: 600_000, skip: goSkip || undefined };

const identities = [
  { server: 'http://a.test:8420', user: '' },
  { server: 'https://b.test:443', user: 'usr_<&>é' },
];
const effectives = [
  { api_key: 'k1', pending_api_key: '' },
  { api_key: 'k<&>"', pending_api_key: 'k2' },
];
const daemonIDs = [
  { stored: null, requested: 'm-host', explicit: false },
  { stored: 'm-a\n', requested: 'm-b', explicit: true },
  { stored: 'm-a\n', requested: 'm-b', explicit: false },
  { stored: '  \n', requested: '', explicit: false },
  { stored: null, requested: '', explicit: false },
];
const seed = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const machineKeys = [seed + '\n', 'zz\n', 'abcd', seed.toUpperCase()];
const chosenRoles = [null, '{"role":"interactive"}', '{"role":"boss"}', 'not json', '{"Role":"runner"}'];
const mismatches = [
  { profile: 'p1', recorded: 'http://a.test:80', server: 'http://A.test' },
  { profile: 'p1', recorded: 'http://a.test:80', server: 'http://b.test' },
  { profile: 'p2', recorded: '', server: 'http://x.test' },
];
const exclusiveCases = [
  { method: 'POST', path: '/api/v1/work-items', body: '{"project":"p","bundle_name":"gate","title":"a <b> & c","attrs":{ "z": [1, 2] , "a": null}}' },
  { method: 'POST', path: '/api/v1/work-items', body: '{"project":"p","bundle_name":"build"}' },
  { method: 'POST', path: '/api/v1/work-items', body: '{"project":"p","bundle_name":"gate","exclusive":false,"project":"p"}' },
  { method: 'POST', path: '/api/v1/work-items?x=1', body: '{"project":"p","bundle_name":"gate"}' },
  { method: 'GET', path: '/api/v1/work-items', body: '{"project":"p","bundle_name":"gate"}' },
  { method: 'POST', path: '/api/v1/work-items', body: '{"bundle_name":"gate"}' },
  { method: 'POST', path: '/api/v1/work-items', body: '{"project":7,"bundle_name":"gate"}' },
  { method: 'POST', path: '/api/v1/work-items', body: 'null' },
  { method: 'POST', path: '/api/v1/work-items', body: '[1]' },
  { method: 'POST', path: '/api/v1/work-items', body: '{"project":"p","bundle_name":"nope"}' },
];
const verifyKeys = ['k-new', 'k-other', 'k-unknown', '  '];

test('G4: the Cell state-dir files, refusal texts and the exclusive body are Go\'s byte for byte, both ways', T, async (t) => {
  const dir = tempDir(t);
  const at = (side: string, kind: string, i: number) => join(dir, side, `${kind}-${i}`);
  // TS writes first, so Go reads them in the same run
  for (const [i, id] of identities.entries()) await writeIdentity(at('ts', 'identity', i), id);
  for (const [i, e] of effectives.entries()) await writeEffective(at('ts', 'effective', i), { apiKey: e.api_key, pendingAPIKey: e.pending_api_key });
  const workflows = join(dir, 'workflows');
  writeLane(workflows, 'gate', 'exclusive: true\nsteps:\n  - { id: check }\n');
  writeLane(workflows, 'build', 'exclusive: false\nsteps:\n  - { id: work }\n');

  const req = {
    dir,
    identities,
    effectives,
    daemon_ids: daemonIDs,
    machine_keys: machineKeys,
    chosen_roles: chosenRoles,
    mismatches,
    exclusive: { workflows_dir: workflows, cases: exclusiveCases },
    verify_keys: verifyKeys,
  };
  const reqPath = join(dir, 'req.json');
  const outPath = join(dir, 'out.json');
  writeFileSync(reqPath, JSON.stringify(req));
  const overlay = join(dir, 'overlay.json');
  const placeholder = join(dir, 'index.html'); // webui's go:embed needs dist/ (untracked; A1 S10: an overlay placeholder)
  writeFileSync(placeholder, '<!doctype html>\n');
  writeFileSync(
    overlay,
    JSON.stringify({
      Replace: {
        [join(repoRoot, 'internal/polyforge/daemon/zz_e5xval_test.go')]: join(repoRoot, 'conformance/go/e5xval/daemon_e5xval_test.go'),
        [join(repoRoot, 'webui/dist/index.html')]: placeholder,
      },
    }),
  );
  const r = spawnSync('go', ['test', '-tags', 'e5xval', '-overlay', overlay, './internal/polyforge/daemon', '-run', '^TestE5Xval$', '-count=1', '-timeout', '9m'], {
    cwd: repoRoot,
    // the Go toolchain keeps HOME (its build and module caches); the config dir and the socket point into the temp dir
    env: { ...process.env, GOWORK: 'off', E5XVAL_REQ: reqPath, E5XVAL_OUT: outPath, XDG_CONFIG_HOME: join(dir, 'xdg'), PF_DAEMON_SOCKET: join(dir, 'pf.sock') },
    encoding: 'utf8',
    timeout: 580_000,
  });
  assert.equal(r.status, 0, `go test e5xval: ${r.stdout}\n${r.stderr}`);
  const out = JSON.parse(readFileSync(outPath, 'utf8'));

  // identity.json / effective-connection.json: same bytes; each side reads the other's
  for (const [i, id] of identities.entries()) {
    assert.deepEqual(readFileSync(join(at('ts', 'identity', i), IdentityFile)), readFileSync(join(at('go', 'identity', i), IdentityFile)), `identity ${i}`);
    assert.deepEqual(await readIdentity(at('go', 'identity', i)), id);
    assert.deepEqual(out.identity_reads[i], id.user === '' ? { server: id.server } : id);
  }
  for (const [i, e] of effectives.entries()) {
    assert.deepEqual(readFileSync(join(at('ts', 'effective', i), EffectiveFile)), readFileSync(join(at('go', 'effective', i), EffectiveFile)), `effective ${i}`);
    assert.deepEqual(await readEffective(at('go', 'effective', i)), { apiKey: e.api_key, pendingAPIKey: e.pending_api_key });
    assert.deepEqual(out.effective_reads[i], e);
  }
  // daemon-id: the same id or the same refusal; the recorded file the same bytes
  for (const [i, c] of daemonIDs.entries()) {
    const d = at('ts', 'daemonid', i);
    mkdirSync(d, { recursive: true });
    if (c.stored !== null) writeFileSync(join(d, DaemonIDFile), c.stored);
    let id = '';
    let err = '';
    try {
      id = await resolveDaemonID(d, c.requested, c.explicit);
    } catch (e) {
      err = (e as Error).message.replaceAll(d, '<dir>');
    }
    assert.deepEqual({ id, err }, out.daemon_ids[i], `daemon id ${i}`);
    if (err === '') assert.deepEqual(readFileSync(join(d, DaemonIDFile)), readFileSync(join(at('go', 'daemonid', i), DaemonIDFile)));
  }
  // machine-key: the same public half of a seed, the same corrupt refusal
  for (const [i, content] of machineKeys.entries()) {
    const d = at('ts', 'machinekey', i);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, MachineKeyFile), content);
    let pub = '';
    let err = '';
    try {
      pub = (await loadOrCreateMachineKey(d)).publicKeyB64;
    } catch (e) {
      err = (e as Error).message.replaceAll(d, '<dir>');
    }
    assert.deepEqual({ pub, err }, out.machine_keys[i], `machine key ${i}`);
  }
  // machine-role.json
  for (const [i, content] of chosenRoles.entries()) {
    const d = at('ts', 'role', i);
    mkdirSync(d, { recursive: true });
    if (content !== null) writeFileSync(join(d, ChosenRoleFile), content);
    assert.equal(await readChosenRole(d), out.chosen_roles[i], `chosen role ${i}`);
  }
  // identityMismatch's text
  for (const [i, m] of mismatches.entries()) {
    const d = at('ts', 'mismatch', i);
    if (m.recorded !== '') await writeIdentity(d, { server: m.recorded, user: '' });
    assert.equal((await identityMismatch(m.profile, d, m.server)).replaceAll(d, '<dir>'), out.mismatches[i], `mismatch ${i}`);
  }
  // the exclusive create's forwarded body
  const { core } = testCell({ dataDir: join(dir, 'cell'), workflowsDir: workflows });
  for (const [i, c] of exclusiveCases.entries()) {
    assert.equal(Buffer.from(exclusiveCreate(core, c.method, c.path, Buffer.from(c.body))).toString('utf8'), out.exclusive[i], `exclusive ${i}: ${c.body}`);
  }

  // verify-key (the brief's red-green slice): the code and the detail Go answers, against the same hub
  const hub = await keyUserHub(t, { 'k-old': 'usr_1', 'k-new': 'usr_1', 'k-other': 'usr_2' });
  const v = testCell({ dataDir: join(dir, 'verify'), server: hub, apiKey: 'k-old', newHub: realHub });
  await writeIdentity(v.core.dataDir, { server: hub, user: 'usr_1' });
  setMachineKey(v.core, await loadOrCreateMachineKey(v.core.dataDir)); // Go: <-td.ready (the machine key is loaded)
  for (const [i, key] of verifyKeys.entries()) {
    let row = { user: '', code: '', detail: '' };
    try {
      row.user = await verifyCandidateKey(v.core, key);
    } catch (e) {
      const pe = asPfError(e);
      row = { user: '', code: pe?.code ?? '', detail: pe?.detail ?? (e as Error).message };
    }
    assert.deepEqual(row, out.verify[i], `verify-key ${JSON.stringify(key)}`);
  }
});
