// A stand-in for the Tailscale client in the 对外访问 tests (host-remote.ts, tailscale-install.ts). test/tailscale-fixture.ts
// writes it out as `tailscale` and `tailscaled` with this node's path in its first line and the version it reports in
// place of __VERSION__. It answers the commands the station runs the way tailscale 1.104.7 does, with tailscaled's
// state kept in <dir of --socket>/fake/state.json; files in that fake/ directory steer it:
//   daemon-up       written by the fake launcher while it "runs" tailscaled; without it every command fails to connect;
//   approve         a waiting `up --json` completes (the owner logged in); machine-auth: it goes to NeedsMachineAuth until
//                   machine-approve; no-url: it never prints a login link; up-fails: it exits 1 at once;
//   https-disabled  `serve --https` prints the control server's text and an enable link and waits for https-enable;
//                   https-no-wait: it prints them and exits 1; serve-fails: serve exits 1;
//   logout-fails    `logout` exits 1; serve-status-delay: `serve status` answers (what it read first) after that many ms;
//   serve-delay     `serve --bg` waits that many ms before it stores the serve config.
// Each call's arguments (after --socket) are appended to fake/calls; a waiting `up` or `serve` writes its pid to
// fake/<command>.pid. It never stores a funnel: `serve status --json` has no AllowFunnel unless something else wrote it.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const version = '__VERSION__';
const name = basename(process.argv[1]);
const argv = process.argv.slice(2);
if (name === 'tailscaled') {
  if (argv[0] === '--version') {
    process.stdout.write(`${version}\n  tailscale commit: fixture\n`);
    process.exit(0);
  }
  process.stderr.write('fixture tailscaled does not run\n');
  process.exit(2);
}
if (argv[0] === 'version') {
  process.stdout.write(`${version}\n  tailscale commit: fixture\n  long version: ${version}-fixture\n`);
  process.exit(0);
}
const socket = /^--socket=(.+)$/.exec(argv[0] ?? '')?.[1];
if (!socket) {
  process.stderr.write('fixture tailscale needs --socket\n');
  process.exit(2);
}
const ctl = join(dirname(socket), 'fake');
mkdirSync(ctl, { recursive: true });
const args = argv.slice(1);
appendFileSync(join(ctl, 'calls'), `${args.join(' ')}\n`);
const file = join(ctl, 'state.json');
const read = () => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { backend: 'NeedsLogin' };
const write = value => writeFileSync(file, JSON.stringify(value));
const has = flag => existsSync(join(ctl, flag));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async flag => { while (!has(flag)) await sleep(25); };
const target = 'http://127.0.0.1:30141';

if (!has('daemon-up')) {
  process.stderr.write(`failed to connect to local tailscaled; it doesn't appear to be running (sudo systemctl start tailscaled ?)\n`);
  process.exit(1);
}
// slow-exit: SIGTERM is ignored (the station's SIGKILL follows 2 s later).
process.on('SIGTERM', () => { if (!has('slow-exit')) process.exit(143); });

