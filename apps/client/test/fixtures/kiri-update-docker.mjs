// The Kiri Docker CLI of the Electron update smoke (local-workstation-update-smoke.mjs): start.mjs's commands on one
// base image and the Bundle launcher's `exec`s; anything else fails with a private diagnostic the app must not show.
// The image has no stage 0 (an older seed): its `status` fails and start.mjs judges it by web-auth alone; Kiri lists
// no other Polyforge image, so nothing is collected. The volumes are root's already (start.mjs handScript answers
// `handed`), the state volume's home is made (homeScript) and bound to /root, and the host container is kept when it
// stops (dev.31: no --rm), until `container rm`.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const f = JSON.parse(readFileSync(process.env.KIRI_FIXTURE, 'utf8'));
const db = JSON.parse(readFileSync(f.db, 'utf8'));
const [flag, context, ...args] = process.argv.slice(2);
const [command, verb, argument] = args;
const value = key => args[args.indexOf(key) + 1];
const values = key => args.flatMap((arg, i) => arg === key ? [args[i + 1]] : []);
const passwordPresent = 'PF_STATION_PASSWORD' in process.env;
assert.deepEqual([flag, context], ['--context', 'kiri']);
assert.ok(f.overrides.every(key => !(key in process.env)));
assert.equal(passwordPresent, command === 'run' && verb === '--detach');
assert.ok(!args.some(arg => arg.includes(f.password)));
const entry = changes => appendFileSync(f.events, `${JSON.stringify({ args, passwordPresent, ...changes })}\n`);
const save = () => {
  // The HTTP fixture reads this path from another process; publish complete snapshots only.
  const temp = `${f.db}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(db));
    renameSync(temp, f.db);
  } finally {
    rmSync(temp, { force: true });
  }
};
const fail = () => {
  entry();
  process.stderr.write(`private diagnostic ${f.password}\n`);
  process.exit(1);
};
const port = { '30141/tcp': [{ HostIp: '127.0.0.1', HostPort: '30143' }, { HostIp: '127.0.0.1', HostPort: '30144' }] };

const stage0 = '/opt/polyforge/bootstrap/bootloader';
// start.mjs stateHome: the state volume's directory in Kiri, its home bound to /root.
const stateDir = '/var/lib/kiri/volumes/polyforge-kiri-state/_data';
if (command === 'image' && verb === 'ls') {
  // start.mjs: the older seed images (legacyPrevious) and the images to collect.
} else if (command === 'run' && verb === '--rm' && value('--entrypoint') === '/bin/sh' && args.at(-4) === 'hand') {
  // start.mjs's volume check before a new container (handArgs): done.
  entry();
  console.log('handed');
} else if (command === 'volume' && verb === 'create') {
  assert.deepEqual(args.slice(2), [f.volumes.state]);
  console.log(argument);
} else if (command === 'volume' && verb === 'inspect') {
  assert.deepEqual(args.slice(2), ['--format', '{{.Mountpoint}}', f.volumes.state]);
  console.log(stateDir);
} else if (command === 'run' && verb === '--rm' && value('--entrypoint') === '/bin/sh' && args.at(-2) === 'home') {
  // start.mjs's HOME in the state volume before a new container (homeArgs): made.
  entry();
} else if (command === 'run' && verb === '--rm' && args.includes('--entrypoint')) {
  // Stage 0's offline status in a one-shot container: none in this image.
  process.exit(1);
} else if (command === 'exec' && args[2] === stage0 && args[3] === 'status') {
  process.exit(1);
} else if (command === 'container' && verb === 'inspect' && value('--format') === '{{.State.Running}}') {
  console.log(db.containers[args.at(-1)]?.running ? 'true' : 'false');
} else if (command === 'container' && verb === 'inspect' && value('--format')?.startsWith('{{.Id}} {{.State.Running}} ')) {
  // start.mjs looks its container up by name: its ID, whether it runs, its configuration label.
  entry();
  const found = Object.values(db.containers).find(c => c.name === `/${args.at(-1)}`);
  if (!found) process.exit(1);
  console.log(`${found.id} ${found.running} ${found.config}`);
} else if (command === 'version' && verb === '--format') {
  console.log('0.3.0-fixture');
} else if (command === 'context' && verb === 'inspect') {
  entry();
  console.log(f.endpoint);
} else if (command === 'load') {
  const hash = createHash('sha256').update(readFileSync(argument)).digest('hex');
  assert.equal(hash, f.seedHash);
  entry({ hash });
} else if (command === 'image' && verb === 'inspect') {
  entry();
  if (args.at(-1) !== f.previousId) fail();
  console.log(`${f.previousId} linux/arm64`);
} else if (command === 'run' && verb === '--detach') {
  assert.equal(process.env.PF_STATION_PASSWORD, f.password);
  assert.ok(!Object.values(db.containers).some(c => c.name === '/polyforge-kiri-workstation'));
  const image = args.at(-1);
  assert.equal(image, f.previousId);
  assert.deepEqual(values('--publish'), ['127.0.0.1:30143:30141/tcp', '127.0.0.1:30144:30141/tcp']);
  // The host owner (main/mac-owner.ts) names the built-in AIHub's administrator; on a Mac it starts by default (P2).
  // Kept and restarted unless stopped, privileged, root (dev.31, kiri/start.mjs: the Mac's host user is root).
  assert.deepEqual(args.slice(0, 8), ['run', '--detach', '--restart', 'unless-stopped', '--init', '--privileged', '--user', '0:0']);
  assert.deepEqual(values('--env'), ['PF_STATION_ORIGIN=http://127.0.0.1:30143', 'PF_STATION_PREVIEW_ORIGIN=http://127.0.0.1:30144', 'PF_STATION_USER=0:0', 'IS_SANDBOX=1',
    'HOME=/root', 'PF_STATION_PASSWORD', 'PF_STATION_OWNER_LOGIN', 'PF_STATION_OWNER_NAME', 'PF_STATION_AIHUB_DEFAULT', 'PF_STATION_DEV']);
  const [, config] = /^ai\.silgrid\.polyforge\.config=([0-9a-f]{64})$/.exec(values('--label')[1]);
  assert.equal(process.env.PF_STATION_AIHUB_DEFAULT, 'on');
  // The update smoke's package is a 开发版 one (its release.json dev): its host is a 开发版 host.
  assert.equal(process.env.PF_STATION_DEV, '1');
  assert.ok(process.env.PF_STATION_OWNER_LOGIN && process.env.PF_STATION_OWNER_NAME);
  // The two volumes, and the state volume's home bound to /root (HOME).
  assert.equal(values('--mount').at(-1), `type=bind,src=${stateDir}/home,dst=/root`);
  const mounts = values('--mount').slice(0, -1).map(mount => {
    const [, Name, Destination] = /^type=volume,src=([^,]+),dst=([^,]+)$/.exec(mount);
    assert.ok(Object.values(f.volumes).includes(Name));
    return { Type: 'volume', Name, Destination, RW: true };
  });
  mounts.push({ Type: 'bind', Source: `${stateDir}/home`, Destination: '/root', RW: true });
  const id = f.old;
  db.containers[id] = { id, image, mounts, name: '/polyforge-kiri-workstation', config, running: true };
  entry({ id });
  save();
  console.log(id);
} else if (command === 'container' && verb === 'inspect') {
  entry();
  // start.mjs reads the published port only.
  if (!db.containers[args.at(-1)] || value('--format') !== '{{json .NetworkSettings.Ports}}') fail();
  console.log(JSON.stringify(port));
} else if (command === 'exec') {
  assert.equal(verb, f.old);
  assert.ok(db.containers[verb]);
  assert.equal(argument, stage0);
  entry();
  assert.ok(f.bundle);
  const action = args[3];
  const gate = join(f.dir, `hold-${action}`);
  const deadline = performance.now() + 15_000;
  while (existsSync(gate) && performance.now() < deadline) await delay(30);
  assert.ok(!existsSync(gate), `Timed out waiting for ${action} fixture.`);
  const current = db.bundleVersion ?? 'v0.3.0';
  const latest = f.bundle.latest ?? 'v0.4.0';
  if (action === 'check') {
    assert.equal(args.length, 4);
    if (f.bundle.checkError) {
      console.error(`private diagnostic ${f.password}`);
      process.exitCode = 1;
    } else console.log(JSON.stringify({ current, latest, upgradable: current !== latest }));
  } else {
    assert.equal(action, 'upgrade');
    assert.deepEqual(args.slice(4), [latest]);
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
} else if (command === 'container' && verb === 'stop') {
  // stage 0's stop grace (local-workstation.ts stopArgs, start.mjs removeLocal): the container stays, stopped.
  assert.deepEqual(args.slice(2, 4), ['--time', '90']);
  const id = args.at(-1);
  assert.ok(db.containers[id]);
  db.containers[id].running = false;
  entry();
  save();
  console.log(id);
} else if (command === 'container' && (verb === 'start' || verb === 'rm')) {
  const id = args.at(-1);
  assert.ok(db.containers[id]);
  entry();
  if (verb === 'start') db.containers[id].running = true;
  else if (db.containers[id].running) fail();
  else delete db.containers[id];
  save();
  console.log(id);
} else {
  fail();
}
