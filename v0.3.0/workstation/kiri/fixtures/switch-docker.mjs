import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const f = JSON.parse(readFileSync(process.env.KIRI_FIXTURE, 'utf8'));
const db = JSON.parse(readFileSync(f.db, 'utf8'));
const [flag, context, ...args] = process.argv.slice(2);
const value = key => args[args.indexOf(key) + 1];
const values = key => args.flatMap((arg, i) => arg === key ? [args[i + 1]] : []);
const password = process.env.PF_STATION_PASSWORD;
const save = () => writeFileSync(f.db, JSON.stringify(db));
const labelKey = 'io.polyforge.kiri.switch';
const [command, verb] = args;
appendFileSync(f.events, `${JSON.stringify({ args, passwordPresent: password !== undefined })}\n`);
assert.equal(flag, '--context');
assert.equal(context, 'kiri');
assert.ok(f.overrides.every(key => !(key in process.env)));
if (!(command === 'run' && verb === '--detach')) assert.equal(password, undefined);

const fail = () => { process.stderr.write(`private diagnostic ${f.password}\n`); process.exit(1); };
function addStation(id, role, image, volumes, labels) {
  const mounts = Object.entries(volumes).map(([key, Name]) => ({
    Type: 'volume', Name, Destination: key === 'state' ? '/var/lib/polyforge/station' : '/workspace', RW: true,
  }));
  db.containers[id] = { id, role, image, mounts, labels, name: '/polyforge-kiri-workstation' };
  save();
}

