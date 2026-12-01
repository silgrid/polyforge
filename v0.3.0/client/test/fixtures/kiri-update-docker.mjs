// Electron update fixture adapter for workstation/kiri/fixtures/switch-docker.mjs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const f = JSON.parse(readFileSync(process.env.KIRI_FIXTURE, 'utf8'));
const db = JSON.parse(readFileSync(f.db, 'utf8'));
const [flag, context, ...args] = process.argv.slice(2);
const [command, verb, argument] = args;
const values = key => args.flatMap((arg, i) => arg === key ? [args[i + 1]] : []);
const passwordPresent = 'PF_STATION_PASSWORD' in process.env;
assert.deepEqual([flag, context], ['--context', 'kiri']);
assert.ok(f.overrides.every(key => !(key in process.env)));
assert.equal(passwordPresent, command === 'run' && verb === '--detach');
assert.ok(!args.some(arg => arg.includes(f.password)));
const entry = changes => appendFileSync(f.events, `${JSON.stringify({ args, passwordPresent, ...changes })}\n`);
const save = () => writeFileSync(f.db, JSON.stringify(db));

if (command === 'version' && verb === '--format') {
  console.log('0.3.0-fixture');
} else if (command === 'load') {
  const hash = createHash('sha256').update(readFileSync(argument)).digest('hex');
  assert.ok(hash === f.seedHash || hash === f.sha256);
  db.loaded = hash === f.sha256;
  entry({ hash });
  save();
} else if (command === 'run' && verb === '--detach' && !args.includes('--label')) {
  assert.equal(process.env.PF_STATION_PASSWORD, f.password);
  assert.deepEqual(Object.keys(db.containers), []);
  const image = args.at(-1);
  assert.equal(image, db.loaded ? f.candidateId : f.previousId);
  assert.deepEqual(values('--env'), ['PF_STATION_ORIGIN=http://127.0.0.1:30143', 'PF_STATION_PASSWORD']);
  const mounts = values('--mount').map(mount => {
    const [, Name, Destination, reuse] = /^type=volume,src=([^,]+),dst=([^,]+)(,volume-nocopy)?$/.exec(mount);
    if (reuse) assert.ok(Name in db.volumes);
    if (!(Name in db.volumes)) {
      assert.ok(Object.values(f.volumes).includes(Name));
      mkdirSync(join(f.dir, Name));
      writeFileSync(join(f.dir, Name, 'schema'), `old ${Name.endsWith('state') ? 'state' : 'workspace'}`);
      db.volumes[Name] = null;
    }
    return { Type: 'volume', Name, Destination, RW: true };
  });
  const id = db.started ? f.restarted : f.old;
  db.started = true;
  db.containers[id] = { id, role: 'old', image, mounts, name: '/polyforge-kiri-workstation' };
  entry({ id });
  save();
  console.log(id);
} else if (command === 'exec') {
  assert.ok(verb === f.old || verb === f.restarted);
  assert.ok(db.containers[verb]);
  assert.equal(argument, 'node');
  assert.equal(args[3] === '-e' ? args[5] : args[3], '/opt/polyforge/bootstrap/bundle.mjs');
  entry();
  if (args[3] === '-e') {
    console.log(f.bundle ? 'present' : 'absent');
  } else {
    assert.ok(f.bundle);
    const action = args[4];
    const gate = join(f.dir, `hold-${action}`);
    const deadline = performance.now() + 15_000;
    while (existsSync(gate) && performance.now() < deadline) await delay(30);
    assert.ok(!existsSync(gate), `Timed out waiting for ${action} fixture.`);
    const current = db.bundleVersion ?? 'v0.3.0';
    const latest = f.bundle.latest ?? 'v0.4.0';
    if (action === 'check') {
      assert.equal(args.length, 5);
      if (f.bundle.checkError) {
        console.error(`private diagnostic ${f.password}`);
        process.exitCode = 1;
      } else console.log(JSON.stringify({ current, latest, upgradable: current !== latest }));
    } else {
      assert.equal(action, 'upgrade');
      assert.deepEqual(args.slice(5), [latest]);
      const status = f.bundle.status ?? 'upgraded';
      if (status === 'upgraded') {
        db.bundleVersion = latest;
        save();
      }
      if (!f.bundle.lostReceipt) {
        const version = f.bundle.supervisorUnavailable ? null : db.bundleVersion ?? current;
        console.log(JSON.stringify({ status, version, reason: f.bundle.reason ?? f.password }));
      }
      if (f.bundle.lostReceipt || f.bundle.supervisorUnavailable) process.exitCode = 1;
    }
  }
} else if (command === 'container' && verb === 'stop' && argument !== '--time' && argument !== f.candidate) {
  assert.ok(db.containers[argument]);
  delete db.containers[argument];
  entry();
  save();
  console.log(argument);
} else {
  await import('../../../workstation/kiri/fixtures/switch-docker.mjs');
}
