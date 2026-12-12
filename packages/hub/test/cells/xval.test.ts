// xval (polyforge#286 dev.29 E5, gate G4): the Cell face's state-dir files, texts and the exclusive create body,
// TS against the dev.28 Go daemon, frozen. conformance/tables/e5-cell-xval-vectors.json holds what the daemon's own
// unexported writers, readers and refusals answered (conformance/go/e5xval, overlaid into internal/polyforge/daemon at
// the table's frozen_from commit; deleted with the Go pf, polyforge#286 dev.29 GS): the files Go wrote, Go's reading
// of the files TS wrote then, its texts, the exclusive bodies over the table's two lanes, and verify-key's answers
// against a key-to-user hub. TS must write Go's bytes, read Go's files back, still write the bytes Go read, and answer
// every text alike (the red-green slice of the brief: verify-key against the same users).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { asPfError } from '@polyforge/kernel';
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
import { keyUserHub, realHub, tempDir, testHubContext } from './harness.ts';

const T = { timeout: 120_000 };
const TABLE = fileURLToPath(new URL('../../../../conformance/tables/e5-cell-xval-vectors.json', import.meta.url));

interface Vectors {
  request: {
    identities: { server: string; user: string }[];
    effectives: { api_key: string; pending_api_key: string }[];
    daemon_ids: { stored: string | null; requested: string; explicit: boolean }[];
    machine_keys: string[];
    chosen_roles: (string | null)[];
    mismatches: { profile: string; recorded: string; server: string }[];
    exclusive_cases: { method: string; path: string; body: string }[];
    verify_keys: string[];
  };
  /** lane name → its files (relative path → text) */
  lanes: Record<string, Record<string, string>>;
  /** base64 bytes, null when absent */
  ts_written: { identity: (string | null)[]; effective: (string | null)[] };
  go_written: { identity: (string | null)[]; effective: (string | null)[]; daemon_id: (string | null)[] };
  go: {
    identity_reads: ({ server: string; user?: string } | null)[];
    effective_reads: ({ api_key: string; pending_api_key: string } | null)[];
    daemon_ids: { id: string; err: string }[];
    machine_keys: { pub: string; err: string }[];
    chosen_roles: string[];
    mismatches: string[];
    exclusive: string[];
    verify: { user: string; code: string; detail: string }[];
  };
}
const V = JSON.parse(readFileSync(TABLE, 'utf8')) as Vectors;
const { identities, effectives, daemon_ids: daemonIDs, machine_keys: machineKeys, chosen_roles: chosenRoles, mismatches } = V.request;
const out = V.go;
const bytes = (b64: string | null) => {
  assert.notEqual(b64, null, 'a file Go wrote');
  return Buffer.from(b64!, 'base64');
};

test('G4: the Cell state-dir files, refusal texts and the exclusive body are Go\'s byte for byte, both ways', T, async (t) => {
  const dir = tempDir(t);
  const at = (side: string, kind: string, i: number) => join(dir, side, `${kind}-${i}`);
  /** A state dir holding one file of Go's bytes. */
  const goFile = (kind: string, i: number, name: string, b64: string | null) => {
    const d = at('go', kind, i);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, name), bytes(b64));
    return d;
  };

  // identity.json / effective-connection.json: TS writes Go's bytes, and the bytes Go read back at freeze time; TS
  // reads Go's files; Go's reading of TS's files is the table's
  for (const [i, id] of identities.entries()) {
    await writeIdentity(at('ts', 'identity', i), id);
    const written = readFileSync(join(at('ts', 'identity', i), IdentityFile));
    assert.deepEqual(written, bytes(V.go_written.identity[i]!), `identity ${i}`);
    assert.deepEqual(written, bytes(V.ts_written.identity[i]!), `identity ${i}: the bytes Go read`);
    assert.deepEqual(await readIdentity(goFile('identity', i, IdentityFile, V.go_written.identity[i]!)), id);
    assert.deepEqual(out.identity_reads[i], id.user === '' ? { server: id.server } : id);
  }
  for (const [i, e] of effectives.entries()) {
    await writeEffective(at('ts', 'effective', i), { apiKey: e.api_key, pendingAPIKey: e.pending_api_key });
    const written = readFileSync(join(at('ts', 'effective', i), EffectiveFile));
    assert.deepEqual(written, bytes(V.go_written.effective[i]!), `effective ${i}`);
    assert.deepEqual(written, bytes(V.ts_written.effective[i]!), `effective ${i}: the bytes Go read`);
    assert.deepEqual(await readEffective(goFile('effective', i, EffectiveFile, V.go_written.effective[i]!)), { apiKey: e.api_key, pendingAPIKey: e.pending_api_key });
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
    if (err === '') assert.deepEqual(readFileSync(join(d, DaemonIDFile)), bytes(V.go_written.daemon_id[i]!));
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
  // the exclusive create's forwarded body, over the lanes Go read
  const workflows = join(dir, 'workflows');
  for (const [name, files] of Object.entries(V.lanes)) {
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(workflows, name, rel)), { recursive: true });
      writeFileSync(join(workflows, name, rel), text);
    }
  }
  const { core } = testHubContext({ dataDir: join(dir, 'cell'), workflowsDir: workflows });
  assert.equal(out.exclusive.length, V.request.exclusive_cases.length);
  for (const [i, c] of V.request.exclusive_cases.entries()) {
    assert.equal(Buffer.from(exclusiveCreate(core, c.method, c.path, Buffer.from(c.body))).toString('utf8'), out.exclusive[i], `exclusive ${i}: ${c.body}`);
  }

  // verify-key (the brief's red-green slice): the code and the detail Go answered, against a hub with the same users
  const hub = await keyUserHub(t, { 'k-old': 'usr_1', 'k-new': 'usr_1', 'k-other': 'usr_2' });
  const v = testHubContext({ dataDir: join(dir, 'verify'), server: hub, apiKey: 'k-old', newHub: realHub });
  await writeIdentity(v.core.dataDir, { server: hub, user: 'usr_1' });
  setMachineKey(v.core, await loadOrCreateMachineKey(v.core.dataDir)); // Go: <-td.ready (the machine key is loaded)
  assert.equal(out.verify.length, V.request.verify_keys.length);
  for (const [i, key] of V.request.verify_keys.entries()) {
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
