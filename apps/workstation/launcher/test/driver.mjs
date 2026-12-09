// Runs inside a private network (and mount) namespace for supervise.test.mjs (the dev.25 fixtureHubDriver, adapted
// to two stages): serves the signed channel, writes the image's channel.json (new format) for its port, then the
// plan's steps — start `bundle.mjs boot` (until a launcher is ready, or with wait 'station' until a delayed fixture
// station is up and waiting) or stop it (how long it took to exit, how many hub processes and processes of any release
// outlived it: those are killed), write or read a file under the state directory, mount a 16 MiB tmpfs on
// <state>/aihub, run `bundle.mjs <args>` (in the background until a join), sleep, poll `<aihub|tailscale> status`
// until a state, kill -9 the hub or tailscaled, list tailscaled's pids, ask it its BackendState (once, or while
// background commands run), send one raw line to the control socket, list <state>/tailscale, read boot-state, or wait
// for a file to appear, or ask the station's pf socket (engine) — and prints every step's outcome with how long its
// command took. With FIXTURE_PROXY=1 the channel's origin is http://channel.invalid:<port>, which only a proxy in this
// namespace (proxy.mjs) resolves, every bundle.mjs gets HTTP_PROXY, and the proxy's log is printed as `proxied`.
// With DRIVER_GATE (a directory) it first starts the image's engine gate as root of this namespace with
// that directory as its --root, bound over /run so the launcher finds the gate and Kiri's socket where an image has
// them; `containers` steps ask the control socket, `until-engine` polls it, `kill-engine` and `engine-pids` concern
// the fake kiri.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startProxy } from './proxy.mjs';

const [bootstrap, files, state, plan] = process.argv.slice(2);
const base = JSON.parse(await readFile(join(files, 'channel-base.json'), 'utf8'));
const publicRequests = [], devRequests = [];
const channel = createServer(async (req, res) => {
  publicRequests.push(req.url);
  if (!req.url.startsWith(base.root + '/')) return res.writeHead(404).end();
  let name = req.url.split('/').pop();
  // The seedless stage 0's first boot (no selection yet) gets the first release, when the run has one (hub-run.mjs).
  if (name === 'manifest.json' && existsSync(join(files, 'manifest-first.json')) && !existsSync(join(state, 'components/selection.json'))) name = 'manifest-first.json';
  try { res.writeHead(200).end(await readFile(join(files, name.replace(/[^\w.-]/g, '')))); }
  catch { res.writeHead(404).end(); }
});
await new Promise(resolve => channel.listen(0, '127.0.0.1', resolve));
const proxy = process.env.FIXTURE_PROXY === '1' ? await startProxy(undefined, { hosts: { 'channel.invalid': '127.0.0.1' } }) : null;
await writeFile(join(bootstrap, 'channel.json'), JSON.stringify({ ...base,
  origins: [`http://${proxy ? 'channel.invalid' : '127.0.0.1'}:${channel.address().port}`] }));