const [command, ...rest] = args;
if (command === 'status') {
  const state = read();
  const self = state.dns ? { DNSName: `${state.dns}.`, HostName: state.hostname, UserID: 7, Online: true,
    ...(state.keyExpiry ? { KeyExpiry: state.keyExpiry } : {}), ...(state.expired ? { Expired: true } : {}) } : { DNSName: '', UserID: 0 };
  process.stdout.write(`${JSON.stringify({ Version: version, BackendState: state.backend, AuthURL: state.authUrl ?? '', Self: self,
    // As 1.104.7: without peers, User holds the self user's profile only; with peers, every peer's user too.
    ...(state.login && state.dns ? { User: { 7: { ID: 7, LoginName: state.login, DisplayName: 'Owner' },
      ...(rest.includes('--peers=false') ? {} : { 9: { ID: 9, LoginName: 'friend@example.test', DisplayName: 'Friend' } }) } } : {}),
    ...(rest.includes('--peers=false') ? {} : { Peer: {} }) }, null, 2)}\n`);
} else if (command === 'up') {
  if (!rest.includes('--json')) process.exit(2);
  const hostname = /^--hostname=(.+)$/.exec(rest.find(arg => arg.startsWith('--hostname=')) ?? '')?.[1];
  const state = read();
  state.hostname = hostname;
  state.loginServer = /^--login-server=(.+)$/.exec(rest.find(arg => arg.startsWith('--login-server=')) ?? '')?.[1];
  if (has('up-fails')) {
    process.stderr.write('backend error: fixture control server refused\n');
    process.exit(1);
  }
  const running = () => {
    const now = read();
    now.backend = 'Running';
    now.dns = `${now.hostname ?? 'polyforge'}.tail-fixture.ts.net`;
    now.login = 'owner@example.test';
    now.expired = false;
    now.keyExpiry = '2027-06-01T00:00:00Z';
    delete now.authUrl;
    write(now);
    process.stdout.write(`${JSON.stringify({ BackendState: 'Running' }, null, '\t')}\n`);
    process.exit(0);
  };
  if (state.backend === 'Running' || state.backend === 'Stopped') {
    write(state);
    running();
  }
  writeFileSync(join(ctl, 'up.pid'), String(process.pid));
  if (!has('no-url')) {
    state.authUrl = `${state.loginServer ?? 'https://login.tailscale.com'}/a/fixture0registration`;
    process.stdout.write(`${JSON.stringify({ AuthURL: state.authUrl, QR: 'data:image/png;base64,iVBORw0KGgo=', BackendState: 'NeedsLogin' }, null, '\t')}\n`);
  }
  write(state);
  await until('approve');
  if (has('machine-auth')) {
    const now = read();
    now.backend = 'NeedsMachineAuth';
    write(now);
    process.stdout.write(`${JSON.stringify({ BackendState: 'NeedsMachineAuth' }, null, '\t')}\n`);
    await until('machine-approve');
  }
  running();
} else if (command === 'serve' && rest[0] === 'status') {
  const state = read();
  if (has('serve-status-delay')) await sleep(Number(readFileSync(join(ctl, 'serve-status-delay'), 'utf8')));
  process.stdout.write(`${JSON.stringify(state.serve ?? {}, null, 2)}\n`);
} else if (command === 'serve') {
  const state = read();
  const port = /^--https?=(443|8443|80|8080)$/.exec(rest.find(arg => arg.startsWith('--http')) ?? '')?.[1];
  const https = rest.some(arg => arg.startsWith('--https='));
  if (!rest.includes('--bg') || rest.at(-1) !== target || !port || https !== (port === '443' || port === '8443')) process.exit(2);
  if (has('serve-fails')) {
    process.stderr.write('error: fixture serve failure\n');
    process.exit(1);
  }
  if (https && (has('https-disabled') || has('https-no-wait')) && !has('https-enable')) {
    writeFileSync(join(ctl, 'serve.pid'), String(process.pid));
    process.stdout.write('\nServe is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/serve?node=nFixture123\n\n');
    if (has('https-no-wait')) process.exit(1);
    await until('https-enable');
    process.stdout.write('Success.\n');
  }
  if (has('serve-delay')) await sleep(Number(readFileSync(join(ctl, 'serve-delay'), 'utf8')));
  // Each port is added beside the ones served already, as tailscale does.
  state.serve = { TCP: { ...state.serve?.TCP, [port]: https ? { HTTPS: true } : { HTTP: true } },
    Web: { ...state.serve?.Web, [`${state.dns}:${port}`]: { Handlers: { '/': { Proxy: target } } } } };
  write(state);
  process.stdout.write(`Available within your tailnet:\n\n${https ? 'https' : 'http'}://${state.dns}${port === '443' || port === '80' ? '' : `:${port}`}/\n|-- proxy ${target}\n\nServe started and running in the background.\n`);
} else if (command === 'logout') {
  if (has('logout-fails')) {
    process.stderr.write('error: fixture logout failure\n');
    process.exit(1);
  }
  write({ backend: 'NeedsLogin' });
} else {
  process.stderr.write(`fixture tailscale: unknown command ${args.join(' ')}\n`);
  process.exit(2);
}
