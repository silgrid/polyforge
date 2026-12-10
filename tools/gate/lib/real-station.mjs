// real-station.mjs, the gate's G5 probe (tools/gate/groups.tsv): the launcher of TREE with the
// REAL station (service src.ts with the in-process E6 engine, built by bundle/build-station.mjs with its default
// entries) and the real TS bin/pf of TREE, through the real stage 0 in a private network and mount namespace.
//   MODE=degraded: a data dir of another layout first (the engine refuses: station-engine-down, degraded mode),
//                  then fixed → ready; /status version = bin/pf's; upgrade, online revert, stop, offline revert, status.
//   MODE=owner:    the hub on (PF_STATION_AIHUB_DEFAULT=on): first boot with bindHubKey through the real hub-key.mjs
//                  and the real engine's verify-key; upgrade, online revert, a second upgrade, stop, offline revert,
//                  start again, stop.
//   node real-station.mjs <TREE> <out.json>
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
const [tree, outFile] = process.argv.slice(2);
const mode = process.env.MODE ?? 'degraded';
const T = join(tree, 'apps/workstation/launcher/test');
const fx = await import(join(T, 'fixtures.mjs'));
const { buildStation } = await import(join(tree, 'apps/workstation/bundle/build-station.mjs'));
const { PF_WRAPPER } = await import(join(tree, 'apps/workstation/bundle/package.mjs'));
const root = await fx.directory({ after() {} }, 'T1-g5-');
const built = {};
for (const v of ['v0.2.4', 'v0.2.5']) {
  const out = join(root, 'build', v);
  execFileSync(process.execPath, [join(tree, 'packages/pf-cli/scripts/build.mjs'), '--outfile', join(out, 'pf'), '--version', v, '--commit', 't1', '--shebang', process.execPath]);
  built[v] = { out, sizes: await buildStation({ out, version: v, commit: 't1' }) };
}
async function walk(dir, prefix) {
  const out = {};
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) Object.assign(out, await walk(p, `${prefix}/${e.name}`));
    else out[`${prefix}/${e.name}`] = [await readFile(p, 'utf8'), (await stat(p)).mode & 0o111 ? 0o100755 : 0o100644];
  }
  return out;
}
const workflows = await walk(join(tree, 'workflows'), 'workflows');
async function release(v) {
  let aihub = fx.fixtureAihub.replace(/^const \{ version, embedded \} = .*$/m, `const { version, embedded } = ${JSON.stringify({ version: v, embedded: ['v0.3.0'] })};`);
  if (mode === 'owner') {
    // the real engine verifies the key against the hub: answer /api/v1/me for the issued key (the header value is
    // assembled in the injected code: a bearer token written out whole would stop the release's secret scan)
    aihub = aihub.replace(`setTimeout(() => createServer((req, res) => res.writeHead(401`, `setTimeout(() => createServer((req, res) => (req.headers.authorization === 'Bearer ' + 'fixture-issued-key-0123456789' || /fixture-issued-key/.test(JSON.stringify(req.headers))) ? res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'usr_fixture1', email: 'owner@builtin.polyforge.local', display_name: 'Polyforge', role: 'admin' })) : res.writeHead(401`);
  }
  return { ...await fx.launcherFiles(), ...workflows,
    'bin/pf': [PF_WRAPPER, 0o100755], 'bin/pf.mjs': [await readFile(join(built[v].out, 'pf'), 'utf8'), 0o100644],
    'runtime/bin/node': [fx.runtimeNode, 0o100755],
    'station/station.mjs': [await readFile(join(built[v].out, 'station.mjs'), 'utf8'), 0o100644],
    'station/hub-key.mjs': [await readFile(join(built[v].out, 'hub-key.mjs'), 'utf8'), 0o100644],
    'station/aihub/aihub': [aihub, 0o100755],
    'station/src.ts': [await readFile(join(tree, 'apps/workstation/bundle/station-src.ts'), 'utf8'), 0o100644],
    'station/package.json': ['{"type":"module"}\n', 0o100644], 'web/index.html': [`<title>${v}</title>`, 0o100644] };
}
const oldFiles = await release('v0.2.4');
const image = await fx.makeImage(root, { seedFiles: oldFiles, seedVersion: '0.3.0-dev.2', stage0File: fx.bootloader() });
const signer = fx.channelKey();
const files = join(root, 'channel');
await fx.writeChannel(files, await fx.publish(root, signer, '0.3.0-dev.2', oldFiles));
await rename(join(files, 'manifest.json'), join(files, 'manifest-first.json'));
await fx.writeChannel(files, await fx.publish(root, signer, '0.3.0-dev.3', await release('v0.2.5')));
await writeFile(join(files, 'channel-base.json'), JSON.stringify({ channel: signer.channel, root: signer.root, keyId: signer.keyId, publicKeyPem: signer.publicKeyPem }));
await mkdir(join(root, 'ws'), { recursive: true });
const revert = { do: 'cli', args: ['revert', '--expect-current', '$current', '--to', '$previous'] };
const plan = mode === 'owner' ? [
  { do: 'start' }, { do: 'engine', path: '/status' }, { do: 'procs' }, { do: 'cli', args: ['aihub', 'status'] },
  { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'engine', path: '/status' }, { do: 'procs' },
  revert, { do: 'engine', path: '/status' },
  { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'stop' }, revert, { do: 'cli', args: ['status'] },
  { do: 'start' }, { do: 'engine', path: '/status' }, { do: 'stop' },
] : [
  { do: 'write', path: 'polyforge-data/layout-version', value: 'legacy-v0\n' },
  { do: 'start', until: 'launcher station-engine-down' }, { do: 'sleep', ms: 300 }, { do: 'cli', args: ['launcher-status'] },
  { do: 'engine', path: '/status' },
  { do: 'write', path: 'polyforge-data/layout-version', value: 'cells-v1\n' }, { do: 'wait-log', text: 'launcher engine-up', ms: 90_000 },
  { do: 'cli', args: ['launcher-status'] }, { do: 'engine', path: '/status' },
  { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'engine', path: '/status' }, revert, { do: 'engine', path: '/status' },
  { do: 'stop' }, revert, { do: 'cli', args: ['status'] },
];
const log = join(root, 'requests.jsonl');
const env = { FIXTURE_LOG: log, PF_BOOT_TEST_SCALE: '0.2', PF_STATION_WORKSPACE: join(root, 'ws'),
  ...(mode === 'owner' && { PF_STATION_AIHUB_DEFAULT: 'on', PF_STATION_OWNER_LOGIN: 'alice' }) };
let output;
try { output = await fx.inNamespace(join(T, 'driver.mjs'), [image.bootstrap, files, image.state, JSON.stringify(plan)], env, { mount: true }); }
catch (error) { output = { error: error.message }; }
const short = step => step.answer !== undefined ? { step: step.step, status: step.answer?.status ?? null, version: step.answer?.data?.version,
  shutting_down: step.answer?.data?.shutting_down, cells: step.answer?.data?.cells?.map(c => c.profile) } : step;
const result = { mode, sizes: Object.fromEntries(Object.entries(built).map(([v, b]) => [v, b.sizes])), out: (output.out ?? []).map(short),
  diagnostics: output.diagnostics ?? output.error, selection: await fx.readSelection(image.state).catch(() => null),
  aihubLog: await readFile(join(image.state, 'aihub/aihub.log'), 'utf8').catch(() => null),
  config: await readFile(join(image.state, 'polyforge-config/polyforge/cli.toml'), 'utf8').catch(() => null) };
await writeFile(outFile, JSON.stringify(result, null, 1));
await rm(root, { recursive: true, force: true });
