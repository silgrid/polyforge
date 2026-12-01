import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const fixture = JSON.parse(readFileSync(process.env.KIRI_FIXTURE, 'utf8'));
const [contextFlag, context, ...args] = process.argv.slice(2);
const call = { contextFlag, context, args, passwordPresent: 'PF_STATION_PASSWORD' in process.env,
  overridesPresent: fixture.overrides.some(key => key in process.env) };
if (args[0] === 'load') {
  const staged = args[2];
  call.hash = createHash('sha256').update(readFileSync(staged)).digest('hex');
  call.fileMode = statSync(staged).mode & 0o777;
  call.dirMode = statSync(dirname(staged)).mode & 0o777;
}
appendFileSync(fixture.calls, `${JSON.stringify(call)}\n`);
const paused = `${fixture.calls}.paused`;
if (contextFlag !== '--context' || context !== 'kiri' || call.overridesPresent) process.exit(2);
if (args[0] === fixture.fail) {
  process.stderr.write(`fixture docker diagnostic ${process.env.PF_STATION_PASSWORD ?? ''}\n`);
  process.exit(1);
}

switch (args.slice(0, 2).join(' ')) {
  case 'context inspect':
    if (fixture.replaceSource) writeFileSync(fixture.archive, 'replaced after staging');
    console.log(fixture.contextState ? readFileSync(fixture.contextState, 'utf8') : fixture.endpoint);
    break;
  case 'context create':
    if (!fixture.contextState || args.length !== 5 || args[2] !== 'kiri' || args[3] !== '--docker' ||
        args[4] !== `host=${fixture.endpoint}`) process.exit(2);
    writeFileSync(fixture.contextState, fixture.endpoint, { flag: 'wx' });
    break;
  case 'version --format':
    if (fixture.engineState && readFileSync(fixture.engineState, 'utf8') !== 'running') process.exit(1);
    if (fixture.waitForVersion && readFileSync(fixture.calls, 'utf8').split('\n').filter(line => line.includes('"version"')).length === 1) {
      process.exit(1);
    }
    console.log('0.3.0-fixture');
    break;
  case 'load --input':
    process.stdout.write('Loaded image: fixture-tag\n');
    break;
  case 'image inspect':
    console.log(`${fixture.reportedImageId ?? fixture.imageId} ${fixture.platform}`);
    break;
  case 'run --detach':
    if (process.env.PF_STATION_PASSWORD !== (fixture.secretFile
      ? readFileSync(fixture.secretFile).subarray(1).toString('utf8') : fixture.password)) process.exit(2);
    console.log(fixture.container);
    break;
  case 'container inspect':
    // The client's data export (client/src/main/local-data.ts) reads the pause state and the volume mounts.
    if (args[3] === '{{json .State.Paused}}') console.log(JSON.stringify(existsSync(paused)));
    else if (args[3].includes('.Mounts')) {
      console.log(JSON.stringify([`/${fixture.containerName ?? 'polyforge-kiri-workstation'}`, fixture.imageId, true, existsSync(paused), [
        { Type: 'volume', Name: 'polyforge-kiri-state', Destination: '/var/lib/polyforge/station', RW: true },
        { Type: 'volume', Name: 'polyforge-kiri-workspace', Destination: '/workspace', RW: true },
      ]]));
    } else console.log(JSON.stringify(fixture.ports));
    break;
  case `pause ${fixture.container}`:
    if (fixture.exportFail === 'pause') process.exit(1);
    writeFileSync(paused, '');
    console.log(fixture.container);
    break;
  case `unpause ${fixture.container}`:
    rmSync(paused, { force: true });
    console.log(fixture.container);
    break;
  case 'run --rm': {
    // The export helper: `check` proves the bind mount is writable, `copy` writes the archive while the host is paused.
    const [, folder] = /(?:^|,)src=([^,]+),dst=\/to$/.exec(args.find(arg => arg.startsWith('type=bind,')));
    const [action, name] = args.slice(-2);
    if (action === 'copy') {
      if (!existsSync(paused)) process.exit(3);
      writeFileSync(join(folder, name), 'fixture partial archive');
      if (fixture.exportFail === 'copy') process.exit(1);
      writeFileSync(join(folder, name), 'fixture archive');
    } else if (action !== 'check') process.exit(2);
    break;
  }
  case 'container rm':
    console.log(args.at(-1));
    break;
  case 'container stop':
    if (args[2] !== fixture.container) process.exit(2);
    console.log(fixture.container);
    break;
  default:
    process.exit(2);
}
