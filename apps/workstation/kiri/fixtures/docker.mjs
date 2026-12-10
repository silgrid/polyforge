import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const fixture = JSON.parse(readFileSync(process.env.KIRI_FIXTURE, 'utf8'));
const [contextFlag, context, ...args] = process.argv.slice(2);
const call = { contextFlag, context, args, passwordPresent: 'PF_STATION_PASSWORD' in process.env,
  overridesPresent: fixture.overrides.some(key => key in process.env),
  station: Object.fromEntries(['PF_STATION_OWNER_LOGIN', 'PF_STATION_OWNER_NAME', 'PF_STATION_AIHUB_DEFAULT', 'PF_STATION_DEV']
    .filter(key => key in process.env).map(key => [key, process.env[key]])) };
if (args[0] === 'load') {
  const staged = args[2];
  call.hash = createHash('sha256').update(readFileSync(staged)).digest('hex');
  call.fileMode = statSync(staged).mode & 0o777;
  call.dirMode = statSync(dirname(staged)).mode & 0o777;
}
appendFileSync(fixture.calls, `${JSON.stringify(call)}\n`);
const paused = `${fixture.calls}.paused`;

// Stateful mode (start.test.mjs): with `images`, Kiri's image store, its containers and stage 0's answers live in
// `${calls}.state`. Without it every image inspect reports `imageId` (the client smokes).
const statePath = `${fixture.calls}.state`;
const stateful = Array.isArray(fixture.images);
const state = !stateful ? undefined : existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8'))
  : { images: Object.fromEntries(fixture.images.map(image => [image.id, image.platform ?? fixture.platform])),
    runs: 0, containers: {}, live: {} };
const save = () => stateful && writeFileSync(statePath, JSON.stringify(state));
const knownContainer = id => id === fixture.container || (stateful && Object.hasOwn(state.containers, id));
// Stage 0 in a one-shot container: offline[image][command] = { code, stdout }, or a list of them answered in turn.
const offlineCommand = args.includes('--entrypoint') && args.includes('/opt/polyforge/bootstrap/bootloader');
if (contextFlag !== '--context' || context !== 'kiri' || call.overridesPresent) process.exit(2);
// start.mjs's handover of the volumes to root (handScript in a one-shot container, unnamed: `fail: 'run'` is about the
// others): done unless `handed: false`, until a `hand` run that `handFail` does not fail (exit 1) records it in
// `${calls}.handed`.
if (args[0] === 'run' && args[args.indexOf('--entrypoint') + 1] === '/bin/sh' && args.at(-4) === 'hand') {
  if (stateful && !state.images[args[args.indexOf('--entrypoint') + 2]]) process.exit(125);
  const handed = fixture.handed !== false || existsSync(`${fixture.calls}.handed`);
  if (!handed && args.at(-1) === 'hand') {
    if (fixture.handFail) process.exit(1);
    writeFileSync(`${fixture.calls}.handed`, '');
  }
  console.log(handed || args.at(-1) === 'hand' ? 'handed' : 'unhanded');
  process.exit(0);
}
// start.mjs's HOME in the state volume (homeScript in a one-shot container, `home STATE`): made unless `homeFail`.
if (args[0] === 'run' && args[args.indexOf('--entrypoint') + 1] === '/bin/sh' && args.at(-2) === 'home') {
  if (stateful && !state.images[args[args.indexOf('--entrypoint') + 2]]) process.exit(125);
  process.exit(fixture.homeFail ? 3 : 0);
}
if (args[0] === fixture.fail) {
  process.stderr.write(`fixture docker diagnostic ${process.env.PF_STATION_PASSWORD ?? ''}\n`);
  process.exit(1);
}