let development;
if (existsSync(join(files, 'development.json'))) {
  const pin = JSON.parse(await readFile(join(files, 'development.json'), 'utf8'));
  const delivered = await readFile(join(files, 'delivery-path'), 'utf8');
  development = createHttpsServer({ key: await readFile(join(files, 'fixture-key.pem')), cert: await readFile(join(files, 'fixture-cert.pem')) }, async (req, res) => {
    devRequests.push(req.url);
    if (!req.url.startsWith(pin.root + '/') || req.headers.authorization || req.headers.cookie) return res.writeHead(404).end();
    const relative = req.url.slice(pin.root.length + 1);
    if (!/^(bundle\/(amd64|arm64)\/manifest(?:-[0-9A-Za-z.-]+)?\.json|blobs\/sha256\/[a-f0-9]{64}|index\.json)$/.test(relative)) return res.writeHead(404).end();
    const bad = join(files, 'invalid-dev-manifest.json');
    const selected = relative.endsWith('/manifest.json') && existsSync(bad) ? bad : join(delivered, relative);
    try { res.writeHead(200).end(await readFile(selected)); }
    catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => development.listen(0, '127.0.0.1', resolve));
  if (process.env.FIXTURE_OMIT_DEV_PIN !== '1') {
    await writeFile(join(bootstrap, 'dev-channel.json'), JSON.stringify({ ...pin, origins: [`https://127.0.0.1:${development.address().port}`] }));
  }
}
const env = { ...process.env, ...(proxy && { HTTP_PROXY: proxy.url }), PF_STATION_STATE: state, POLYFORGE_DATA_DIR: join(state, 'polyforge-data'),
  XDG_CONFIG_HOME: join(state, 'polyforge-config'), PF_STATION_ORIGIN: process.env.FIXTURE_ORIGIN ?? 'https://station.example.test:8443/',
  PF_STATION_PASSWORD: 'fixture password', PF_LAUNCHER_TEST_BOOTSTRAP: bootstrap };
const bundle = join(bootstrap, 'bundle.mjs');
let gate;
if (process.env.DRIVER_GATE) {
  const root = process.env.DRIVER_GATE;
  mkdirSync(join(root, 'run'), { recursive: true });
  mkdirSync(join(root, 'etc'), { recursive: true });
  writeFileSync(join(root, 'etc/group'), 'station:x:0:\n');
  execFileSync('mount', ['--bind', join(root, 'run'), '/run']);
  gate = spawn(process.execPath, [join(bootstrap, 'engine-gate.mjs'), '--state', state, '--owner', '0:0', '--root', root],
    { stdio: ['ignore', 'ignore', 'inherit'] });
  gate.exited = new Promise(resolve => gate.once('exit', resolve));
  for (let i = 0; i < 100 && !existsSync('/run/polyforge/engine.sock'); i++) await delay(50);
}
const askControl = input => new Promise(resolve => {
  const socket = createConnection(join(state, 'components/control.sock'));
  let raw = '';
  socket.on('data', chunk => { raw += chunk; });
  socket.once('close', () => resolve(raw ? JSON.parse(raw) : null));
  socket.once('error', () => resolve(null));
  socket.write(JSON.stringify(input) + '\n');
});
const kiriPids = () => readdirSync('/proc').filter(name => /^\d+$/.test(name)).filter(pid => {
  try { return readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').slice(0, 2).some(arg => arg.startsWith(join(state, 'containers/bin') + '/')); }
  catch { return false; }
}).map(Number);
// $current / $previous in a command's arguments, or as a segment of a write or rename path: those ids of
// selection.json at the time it runs.
const resolve = args => args.map(arg => {
  if (arg !== '$current' && arg !== '$previous') return arg;
  const selection = JSON.parse(readFileSync(join(state, 'components/selection.json'), 'utf8'));
  return selection[arg.slice(1)]?.id ?? 'none';
});
const at = path => join(state, ...resolve(path.split('/')));
const cli = raw => {
  const args = resolve(raw);
  const began = Date.now();
  return new Promise(resolve => execFile(process.execPath, [bundle, ...args], { env }, (error, stdout, stderr) =>
    resolve({ code: error ? error.code : 0, stdout: stdout ? JSON.parse(stdout) : undefined,
      stderr: stderr.trim().split('\n').filter(Boolean), ms: Date.now() - began })));
};
const tsRoot = join(state, 'tailscale');
const tsPids = () => readdirSync('/proc').filter(name => /^\d+$/.test(name)).filter(pid => {
  try { return readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').includes('--statedir=' + join(tsRoot, 'state')); }
  catch { return false; }
}).map(Number);
const backend = () => new Promise(resolve => {
  let version;
  try { version = readFileSync(join(tsRoot, 'current'), 'utf8').trim(); } catch { return resolve(null); }
  execFile(join(tsRoot, 'bin', version, 'tailscale'), ['--socket=' + join(tsRoot, 'tailscaled.sock'), 'status', '--json', '--peers=false'],
    { timeout: 5000 }, (error, stdout) => { try { resolve(error ? null : JSON.parse(stdout).BackendState); } catch { resolve(null); } });
});
// The pids whose argv has all of words.
const pidsWith = words => readdirSync('/proc').filter(name => /^\d+$/.test(name)).filter(pid => {
  let argv = [];
  try { argv = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0'); } catch { return false; }
  return words.every(word => argv.includes(word));
}).map(Number);
const hubPids = () => pidsWith(['--listen', join(state, 'aihub/data')]);
let supervisor;
let diagnostics = '';
const out = [];
const background = [];
let pending = 0;
for (const step of JSON.parse(plan)) {
  if (step.do === 'mount') {
    mkdirSync(join(state, 'aihub'), { recursive: true });
    execFileSync('mount', ['-t', 'tmpfs', '-o', 'size=16m', 'tmpfs', join(state, 'aihub')]);
  } else if (step.do === 'read-only') {
    // A directory under the state made read-only in place (a bind mount over itself): a write there fails (EROFS).
    mkdirSync(at(step.path), { recursive: true });
    execFileSync('mount', ['--bind', at(step.path), at(step.path)]);
    execFileSync('mount', ['-o', 'remount,bind,ro', at(step.path)]);
  } else if (step.do === 'write') {
    mkdirSync(join(at(step.path), '..'), { recursive: true });
    writeFileSync(at(step.path), step.value, { flag: step.append ? 'a' : 'w' });
  } else if (step.do === 'start') {
    const from = diagnostics.length;
    // The real bootloader wants the supervisor lock held by its caller, as boot-station.sh does (fd 9, CONTRACT §I1.12 B1).
    mkdirSync(join(state, 'components'), { recursive: true });
    supervisor = process.env.DRIVER_LOCK === '1'
      ? spawn('sh', ['-c', 'exec 9>>"$1"; flock -n 9 || exit 1; exec "$2" "$3" boot', 'sh', join(state, 'components/supervisor.lock'),
        process.execPath, bundle], { env, stdio: ['ignore', 'ignore', 'pipe'] })
      : spawn(process.execPath, [bundle, 'boot'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    supervisor.stderr.on('data', chunk => { diagnostics += chunk; });
    supervisor.exited = new Promise(resolve => supervisor.once('exit', resolve));
    const marker = step.until ?? 'launcher ready';
    const started = step.wait === 'station' ? () => existsSync(join(state, 'polyforge-data/station.waiting'))
      : () => diagnostics.slice(from).includes(marker);
    for (let i = 0; i < 600 && !started(); i++) await delay(step.wait === 'station' ? 20 : 100);
  } else if (step.do === 'stop') {
    const began = Date.now();
    supervisor.kill('SIGTERM');
    const exit = await supervisor.exited;
    const ms = Date.now() - began;
    const hubs = hubPids().length;
    // Any process a release runs (stage 1, the hub, the station, a dev.28 daemon) that outlived stage 0.
    const left = readdirSync('/proc').filter(name => /^\d+$/.test(name)).filter(pid => {
      try { return readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').some(arg => arg.startsWith(join(state, 'components/releases') + '/')); }
      catch { return false; }
    }).map(Number);
    for (const pid of left) try { process.kill(pid, 'SIGKILL'); } catch { /* Gone already. */ }
    out.push({ step: 'stop', exit, ms, hubs, left: left.length });
  } else if (step.do === 'until') {
    const began = Date.now();
    const what = step.what ?? 'aihub';
    let status = (await cli([what, 'status'])).stdout;
    while (status?.state !== step.state && Date.now() - began < step.ms) {
      await delay(100);
      status = (await cli([what, 'status'])).stdout;
    }
    out.push({ step: 'until ' + step.state, status, ms: Date.now() - began });
  } else if (step.do === 'wait-log') {
    const began = Date.now();
    while (!diagnostics.includes(step.text) && Date.now() - began < step.ms) await delay(100);
    out.push({ step: 'wait-log', found: diagnostics.includes(step.text), ms: Date.now() - began });
  } else if (step.do === 'read') {
    let value = null;
    try { value = readFileSync(join(state, step.path), 'utf8'); } catch { /* Absent. */ }
    out.push({ step: 'read ' + step.path, value });
  } else if (step.do === 'probe') {
    // The station behind the ingress: its fixture label, or undefined.
    out.push({ step: 'probe', station: await new Promise(resolve => request({ host: '127.0.0.1', port: 30141, path: '/api/web-auth',
      headers: { host: new URL(env.PF_STATION_ORIGIN).host } }, res => {
      res.resume();
      res.once('end', () => resolve(res.statusCode === 200 ? res.headers['x-fixture-station'] : undefined));
    }).once('error', () => resolve()).end()) });
  } else if (step.do === 'download-counts') {
    out.push({ step: 'download-counts', public: publicRequests.length, dev: devRequests.length,
      blobs: devRequests.filter(path => path.includes('/blobs/sha256/')).length });
  } else if (step.do === 'public-manifest') {
    const response = await fetch(`http://127.0.0.1:${channel.address().port}${base.root}/bundle/${process.arch === 'arm64' ? 'arm64' : 'amd64'}/manifest.json`);
    const envelope = await response.json();
    const payload = JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8'));
    out.push({ step: 'public-manifest', version: payload.version, keyId: envelope.key });
  } else if (step.do === 'boot-state') {
    out.push({ step: 'boot-state', value: JSON.parse(readFileSync(join(state, 'components/boot-state.json'), 'utf8')) });
  } else if (step.do === 'procs') {
    // What stage 1's components inherited: fd 3, stage 0's variables, PF_STATION_LAUNCHER.
    const kinds = { stage1: ['station/launcher/supervise.mjs'], station: ['station/station.mjs', 'station/src.ts'], daemon: ['supervise'], hub: ['--listen'] };
    const seen = {};
    for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
      let argv;
      try { argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); } catch { continue; }
      const kind = Object.entries(kinds).find(([, words]) => words.some(word => argv.some(arg => arg.endsWith(word) || arg === word)))?.[0];
      if (!kind || !argv.some(arg => arg.includes(state))) continue;
      const environ = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
      seen[kind] = { fd3: existsSync(`/proc/${pid}/fd/3`) ? readlinkSync(`/proc/${pid}/fd/3`) : null,
        boot: environ.filter(line => line.startsWith('PF_BOOT_')).length,
        launcher: environ.find(line => line.startsWith('PF_STATION_LAUNCHER='))?.split('=')[1] ?? null };
    }
    out.push({ step: 'procs', seen });
  } else if (step.do === 'kill-all') {
    // A power loss: SIGKILL stage 0 and every process of this state volume at once.
    supervisor.kill('SIGKILL');
    for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name) && Number(name) !== process.pid)) {
      try { if (readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(state) || readFileSync(`/proc/${pid}/environ`, 'utf8').includes(`PF_STATION_STATE=${state}`)) process.kill(Number(pid), 'SIGKILL'); }
      catch { /* Gone. */ }
    }
    await supervisor.exited;
    await delay(300);
    out.push({ step: 'kill-all' });
  } else if (step.do === 'rename') {
    renameSync(at(step.from), at(step.to));
  } else if (step.do === 'wait-file') {
    // Until a file appears under the state directory (a fixture says where it got to), up to ms.
    const began = Date.now();
    while (!existsSync(join(state, step.path)) && Date.now() - began < step.ms) await delay(50);
    out.push({ step: 'wait-file ' + step.path, found: existsSync(join(state, step.path)), ms: Date.now() - began });
  } else if (step.do === 'kill-ts') {
    for (const pid of tsPids()) process.kill(pid, 'SIGKILL');
  } else if (step.do === 'pids') {
    out.push({ step: 'pids', pids: tsPids() });
  } else if (step.do === 'backend') {
    out.push({ step: 'backend', state: await backend() });
  } else if (step.do === 'poll-backend') {
    const samples = [];
    while (pending > 0) {
      samples.push(await backend());
      await delay(100);
    }
    out.push({ step: 'poll-backend', samples });
  } else if (step.do === 'raw') {
    out.push({ step: 'raw', answer: await new Promise(resolve => {
      const socket = createConnection(join(state, 'components/control.sock'));
      let raw = '';
      socket.on('data', chunk => { raw += chunk; });
      socket.once('close', () => resolve(raw ? JSON.parse(raw) : null));
      socket.once('error', () => resolve(null));
      socket.write(JSON.stringify(step.input) + '\n');
    }) });
  } else if (step.do === 'ls') {
    out.push({ step: 'ls', entries: readdirSync(tsRoot).sort().map(name => {
      const info = lstatSync(join(tsRoot, name));
      return { name, type: info.isSocket() ? 'socket' : info.isDirectory() ? 'dir' : 'file', mode: (info.mode & 0o777).toString(8) };
    }) });
  } else if (step.do === 'engine') {
    // One request on the station's pf socket (the engine): {path, body?} → {status, data} (null when nothing answers).
    out.push({ step: 'engine ' + step.path, answer: await new Promise(resolve => {
      const body = step.body === undefined ? undefined : JSON.stringify(step.body);
      request({ socketPath: join(state, 'polyforge-data/daemon.sock'), path: step.path, method: body ? 'POST' : 'GET',
        headers: body ? { 'content-type': 'application/json' } : {} }, res => {
        let raw = '';
        res.on('data', chunk => { raw += chunk; }).once('end', () => resolve({ status: res.statusCode, data: JSON.parse(raw) }));
      }).once('error', () => resolve(null)).end(body);
    }) });
  } else if (step.do === 'containers') {
    out.push({ step: 'containers ' + step.action, answer: await askControl({ command: 'containers', action: step.action }) });
  } else if (step.do === 'until-engine') {
    const began = Date.now();
    let answer = await askControl({ command: 'containers', action: 'status' });
    while (answer?.value?.state !== step.state && Date.now() - began < step.ms) {
      await delay(100);
      answer = await askControl({ command: 'containers', action: 'status' });
    }
    out.push({ step: 'until-engine ' + step.state, status: answer?.value, ms: Date.now() - began });
  } else if (step.do === 'kill-engine') {
    for (const pid of kiriPids()) process.kill(pid, 'SIGKILL');
  } else if (step.do === 'engine-pids') {
    out.push({ step: 'engine-pids', pids: kiriPids() });
  } else if (step.do === 'kill-hub') {
    for (const pid of hubPids()) process.kill(pid, 'SIGKILL');
  } else if (step.do === 'sleep') await delay(step.ms);
  else if (step.do === 'join') for (const answer of await Promise.all(background.splice(0))) out.push(answer);
  else if (step.background) {
    pending++;
    background.push(cli(step.args).then(answer => { pending--; return { step: step.args.join(' '), ...answer }; }));
  }
  else out.push({ step: step.args.join(' '), ...(await cli(step.args)) });
}
channel.close();
development?.close();
await proxy?.close();
if (gate) {
  gate.kill('SIGTERM');
  await gate.exited;
}
process.stdout.write(JSON.stringify({ out, diagnostics, ...(development && { publicRequests, devRequests }), ...(proxy && { proxied: proxy.log }) }));