switch (`${command} ${verb}`) {
  case 'context inspect':
    console.log(f.endpoint ?? 'unix:///fixture/kiri.sock');
    break;
  case 'load --input':
    assert.equal(createHash('sha256').update(readFileSync(args[2])).digest('hex'), f.sha256);
    db.loaded = true;
    save();
    break;
  case 'image inspect': {
    const id = args.at(-1);
    if (id === f.previousId && f.loseOldImage && !db.containers[f.old]) fail();
    if (id !== f.previousId && !(id === f.candidateId && db.loaded)) fail();
    console.log(`${id} ${f.rejectImage && id === f.candidateId ? 'linux/amd64' : 'linux/arm64'}`);
    break;
  }
  case 'volume inspect': {
    const name = args.at(-1);
    if (!(name in db.volumes)) fail();
    console.log(JSON.stringify({ Name: name, Driver: 'local', Scope: 'local', Options: f.unsupportedVolume ? { o: 'bind' } : null,
      Labels: db.volumes[name] ? { [labelKey]: db.volumes[name] } : null }));
    break;
  }
  case 'volume create': {
    const name = args.at(-1);
    assert.ok(db.lease);
    assert.ok(!(name in db.volumes));
    db.volumes[name] = value('--label').split('=')[1];
    mkdirSync(join(f.dir, name));
    save();
    console.log(name);
    break;
  }
  case 'container ls': {
    const filter = value('--filter');
    assert.ok(args.includes('--no-trunc'));
    for (const c of Object.values(db.containers)) {
      if (filter === `id=${c.id}` || filter === `label=${labelKey}=${c.labels?.[labelKey]}` ||
          c.mounts?.some(mount => filter === `volume=${mount.Name}`)) console.log(c.id);
    }
    if (f.sharedVolume && filter === `volume=${f.volumes.state}`) console.log(f.stranger);
    break;
  }
  case 'container inspect': {
    const id = args.at(-1);
    const c = db.containers[id];
    if (!c) fail();
    const port = { '30141/tcp': [{ HostIp: f.badMapping && c.role === 'candidate' ? '0.0.0.0' : '127.0.0.1', HostPort: '30143' }] };
    if (value('--format') === '{{json .NetworkSettings.Ports}}') {
      console.log(JSON.stringify(port));
      break;
    }
    const image = c.role === 'old' && (f.wrongOld || (f.changeOld && db.cloned)) ? f.candidateId : c.image;
    console.log(JSON.stringify([id, c.name, image, true, true, c.mounts, port, c.labels]));
    break;
  }
  case 'run --rm': {
    assert.ok(db.lease && db.containers[f.old]);
    assert.equal(value('--platform'), 'linux/arm64');
    assert.equal(value('--network'), 'none');
    assert.equal(value('--pull'), 'never');
    assert.equal(value('--entrypoint'), '/usr/bin/timeout');
    assert.ok(args.includes('--no-healthcheck'));
    const paths = values('--mount').map((mount, index) => {
      const [, name] = /(?:^|,)src=([^,]+)/.exec(mount);
      assert.equal(mount.includes(',readonly,'), index % 2 === 0);
      assert.ok(mount.endsWith(',volume-nocopy'));
      assert.ok(name in db.volumes);
      return join(f.dir, name);
    });
    assert.equal(paths.length, 4);
    if (f.snapshotFailure) fail();
    const result = spawnSync('/usr/bin/timeout', args.slice(args.indexOf(f.previousId) + 1, -4).concat(paths), {
      env: process.env, encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    db.cloned = true;
    save();
    break;
  }
  case 'run --detach': {
    assert.equal(password, f.password);
    if (Object.keys(db.containers).length) fail();
    assert.equal(value('--platform'), 'linux/arm64');
    assert.equal(value('--pull'), 'never');
    assert.equal(value('--name'), 'polyforge-kiri-workstation');
    assert.equal(value('--publish'), '127.0.0.1:30143:30141/tcp');
    assert.deepEqual(values('--env'), ['PF_STATION_ORIGIN=http://127.0.0.1:30143', 'PF_STATION_PASSWORD']);
    const image = args.at(-1);
    const isCandidate = image === f.candidateId;
    const id = isCandidate ? f.candidate : f.rollback;
    const volumes = Object.fromEntries(values('--mount').map(mount => {
      const [, name, target] = /^type=volume,src=([^,]+),dst=([^,]+),volume-nocopy$/.exec(mount);
      assert.ok(name in db.volumes);
      return [target === '/workspace' ? 'workspace' : 'state', name];
    }));
    if (isCandidate) {
      assert.ok(db.cloned);
      for (const key of ['state', 'workspace']) {
        assert.notEqual(volumes[key], f.volumes[key]);
        assert.equal(readFileSync(join(f.dir, volumes[key], 'schema'), 'utf8'), `old ${key}`);
        writeFileSync(join(f.dir, volumes[key], 'schema'), `migrated ${key}`);
      }
    } else {
      assert.equal(image, f.previousId);
      assert.deepEqual(volumes, f.volumes);
      for (const key of ['state', 'workspace']) assert.equal(readFileSync(join(f.dir, volumes[key], 'schema'), 'utf8'), `old ${key}`);
    }
    addStation(id, isCandidate ? 'candidate' : 'rollback', image, volumes, { [labelKey]: value('--label').split('=')[1] });
    if (isCandidate && f.lostRunReply) fail();
    console.log(id);
    break;
  }
  case 'container stop': {
    const id = args.at(-1);
    assert.ok(id === f.old || id === f.candidate);
    assert.ok(db.containers[id]);
    if (id === f.old) {
      assert.equal(value('--time'), '5');
      assert.ok(db.lease && db.cloned);
      if (f.ambiguousStop === 'running') fail();
      db.lease = false;
    }
    if (id === f.candidate && f.candidateStopFailure === 'running') fail();
    delete db.containers[id];
    save();
    if (id === f.candidate && f.candidateStopFailure === 'removed') fail();
    if (id === f.old && f.nameCollision) addStation(f.stranger, 'stranger', f.candidateId, {}, {});
    if (id === f.old && f.ambiguousStop === 'removed') fail();
    console.log(id);
    break;
  }
  default:
    fail();
}