if (offlineCommand) {
  const image = args[args.indexOf('--entrypoint') + 2];
  const command = args[args.indexOf('/opt/polyforge/bootstrap/bootloader') + 1];
  if (stateful && !state.images[image]) process.exit(125);
  const configured = fixture.offline?.[image]?.[command] ?? { code: 2, stdout: '' };
  const answers = Array.isArray(configured) ? configured : [configured];
  let turn = 0;
  if (stateful) {
    state.offline ??= {};
    turn = state.offline[`${image} ${command}`] ?? 0;
    state.offline[`${image} ${command}`] = turn + 1;
    save();
  }
  const answer = answers[Math.min(turn, answers.length - 1)];
  if (answer.stdout) process.stdout.write(`${typeof answer.stdout === 'string' ? answer.stdout : JSON.stringify(answer.stdout)}\n`);
  process.exit(answer.code);
}
if (stateful && args[0] === 'exec' && args.at(-1) === 'status') {
  // The running container's stage 0: live[image] = the answers in turn (null: no stage 0); the last one repeats.
  const container = state.containers[args[1]];
  if (!container?.running) process.exit(1);
  const answers = fixture.live?.[container.image] ?? [null];
  const turn = state.live[args[1]] ?? 0;
  state.live[args[1]] = turn + 1;
  save();
  const answer = answers[Math.min(turn, answers.length - 1)];
  if (answer === null) process.exit(126);
  console.log(JSON.stringify(answer));
  process.exit(0);
}
if (stateful) {
  switch (args.slice(0, 2).join(' ')) {
    case 'load --input':
      if (fixture.loadImage === null) break;
      state.images[fixture.loadImage ?? fixture.imageId] = fixture.loadPlatform ?? fixture.platform;
      save();
      process.stdout.write('Loaded image: fixture-tag\n');
      process.exit(0);
    case 'image inspect': {
      const platform = state.images[args.at(-1)];
      if (!platform) process.exit(1);
      console.log(`${args.at(-1)} ${platform}`);
      process.exit(0);
    }
    case 'image ls': {
      const labelled = args.includes('label=ai.silgrid.polyforge.base=1');
      for (const id of Object.keys(state.images)) {
        if (!labelled || (fixture.labelled ?? []).includes(id)) console.log(id);
      }
      process.exit(0);
    }
    case 'image rm':
      // A container keeps its image, running or stopped (Docker's and Kiri's `image rm` without --force).
      if (Object.values(state.containers).some(c => c.image === args[2])) process.exit(1);
      delete state.images[args[2]];
      save();
      console.log(`Deleted: ${args[2]}`);
      process.exit(0);
    case 'run --detach': {
      // Containers are kept until `container rm` (start.mjs runs no --rm): one name, one container.
      if (process.env.PF_STATION_PASSWORD !== fixture.password) process.exit(2);
      const image = args.at(-1);
      const name = args[args.indexOf('--name') + 1];
      if (!state.images[image] || Object.values(state.containers).some(c => c.running || c.name === name)) process.exit(125);
      const id = fixture.containers?.[state.runs] ?? fixture.container;
      state.runs += 1;
      const config = args.find(arg => arg.startsWith('ai.silgrid.polyforge.config='))?.slice('ai.silgrid.polyforge.config='.length);
      state.containers[id] = { image, name, config, running: !(fixture.exits ?? []).includes(image) };
      save();
      console.log(id);
      process.exit(0);
    }
    case 'container inspect': {
      if (args[3].startsWith('{{.Id}} {{.State.Running}} ')) {
        const found = Object.entries(state.containers).find(([, c]) => c.name === args.at(-1));
        if (!found) process.exit(1);
        console.log(`${found[0]} ${found[1].running} ${found[1].config ?? '<no value>'}`);
        process.exit(0);
      }
      const container = state.containers[args.at(-1)];
      if (args[3] === '{{.State.Running}}') {
        if (!container) process.exit(1);
        console.log(String(container.running));
        process.exit(0);
      }
      break;
    }
    case 'container start': {
      const container = state.containers[args.at(-1)];
      if (!container || fixture.startFail) process.exit(1);
      container.running = !(fixture.exits ?? []).includes(container.image);
      save();
      console.log(args.at(-1));
      process.exit(0);
    }
    case 'container stop': {
      const container = state.containers[args.at(-1)];
      if (!container) process.exit(1);
      container.running = false;
      save();
      console.log(args.at(-1));
      process.exit(0);
    }
    case 'container rm': {
      const container = state.containers[args.at(-1)];
      if (!container || container.running) process.exit(1);
      delete state.containers[args.at(-1)];
      save();
      console.log(args.at(-1));
      process.exit(0);
    }
  }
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
  // start.mjs's state volume (stateHome): created when missing, its directory in Kiri (`stateMountpoint`).
  case 'volume create':
    console.log(args[2]);
    break;
  case 'volume inspect':
    console.log(fixture.stateMountpoint ?? `/var/lib/kiri/volumes/${args.at(-1)}/_data`);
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
    // start.mjs looks the host container up by name: here there is none, so every start runs a new one.
    if (args[3].startsWith('{{.Id}} {{.State.Running}} ')) process.exit(1);
    // The client's data export (client/src/main/local-data.ts) reads the pause state and the volume mounts.
    if (args[3] === '{{json .State.Paused}}') console.log(JSON.stringify(existsSync(paused)));
    // start.mjs's health gate asks whether the container still runs (an image without stage 0 answers no status).
    else if (args[3] === '{{.State.Running}}') console.log(args.at(-1) === fixture.container ? 'true' : 'false');
    else if (args[3].includes('.Mounts')) {
      console.log(JSON.stringify([`/${fixture.containerName ?? 'polyforge-kiri-workstation'}`, fixture.imageId, true, existsSync(paused), [
        { Type: 'volume', Name: 'polyforge-kiri-state', Destination: '/var/lib/polyforge/station', RW: true },
        { Type: 'volume', Name: 'polyforge-kiri-workspace', Destination: '/workspace', RW: true },
        { Type: 'bind', Source: '/var/lib/kiri/volumes/polyforge-kiri-state/_data/home', Destination: '/root', RW: true },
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
    if (!knownContainer(args.at(-1))) process.exit(2);
    console.log(args.at(-1));
    break;
  default:
    process.exit(2);
}
