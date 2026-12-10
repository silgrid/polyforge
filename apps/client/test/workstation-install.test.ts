// carries: apps/client/src/shared/workstation-install.ts
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CLIENT_REMOTE_INSTALL } from '../src/shared/client-app-bridge.ts';
import type { DockerInstallOptions } from '../src/shared/client-app-bridge.ts';
import { LOCAL_ORIGIN } from '../src/shared/local-workstation-bridge.ts';
import { memoryText, TERM, WORKSTATION_COPY } from '../src/shared/workstation-copy.ts';
import {
  authorizedKeyCommand, compareHostVersions, defaultDataDir, DEFAULT_DOCKER_OPTIONS, DEFAULT_SSH_PORT, DEFAULT_SSH_USER,
  defaultResources, DOCKER_DAEMON_JSON, dockerDaemonConfig, dockerInstallOffer, dockerInstallPreview,
  dockerInstallScript, dockerOptionsIssue, draftIssue, hostKeyCheckCommand, httpsMove, INSTALLER_DIR, installAddress, installAddressIssue, installCommand,
  installerError, installerOutcome, installerProgress, installPathIssue, installPlanIssue, issueFailure, keyIssue, linkedWorkspaceDir, MIN_MEMORY_MIB, nameIssue,
  loopbackHost, osFamily, parseAddress, parseLimit, parseOrigin, parseOsRelease, parsePort, parseRemoteMarker, parseSshTarget,
  reinstallCommand, remoteIssueFailure, resourceIssue, ROOT_AUTHORIZED_KEYS, shellPath, shellQuote, splitHostAddress, splitPastedAddress,
  imageUpgradeCommand, sshAuthIssue, sshImageUpgradeScript, sshInstallScript, sshTargetIssue, validAihubOwner,
} from '../src/shared/workstation-install.ts';
import type { InstallCommandInput, RemoteMarker, WorkstationAddress, WorkstationIssue } from '../src/shared/workstation-install.ts';

const { err } = WORKSTATION_COPY;

const input: InstallCommandInput = {
  scheme: 'https', host: 'office.example.com', port: 8443, dataDir: '~/polyforge/data', workspaceDir: '/srv/pf/workspace',
  key: 'k3y', installer: { url: 'https://dl.example.net/channels/dev/installer/polyforge-host-installer-v0.3.0-dev.26.tar.gz', sha256: 'ab'.repeat(32) },
};

function command(change: Partial<InstallCommandInput> = {}): string {
  const result = installCommand({ ...input, ...change });
  assert.ok(result.ok, JSON.stringify(result));
  return result.command;
}

function address(scheme: 'https' | 'http', text: string): WorkstationAddress {
  const result = parseAddress(scheme, text);
  assert.ok(result.ok, JSON.stringify(result));
  return result;
}

// What bash makes of the words: each quoted value comes back exactly as given, with HOME expanded.
function shellWords(words: string): string[] {
  const out = execFileSync('bash', ['-c', `printf '%s\\0' ${words}`], { env: { HOME: '/home/op', PATH: process.env.PATH } });
  return out.toString('utf8').split('\0').slice(0, -1);
}

test('the install command downloads the bundle, checks its sha256, unpacks it and runs the installer with each field as its argument', () => {
  assert.equal(command(),
    "curl -fsSL --proto '=https' -o polyforge-host-installer.tar.gz 'https://dl.example.net/channels/dev/installer/polyforge-host-installer-v0.3.0-dev.26.tar.gz' && " +
    `printf '%s  %s\\n' ${'ab'.repeat(32)} polyforge-host-installer.tar.gz | sha256sum -c --quiet && ` +
    'tar -xzf polyforge-host-installer.tar.gz && cd polyforge-host-installer && ' +
    "printf '%s\\n' 'k3y' | ./install-workstation.sh --scheme https --host 'office.example.com' --port 8443 " +
    "--data-dir \"$HOME\"'/polyforge/data' --workspace-dir '/srv/pf/workspace' --key-stdin");
  assert.equal(INSTALLER_DIR, 'polyforge-host-installer');
});

test('the installer URL enters the command as given; a missing URL or a sha256 that is not 64 hex is a programming error', () => {
  const odd = command({ installer: { url: 'https://x.example/a b?c=1&d=$e', sha256: '0'.repeat(64) } });
  assert.ok(odd.startsWith("curl -fsSL --proto '=https' -o polyforge-host-installer.tar.gz 'https://x.example/a b?c=1&d=$e' && "));
  assert.ok(!odd.includes('--version'));
  for (const installer of [{ url: '', sha256: '0'.repeat(64) }, { url: 'https://x.example/i.tar.gz', sha256: '' },
    { url: 'https://x.example/i.tar.gz', sha256: 'A'.repeat(64) }, { url: 'https://x.example/i.tar.gz', sha256: '0'.repeat(63) }]) {
    assert.throws(() => installCommand({ ...input, installer }), TypeError, JSON.stringify(installer));
  }
});

test("values are single-quoted with ' written as '\\'', so quotes, $ and spaces reach the installer unchanged", () => {
  assert.equal(shellQuote("it's $HOME"), `'it'\\''s $HOME'`);
  const key = `pa's $HOME "q" \`id\` \\ end `;
  const text = command({ key, dataDir: "/srv/o'neil/$USER data", workspaceDir: "~/it's $x" });
  assert.ok(text.includes(`printf '%s\\n' 'pa'\\''s $HOME "q" \`id\` \\ end ' |`));
  assert.deepEqual(shellWords(shellQuote(key)), [key]);
  assert.deepEqual(shellWords(`${shellPath("/srv/o'neil/$USER data")} ${shellPath("~/it's $x")}`),
    ["/srv/o'neil/$USER data", "/home/op/it's $x"]);
});

test('a ~/ path becomes "$HOME" and the quoted rest, so the shell still expands the home directory', () => {
  assert.equal(shellPath('~/polyforge/data'), `"$HOME"'/polyforge/data'`);
  assert.equal(shellPath('/srv/pf'), `'/srv/pf'`);
  assert.deepEqual(shellWords(shellPath('~/polyforge/data')), ['/home/op/polyforge/data']);
  assert.ok(command({ workspaceDir: '~/polyforge/workspace/' }).includes(`--workspace-dir "$HOME"'/polyforge/workspace' `));
});

test('the command for an existing host asks for the key instead of carrying it', () => {
  const result = reinstallCommand({ ...input, key: undefined } as Omit<InstallCommandInput, 'key'>);
  assert.ok(result.ok);
  assert.ok(result.command.includes(`IFS= read -rsp 'Polyforge key: ' pf_key && printf '\\n' >&2 && printf '%s\\n' "$pf_key" | ./install-workstation.sh --scheme https`));
  assert.ok(result.command.endsWith('--key-stdin; unset pf_key'));
});

test('a pasted address with a scheme splits into the protocol select and the rest', () => {
  assert.deepEqual(splitPastedAddress('https://office.example.com:8443'), { scheme: 'https', address: 'office.example.com:8443' });
  assert.deepEqual(splitPastedAddress('  HTTP://10.0.0.5/'), { scheme: 'http', address: '10.0.0.5/' });
  assert.equal(splitPastedAddress('office.example.com'), undefined);
  assert.equal(splitPastedAddress('ftp://office.example.com'), undefined);
});

test('a connected address takes HTTP or HTTPS on any host name; a new Docker host takes HTTP only on a loopback host', () => {
  assert.deepEqual(address('http', 'office.example.com:8080'),
    { ok: true, origin: 'http://office.example.com:8080', scheme: 'http', host: 'office.example.com', port: 8080 });
  assert.deepEqual(address('http', '10.0.0.5'), { ok: true, origin: 'http://10.0.0.5', scheme: 'http', host: '10.0.0.5', port: 80 });
  assert.deepEqual(address('https', 'Office.Example.COM.:443/'),
    { ok: true, origin: 'https://office.example.com', scheme: 'https', host: 'office.example.com', port: 443 });
  assert.equal(address('https', '[::1]:9443').origin, 'https://[::1]:9443');
  assert.deepEqual(parseOrigin('HTTP://box.lan:30143'), { ok: true, origin: 'http://box.lan:30143', scheme: 'http', host: 'box.lan', port: 30143 });
  assert.ok(command({ scheme: 'http', host: 'localhost', port: 8080 }).includes('--scheme http --host \'localhost\' --port 8080 '));
  // install-workstation.sh serves a host published on a non-loopback address over HTTPS only (dev.31).
  for (const host of ['192.168.1.20', 'office.example.com', '[2001:db8::1]']) {
    assert.deepEqual(installCommand({ ...input, scheme: 'http', host }), { ok: false, code: 'invalid', field: 'address', message: err.httpRemote }, host);
    assert.equal(installPlanIssue({ scheme: 'http', host, port: 8080, dataDir: '/srv/d', workspaceDir: '/srv/w' })?.message, err.httpRemote, host);
  }
  assert.equal(err.httpRemote, '远程主机只能用 HTTPS；HTTP 只用于 localhost、127.0.0.0/8 或 ::1。');
  for (const host of ['localhost', 'box.localhost', '127.0.0.1', '127.1.2.3', '[::1]']) assert.equal(loopbackHost(host), true, host);
  for (const host of ['localhost.example.com', '10.0.0.5', '128.0.0.1', '[::]', '[::2]', '127.example.com']) assert.equal(loopbackHost(host), false, host);
});

test('the installer\'s move of an HTTP host to HTTPS: the same host and port, any spelling of the default port', () => {
  assert.equal(httpsMove('http://office.example.com:8080', 'https://office.example.com:8080'), true);
  assert.equal(httpsMove('http://10.0.0.5', 'https://10.0.0.5:80'), true);
  assert.equal(httpsMove('http://[2001:db8::1]:8080', 'https://[2001:db8::1]:8080'), true);
  for (const [from, to] of [['http://office.example.com:8080', 'https://office.example.com:8443'], ['http://office.example.com:8080', 'https://other.example.com:8080'],
    ['https://office.example.com:8080', 'https://office.example.com:8080'], ['http://office.example.com', 'https://office.example.com'],
    ['https://office.example.com:8080', 'http://office.example.com:8080'], ['nope', 'https://office.example.com']]) {
    assert.equal(httpsMove(from, to), false, `${from} ${to}`);
  }
});

test('an address must be a root origin: a path, query, fragment or credentials are refused', () => {
  for (const text of ['h.example/app/', 'h.example/x', 'h.example?x=1', 'h.example/?', 'h.example#f', 'user:pw@h.example', '@h.example',
    'h.example/./', 'h.example\\x']) {
    assert.deepEqual(parseAddress('https', text), { ok: false, code: 'invalid', field: 'address', message: err.root }, text);
  }
  for (const text of ['', '  ', 'h example', 'h.example:99999', 'h.example:abc', 'https://h.example', 'ftp://h.example']) {
    const result = parseAddress('https', text);
    assert.equal(result.ok ? '' : result.message, err.address, text);
  }
  for (const value of [undefined, 42, 'h.example', 'ws://h.example', `https://${'a'.repeat(2048)}`]) {
    assert.equal(parseOrigin(value).ok, false);
  }
});

test('a new Docker host needs the address port to equal the published port; HTTPS 443 and HTTP 80 may be left out', () => {
  assert.equal(installAddressIssue(address('https', 'h.example'), 443), undefined);
  assert.equal(installAddressIssue(address('https', 'h.example:443'), 443), undefined);
  assert.equal(installAddressIssue(address('http', 'localhost'), 80), undefined);
  assert.deepEqual(installAddressIssue(address('http', 'h.example'), 80), { ok: false, code: 'invalid', field: 'address', message: err.httpRemote });
  assert.equal(installAddressIssue(address('https', 'h.example:8443'), 8443), undefined);
  assert.deepEqual(installAddressIssue(address('https', 'h.example'), 8443),
    { ok: false, code: 'invalid', field: 'address', message: '主机地址的端口应为 8443。HTTPS 的默认端口 443 可省略。' });
  assert.equal(installAddressIssue(address('http', 'localhost:8080'), 8081)?.message, '主机地址的端口应为 8081。HTTP 的默认端口 80 可省略。');
  for (const port of [0, 65536, 1.5, Number.NaN, parsePort('8e3'), parsePort('')]) {
    assert.equal(installAddressIssue(address('https', 'h.example'), port)?.field, 'port', String(port));
  }
  assert.equal(parsePort(' 8443 '), 8443);
  assert.equal(installAddressIssue(address('https', '[::1]:443'), 443), undefined);
  assert.equal(installAddressIssue(address('http', '[::1]:8080'), 8080), undefined);
  assert.equal(installAddressIssue(address('https', 'under_score.example'), 443)?.message, err.installHost);
});

test('a new Docker host\'s address field is the host only: a typed protocol and port split off for their own fields', () => {
  assert.deepEqual(splitHostAddress(' office.example.com '), { host: 'office.example.com' });
  assert.deepEqual(splitHostAddress('198.51.100.7:9443'), { host: '198.51.100.7', port: '9443' });
  assert.deepEqual(splitHostAddress('HTTP://h.example:8080/'), { scheme: 'http', host: 'h.example', port: '8080' });
  assert.deepEqual(splitHostAddress('https://h.example'), { scheme: 'https', host: 'h.example' });
  assert.deepEqual(splitHostAddress('[2001:db8::1]:9443'), { host: '[2001:db8::1]', port: '9443' });
  // A bare IPv6 literal has no port to split; a path, an empty port or a sixth digit stays for installAddress to refuse.
  for (const text of ['2001:db8::1', 'h.example:8080/app', 'h.example:', 'h.example:123456']) {
    assert.deepEqual(splitHostAddress(text), { host: text }, text);
  }
});

test('a new Docker host\'s address is built from protocol, host and published port, so it always carries that port', () => {
  assert.deepEqual(installAddress('https', 'Office.Example.COM.', 8443),
    { ok: true, origin: 'https://office.example.com:8443', scheme: 'https', host: 'office.example.com', port: 8443 });
  assert.deepEqual(installAddress('http', '198.51.100.7', 9443),
    { ok: true, origin: 'http://198.51.100.7:9443', scheme: 'http', host: '198.51.100.7', port: 9443 });
  assert.deepEqual(installAddress('https', 'h.example', 443), { ok: true, origin: 'https://h.example', scheme: 'https', host: 'h.example', port: 443 });
  assert.equal((installAddress('http', 'h.example', 80) as WorkstationAddress).origin, 'http://h.example');
  // The old address-port mismatch cannot happen.
  for (const [scheme, port] of [['https', 8443], ['https', 443], ['http', 80], ['http', 30141]] as const) {
    const host = scheme === 'http' ? 'localhost' : 'h.example';
    assert.equal(installAddressIssue(installAddress(scheme, host, port) as WorkstationAddress, port), undefined, `${scheme} ${port}`);
  }
  // IPv6 gets its brackets and is installed so (install-workstation.sh takes the bracketed form, dev.31).
  for (const host of ['2001:DB8:0:0::1', '[2001:db8::1]']) {
    const address = installAddress('https', host, 8443) as WorkstationAddress;
    assert.equal(address.origin, 'https://[2001:db8::1]:8443', host);
    assert.equal(installAddressIssue(address, 8443), undefined, host);
  }
  assert.ok(command({ host: '[2001:db8::1]' }).includes(`--scheme https --host '[2001:db8::1]' --port 8443 `));
  // Not one the installer takes: the unspecified address, a zone. An embedded IPv4 address goes as the URL writes it, in hex.
  for (const host of ['::', 'fe80::1%25eth0']) {
    const address = installAddress('https', host, 8443);
    const issue = address.ok ? installAddressIssue(address, 8443) : address;
    assert.equal(issue?.message, err.installHost, host);
  }
  assert.equal((installAddress('https', '::ffff:192.0.2.1', 8443) as WorkstationAddress).host, '[::ffff:c000:201]');
  assert.deepEqual(installAddress('https', '  ', 8443), { ok: false, code: 'invalid', field: 'address', message: err.installHostMissing });
  for (const host of ['h.example/app', 'user@h.example', 'h.example?x', 'h.example#x']) {
    assert.equal((installAddress('https', host, 8443) as WorkstationIssue).message, err.root, host);
  }
  for (const host of ['a b', 'h.example:', 'h.example:x']) {
    assert.equal((installAddress('https', host, 8443) as WorkstationIssue).message, err.installHost, host);
  }
  for (const port of [0, 65536, 1.5, Number.NaN, parsePort(''), parsePort('8e3')]) {
    assert.deepEqual(installAddress('https', 'h.example', port), { ok: false, code: 'invalid', field: 'port', message: err.port }, String(port));
  }
});

test('install directories: absolute or ~/, not /, no control character, ":", "//", "." or ".." segment', () => {
  assert.equal(installPathIssue('~/polyforge/office/data', '~/polyforge/office/workspace'), undefined);
  assert.equal(installPathIssue('/srv/pf/data/', ' /srv/pf/workspace '), undefined);
  for (const bad of ['', 'srv/pf', '/', '~', '~/', '~user/pf', '/srv:pf', '/srv//pf', '/srv/./pf', '/srv/../pf', '/srv/..', '/srv/p\nf',
    '/srv/\u0007pf', 42]) {
    assert.equal(installPathIssue(bad, '/srv/ws')?.message, err.dataDir, JSON.stringify(bad));
    assert.equal(installPathIssue('/srv/data', bad)?.message, err.workspaceDir, JSON.stringify(bad));
  }
});

test('install directories stay clear of /run, /proc, /sys and /dev and of each other', () => {
  for (const dir of ['/run', '/run/pf', '/proc/x', '/sys', '/dev/shm/pf']) {
    assert.deepEqual(installPathIssue(dir, '/srv/ws'), { ok: false, code: 'invalid', field: 'dataDir', message: err.protected }, dir);
    assert.equal(installPathIssue('/srv/data', dir)?.field, 'workspaceDir', dir);
  }
  assert.equal(installPathIssue('/running/pf', '/devices/ws'), undefined);
  for (const [data, workspace] of [['/srv/pf', '/srv/pf'], ['/srv/pf', '/srv/pf/ws'], ['/srv/pf/ws/data', '/srv/pf/ws'],
    ['~/pf', '~/pf/'], ['~/pf', '~/pf/ws'], ['~/pf/ws/data', '~/pf/ws']]) {
    assert.deepEqual(installPathIssue(data, workspace),
      { ok: false, code: 'invalid', field: 'workspaceDir', message: err.workspaceOverlap }, `${data} ${workspace}`);
  }
  assert.equal(installPathIssue('/srv/pf', '/srv/pfx'), undefined);
  // The home directory is only known on the host, which checks the resolved paths again.
  assert.equal(installPathIssue('~/pf', '/home/op/pf/ws'), undefined);
  assert.equal(installCommand({ ...input, workspaceDir: '~/polyforge/data/ws' }).ok, false);
});

test('a new Docker host\'s data directory follows its name: ~/polyforge/<name>/data, another name another directory', () => {
  assert.equal(defaultDataDir('office'), '~/polyforge/office/data');
  assert.equal(defaultDataDir('  办公室 Linux '), '~/polyforge/办公室 Linux/data');
  assert.notEqual(defaultDataDir('Lab'), defaultDataDir('lab'));
  // What the installer refuses in a path never comes from a name: '/' and ':' become '-', a '.' or '..' name dashes.
  assert.equal(defaultDataDir('a/b:c'), '~/polyforge/a-b-c/data');
  assert.equal(defaultDataDir('.'), '~/polyforge/-/data');
  assert.equal(defaultDataDir('..'), '~/polyforge/--/data');
  assert.equal(defaultDataDir('a/../b'), '~/polyforge/a-..-b/data');
  for (const name of ['office', '办公室 Linux', 'a/b:c', '.', '..', 'x'.repeat(60), '$HOME \'q\'']) {
    const data = defaultDataDir(name)!;
    assert.equal(installPathIssue(data, linkedWorkspaceDir(data)), undefined, name);
  }
  for (const blank of ['', '   ', 'a\nb']) assert.equal(defaultDataDir(blank), undefined, JSON.stringify(blank));
});

test('the workspace directory follows the data directory as its sibling until the user edits it', () => {
  assert.equal(linkedWorkspaceDir('~/polyforge/office/data'), '~/polyforge/office/workspace');
  assert.equal(linkedWorkspaceDir('/srv/pf/data/'), '/srv/pf/workspace');
  assert.equal(linkedWorkspaceDir('/data'), '/workspace');
  assert.equal(linkedWorkspaceDir('/srv/../x'), undefined);
  assert.equal(linkedWorkspaceDir('relative'), undefined);
});

test('a key is not blank, has no control character, is at most 4096 bytes, and is never trimmed', () => {
  assert.equal(keyIssue(' k '), undefined);
  assert.equal(keyIssue('a'.repeat(4096)), undefined);
  assert.equal(keyIssue('中'.repeat(1365)), undefined);
  for (const key of ['', '   ', '\t', undefined]) assert.equal(keyIssue(key)?.message, err.key, JSON.stringify(key));
  for (const key of ['a\nb', 'a\tb', 'a\u007f', 'a\u0085', 'a'.repeat(4097), '中'.repeat(1366)]) {
    assert.equal(keyIssue(key)?.message, err.keyChars, JSON.stringify(key).slice(0, 20));
  }
  assert.ok(command({ key: ' k ' }).includes(`printf '%s\\n' ' k ' |`));
  assert.equal(installCommand({ ...input, key: 'a\nb' }).ok, false);
});

test('a name is 1–60 characters after trimming, not this Mac\'s name and not one in use', () => {
  assert.equal(nameIssue(' 办公室 Linux ', ['家里']), undefined);
  assert.equal(nameIssue('名'.repeat(60), []), undefined);
  for (const name of ['', '  ', '名'.repeat(61), 'a\u0000b', null]) assert.equal(nameIssue(name, [])?.message, err.name);
  assert.deepEqual(nameIssue(TERM.local, []), { ok: false, code: 'duplicate', field: 'name', message: err.nameTaken });
  assert.equal(nameIssue('家里 ', ['家里'])?.message, err.nameTaken);
});

test('a draft is checked in form order, its install against its address, and maps to a bridge failure', () => {
  const install = { scheme: 'https', host: 'office.example.com', port: 8443, dataDir: '~/polyforge/office/data', workspaceDir: '~/polyforge/office/workspace' } as const;
  const draft = { name: '办公室', origin: 'https://office.example.com:8443', key: 'k', install };
  const taken = { names: ['家里'], origins: ['https://home.example.com'] };
  assert.equal(draftIssue(draft, taken), undefined);
  assert.equal(draftIssue({ ...draft, install: undefined, origin: 'http://10.1.2.3:9000' }, taken), undefined);
  assert.equal(draftIssue({ ...draft, name: '家里', origin: 'bad' }, taken)?.field, 'name');
  assert.equal(draftIssue({ ...draft, origin: LOCAL_ORIGIN }, taken)?.message, err.isLocal);
  assert.deepEqual(issueFailure(draftIssue({ ...draft, origin: 'https://home.example.com/' }, taken)!),
    { ok: false, code: 'duplicate', message: err.duplicate, field: 'origin' });
  assert.equal(draftIssue({ ...draft, install: { ...install, host: 'other.example.com' } }, taken)?.message, err.address);
  assert.equal(draftIssue({ ...draft, install: { ...install, scheme: 'http' } }, taken)?.message, err.address);
  assert.deepEqual(issueFailure(draftIssue({ ...draft, install: { ...install, port: 443 } }, taken)!),
    { ok: false, code: 'invalid', message: err.portMismatch(443, 'https'), field: 'origin' });
  assert.equal(issueFailure(draftIssue({ ...draft, install: { ...install, dataDir: '/proc/pf' } }, taken)!).field, 'install');
  assert.equal(issueFailure(draftIssue({ ...draft, key: ' ' }, taken)!).field, 'key');
});

test('the copy names hosts only through TERM and never says 工作站, 客户端, Cell or 宿主机', () => {
  const texts: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'string') texts.push(value);
    else if (typeof value === 'function') texts.push(String(value('名称', 'https')));
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(WORKSTATION_COPY);
  assert.ok(texts.length > 80);
  // No exception any more (owner Q13, dev.30): the two install directories are the server's (「服务器上」).
  assert.deepEqual([WORKSTATION_COPY.dialog.dataDir, WORKSTATION_COPY.dialog.workspaceDir], ['数据目录（服务器上）', '工作空间目录（服务器上）']);
  for (const text of texts) assert.doesNotMatch(text, /工作站|客户端|Cell|宿主机/, text);
  assert.equal(WORKSTATION_COPY.dialog.httpHint, 'HTTP 会明文传输密钥，只适合内网或 VPN。');
  assert.equal(WORKSTATION_COPY.dialog.installIntro, '在 Linux amd64 机器上运行，需要 Docker 与 Compose v2。');
  assert.equal('http' in WORKSTATION_COPY.err, false);
  assert.equal(WORKSTATION_COPY.menu.add, `添加${TERM.remote}`);
});

// ---- SSH install contract ----

const sandbox = mkdtempSync(join(tmpdir(), 'pf-ssh-contract-'));
after(() => rmSync(sandbox, { recursive: true, force: true }));
let scratchCount = 0;
function scratch(name: string): string {
  const dir = join(sandbox, `${name}-${++scratchCount}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function systemTool(name: string): string | undefined {
  const found = spawnSync('sh', ['-c', `command -v ${name}`]);
  return found.status === 0 ? found.stdout.toString().trim() : undefined;
}

/** A bin directory holding `links` to the system's tools and `stubs` (name → sh body). */
function binDir(dir: string, links: readonly string[], stubs: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  for (const name of links) symlinkSync(systemTool(name)!, join(dir, name));
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
}

function markers(stdout: string): RemoteMarker[] {
  return stdout.split('\n').map(parseRemoteMarker).filter((marker): marker is RemoteMarker => marker !== undefined);
}

function nulls(file: string): string[] {
  return readFileSync(file, 'utf8').split('\0').slice(0, -1);
}

const mode = (path: string) => statSync(path).mode & 0o777;

// Records its arguments, then saves the file named by PF_TEST_SOURCE where -o points.
const curlStub = String.raw`printf '%s\0' "$@" > "$PF_TEST_LOG/curl"
prev=
for a; do [ "$prev" != -o ] || out=$a; prev=$a; done
cp "$PF_TEST_SOURCE" "$out"`;

test('installCommand and reinstallCommand carry --cpus and --memory only when given, before --key-stdin', () => {
  assert.ok(command({ cpus: 2, memoryMiB: 4096 }).endsWith(`--workspace-dir '/srv/pf/workspace' --cpus 2 --memory 4096 --key-stdin`));
  assert.ok(command({ cpus: 3 }).endsWith(`--workspace-dir '/srv/pf/workspace' --cpus 3 --key-stdin`));
  assert.ok(command({ memoryMiB: 2048 }).endsWith(`--workspace-dir '/srv/pf/workspace' --memory 2048 --key-stdin`));
  assert.ok(!command().includes('--cpus') && !command().includes('--memory'));
  const reinstall = reinstallCommand({ ...input, key: undefined, cpus: 5, memoryMiB: 22937 } as Omit<InstallCommandInput, 'key'>);
  assert.ok(reinstall.ok && reinstall.command.endsWith('--cpus 5 --memory 22937 --key-stdin; unset pf_key'));
  for (const [change, field] of [[{ cpus: 0 }, 'cpus'], [{ cpus: 1.5 }, 'cpus'], [{ memoryMiB: 2047 }, 'memoryMiB'],
    [{ memoryMiB: '4096' }, 'memoryMiB']] as const) {
    const result = installCommand({ ...input, ...change } as InstallCommandInput);
    assert.equal(result.ok ? '' : result.field, field, JSON.stringify(change));
    assert.equal(result.ok ? '' : issueFailure(result).field, 'install');
  }
  assert.equal(installPlanIssue({ scheme: 'https', host: 'h.example', port: 443, dataDir: '/srv/d', workspaceDir: '/srv/w' }), undefined);
  assert.equal(installPlanIssue({ scheme: 'https', host: '[2001:db8::1]', port: 443, dataDir: '/srv/d', workspaceDir: '/srv/w' }), undefined);
  assert.equal(installPlanIssue({ scheme: 'https', host: '[2001:0db8::1]', port: 443, dataDir: '/srv/d', workspaceDir: '/srv/w' })?.message, err.installHost);
});

test('--aihub only for aihub: true and --aihub-owner only when given, quoted, after the limits and before --key-stdin', () => {
  assert.ok(command({ aihub: true }).endsWith(`--workspace-dir '/srv/pf/workspace' --aihub --key-stdin`));
  assert.ok(command({ cpus: 2, aihub: true }).endsWith(`--cpus 2 --aihub --key-stdin`));
  assert.ok(!command().includes('--aihub'));
  // Anything but true (an old or odd page) starts nothing.
  for (const aihub of [false, 'true', 1, null]) assert.ok(!command({ aihub } as unknown as Partial<InstallCommandInput>).includes('--aihub'), String(aihub));
  const owner = `Zoë O'Brien $HOME "q" 名`;
  const text = command({ aihub: true, aihubOwner: owner });
  assert.ok(text.endsWith(`--aihub --aihub-owner ${shellQuote(owner)} --key-stdin`));
  assert.deepEqual(shellWords(shellQuote(owner)), [owner]);
  const reinstall = reinstallCommand({ ...input, key: undefined, aihub: true } as Omit<InstallCommandInput, 'key'>);
  assert.ok(reinstall.ok && reinstall.command.endsWith('--aihub --key-stdin; unset pf_key'));
  const script = sshInstallScript({ ...input, key: undefined, aihubOwner: 'Ann Lee' } as Omit<InstallCommandInput, 'key'>);
  assert.ok(script.ok && script.script.includes(`--workspace-dir '/srv/pf/workspace' --aihub-owner 'Ann Lee' --key-stdin`));
  // The owner comes from the app, never the user: one the installer refuses is a programming error.
  for (const bad of ['', ' ', 'a\nb', '--x', 'x'.repeat(257)]) {
    assert.throws(() => installCommand({ ...input, aihubOwner: bad }), TypeError, JSON.stringify(bad));
  }
});

test('a 开发版 app\'s installer runs with --dev, just before --key-stdin; any other app\'s never', () => {
  const dev = { ...input.installer, dev: true as const };
  assert.ok(command({ installer: dev, aihub: true }).endsWith(`--aihub --dev --key-stdin`));
  assert.ok(!command().includes('--dev'));
  for (const odd of [false, 'true', 1]) {
    assert.ok(!command({ installer: { ...input.installer, dev: odd } } as unknown as Partial<InstallCommandInput>).includes('--dev'), String(odd));
  }
  const reinstall = reinstallCommand({ ...input, key: undefined, installer: dev } as Omit<InstallCommandInput, 'key'>);
  assert.ok(reinstall.ok && reinstall.command.endsWith('--dev --key-stdin; unset pf_key'));
  const script = sshInstallScript({ ...input, key: undefined, installer: dev } as Omit<InstallCommandInput, 'key'>);
  assert.ok(script.ok && script.script.includes(`--workspace-dir '/srv/pf/workspace' --dev --key-stdin`));
});

test('validAihubOwner takes what install-workstation.sh takes as --aihub-owner', () => {
  const longest = `${'名'.repeat(85)}x`;
  assert.equal(new TextEncoder().encode(longest).length, 256);
  const names: [string, boolean][] = [
    ['Ann Lee', true], ['  Ann  ', true], [`Zoë O'Brien $HOME "q" \\ \`id\``, true], ['-a', true], [longest, true],
    ['', false], ['   ', false], ['a\tb', false], ['a\nb', false], ['a\x7f', false], [`${longest}x`, false],
  ];
  for (const [name, valid] of names) assert.equal(validAihubOwner(name), valid, JSON.stringify(name));
  // Refused here and by the installer as a missing value; stricter here: C1 controls and Unicode-only blanks.
  for (const name of ['--x', 'a\u0085b', '　', undefined, 3]) assert.equal(validAihubOwner(name), false, JSON.stringify(name));
  // The installer itself, stopped right after its argument checks by a uname that is not Linux.
  const dir = scratch('aihub-owner');
  const bin = binDir(join(dir, 'bin'), [], { uname: 'echo Stub stub' });
  const installer = new URL('../../workstation/install-workstation.sh', import.meta.url).pathname;
  for (const [name, valid] of names) {
    const run = spawnSync('bash', [installer, '--scheme', 'http', '--host', 'localhost', '--port', '80', '--data-dir', join(dir, 'd'),
      '--workspace-dir', join(dir, 'w'), '--key', 'k', '--aihub', '--aihub-owner', name], { env: { PATH: `${bin}:${process.env.PATH}` } });
    const said = run.stderr.toString();
    assert.equal(run.status, 1, said);
    assert.equal(said.includes('the installer supports Linux amd64'), valid, `${JSON.stringify(name)}: ${said}`);
  }
});

test('the installer\'s AIHub line: running, failed with a code, or none; only a finished install counts as finished', () => {
  assert.deepEqual(installerOutcome(['Workstation available at https://h:8443/app/', 'AIHub: running', 'Resources: cpus=2 memory=4096m']),
    { finished: true, aihub: { running: true } });
  assert.deepEqual(installerOutcome(['AIHub: failed aihub-default-cell-taken\r', 'Resources: cpus=2 memory=4096m']),
    { finished: true, aihub: { running: false, code: 'aihub-default-cell-taken' } });
  assert.deepEqual(installerOutcome(['Resources: cpus=2 memory=4096m']), { finished: true });
  assert.deepEqual(installerOutcome(['Starting the built-in AIHub...']), { finished: false });
  for (const line of ['AIHub: failed', 'AIHub: failed Not A Code', 'AIHub: stopped', 'echo AIHub: running', 'AIHub: failed a b']) {
    assert.equal(installerOutcome([line]).aihub, undefined, line);
  }
  // The lines the installer prints, word for word.
  const script = readFileSync(new URL('../../workstation/install-workstation.sh', import.meta.url), 'utf8');
  assert.ok(script.includes(`printf 'AIHub: running\\n'`) && script.includes(`printf 'AIHub: failed %s\\n' "$aihub_code"`));
  assert.ok(script.includes(`aihub_code='aihub-start-failed'`));
  assert.deepEqual(installerOutcome(['AIHub: failed aihub-start-failed']).aihub, { running: false, code: 'aihub-start-failed' });
});

test('the default limits are 70 % of the machine, rounded down, at least one CPU and 2048 MiB, as the installer\'s', () => {
  assert.deepEqual(defaultResources({ cpus: 8, memoryMiB: 32768 }), { cpus: 5, memoryMiB: 22937 });
  assert.deepEqual(defaultResources({ cpus: 10, memoryMiB: 16384 }), { cpus: 7, memoryMiB: 11468 });
  // Under 2926 MiB 70 % falls below the installer's floor: the page shows the 2048 it uses (SI: 2500 MiB → 2048).
  assert.deepEqual(defaultResources({ cpus: 1, memoryMiB: 2048 }), { cpus: 1, memoryMiB: MIN_MEMORY_MIB });
  assert.deepEqual(defaultResources({ cpus: 3, memoryMiB: 2500 }), { cpus: 2, memoryMiB: 2048 });
  assert.deepEqual(defaultResources({ cpus: 3, memoryMiB: 1000 }), { cpus: 2, memoryMiB: 2048 });
  assert.deepEqual(defaultResources({ cpus: 2, memoryMiB: 2926 }), { cpus: 1, memoryMiB: 2048 });
  assert.deepEqual(defaultResources({ cpus: 2, memoryMiB: 2927 }), { cpus: 1, memoryMiB: 2048 });
  assert.deepEqual(defaultResources({ cpus: 2, memoryMiB: 2928 }), { cpus: 1, memoryMiB: 2049 });
  // The default is always a value the checks accept.
  for (const memoryMiB of [512, 2048, 2925, 2926, 4096]) assert.equal(resourceIssue(defaultResources({ cpus: 4, memoryMiB })), undefined);
  assert.equal(memoryText(512), '512 MiB');
  assert.equal(memoryText(1024), '1 GiB');
  assert.equal(memoryText(11468), '11.2 GiB');
  assert.equal(memoryText(32768), '32 GiB');
  assert.equal(parseLimit(''), undefined);
  assert.equal(parseLimit('  '), undefined);
  assert.equal(parseLimit(' 4 '), 4);
  for (const text of ['4.5', '-1', '1e3', 'x', '1234567890']) assert.ok(Number.isNaN(parseLimit(text)), text);
});

test('resourceIssue: whole CPUs from 1 and whole MiB from 2048, within the machine when its totals are known', () => {
  const copy = WORKSTATION_COPY.resources.err;
  assert.equal(MIN_MEMORY_MIB, 2048);
  assert.equal(resourceIssue({}), undefined);
  assert.equal(resourceIssue({ cpus: 1, memoryMiB: 2048 }), undefined);
  for (const cpus of [0, -1, 1.5, '2', Number.NaN, null]) {
    assert.deepEqual(resourceIssue({ cpus }), { ok: false, code: 'invalid', field: 'cpus', message: 'CPU 上限须为正整数。' }, String(cpus));
  }
  for (const memoryMiB of [2047, 4096.5, '4096', null]) {
    assert.equal(resourceIssue({ memoryMiB })?.message, '内存上限须为不小于 2048 的整数（MiB）。', String(memoryMiB));
  }
  const max = { cpus: 8, memoryMiB: 32768 };
  assert.equal(resourceIssue({ cpus: 8, memoryMiB: 32768 }, max), undefined);
  assert.equal(resourceIssue({ cpus: 9 }, max)?.message, 'CPU 上限须为 1 到 8 之间的整数。');
  assert.equal(resourceIssue({ memoryMiB: 32769 }, max)?.message, copy.memory(2048, 32768));
  assert.equal(copy.memory(2048, 32768), '内存上限须为 2048 到 32768 之间的整数（MiB）。');
  assert.deepEqual(resourceIssue({ memoryMiB: 2048 }, { cpus: 1, memoryMiB: 1900 }),
    { ok: false, code: 'invalid', field: 'memoryMiB', message: '内存只有 1.9 GiB，不够设置上限（至少 2048 MiB）。' });
  assert.equal(resourceIssue({ cpus: 1 }, { cpus: 1, memoryMiB: 1900 }), undefined);
});

test('sshInstallScript downloads into a private directory, runs the installer like the manual command with the key on stdin, then cleans up', () => {
  const dir = scratch('ssh-install');
  const home = join(dir, 'home');
  const log = join(dir, 'log');
  const bundle = join(dir, 'bundle', INSTALLER_DIR);
  mkdirSync(home);
  mkdirSync(log);
  mkdirSync(bundle, { recursive: true });
  writeFileSync(join(bundle, 'install-workstation.sh'), String.raw`printf '%s\0' "$@" > "$PF_TEST_LOG/args"
IFS= read -r key
printf '%s' "$key" > "$PF_TEST_LOG/key"
echo 'Workstation available at https://office.example.com:8443/app/'
`);
  const tarball = join(dir, 'installer.tar.gz');
  execFileSync('tar', ['-czf', tarball, '-C', join(dir, 'bundle'), INSTALLER_DIR]);
  const bin = binDir(join(dir, 'bin'), [], { id: 'echo 0', curl: curlStub });
  const url = "https://dl.example.net/a'b c.tar.gz?x=$y";
  const installer = { url, sha256: createHash('sha256').update(readFileSync(tarball)).digest('hex') };
  const result = sshInstallScript({ ...input, key: undefined, installer, dataDir: "~/o'neil $USER data", cpus: 3, memoryMiB: 4096 } as Omit<InstallCommandInput, 'key'>);
  assert.ok(result.ok, JSON.stringify(result));
  assert.ok(result.script.startsWith('set -eu\nexport LC_ALL=C\n[ "$(id -u)" = 0 ] || {'));
  // The key waits in stdin through the download: curl and tar read /dev/null, the installer reads the key.
  const run = spawnSync('sh', ['-c', result.script], {
    input: 'k3y $x \'q\'\n', env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, PF_TEST_LOG: log, PF_TEST_SOURCE: tarball },
  });
  assert.equal(run.status, 0, run.stderr.toString());
  const found = markers(run.stdout.toString());
  assert.equal(found[0].type, 'pgid');
  assert.deepEqual(found.slice(1), [{ type: 'phase', phase: 'download' }, { type: 'phase', phase: 'install' }]);
  assert.ok(run.stdout.toString().includes('Workstation available at https://office.example.com:8443/app/'));
  assert.deepEqual(nulls(join(log, 'args')), [
    '--scheme', 'https', '--host', 'office.example.com', '--port', '8443', '--data-dir', `${home}/o'neil $USER data`,
    '--workspace-dir', '/srv/pf/workspace', '--cpus', '3', '--memory', '4096', '--key-stdin',
  ]);
  assert.equal(readFileSync(join(log, 'key'), 'utf8'), 'k3y $x \'q\'');
  const curl = nulls(join(log, 'curl'));
  assert.ok(curl.includes(url) && curl.includes('=https'), curl.join(' '));
  assert.deepEqual(readdirSync(join(home, '.cache', 'polyforge')), []);
  // The arguments are installCommand's, word for word.
  const manual = installCommand({ ...input, installer, dataDir: "~/o'neil $USER data", cpus: 3, memoryMiB: 4096 });
  assert.ok(manual.ok);
  assert.ok(result.script.includes(manual.command.slice(manual.command.indexOf('--scheme'))));
});

test('a downloaded bundle whose sha256 differs stops both the SSH install and the manual command before the installer runs', () => {
  const dir = scratch('ssh-install-sha');
  const home = join(dir, 'home');
  const log = join(dir, 'log');
  const bundle = join(dir, 'bundle', INSTALLER_DIR);
  mkdirSync(home);
  mkdirSync(log);
  mkdirSync(bundle, { recursive: true });
  writeFileSync(join(bundle, 'install-workstation.sh'), 'echo ran > "$PF_TEST_LOG/ran"\n', { mode: 0o755 });
  const tarball = join(dir, 'installer.tar.gz');
  execFileSync('tar', ['-czf', tarball, '-C', join(dir, 'bundle'), INSTALLER_DIR]);
  const bin = binDir(join(dir, 'bin'), [], { id: 'echo 0', curl: curlStub });
  const installer = { url: 'https://dl.example.net/i.tar.gz', sha256: 'f'.repeat(64) };
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, PF_TEST_LOG: log, PF_TEST_SOURCE: tarball };
  const result = sshInstallScript({ ...input, key: undefined, installer } as Omit<InstallCommandInput, 'key'>);
  assert.ok(result.ok);
  const run = spawnSync('sh', ['-c', result.script], { input: 'k3y\n', env });
  assert.notEqual(run.status, 0);
  assert.equal(existsSync(join(log, 'ran')), false);
  const manual = installCommand({ ...input, installer });
  assert.ok(manual.ok);
  const work = join(dir, 'manual');
  mkdirSync(work);
  const typed = spawnSync('bash', ['-c', manual.command], { cwd: work, env });
  assert.notEqual(typed.status, 0);
  assert.equal(existsSync(join(log, 'ran')), false);
  // With the right sha256 the same manual command runs the installer.
  const good = installCommand({ ...input, installer: { ...installer, sha256: createHash('sha256').update(readFileSync(tarball)).digest('hex') } });
  assert.ok(good.ok);
  rmSync(join(work, 'polyforge-host-installer.tar.gz'), { force: true });
  assert.equal(spawnSync('bash', ['-c', good.command], { cwd: work, env }).status, 0);
  assert.equal(existsSync(join(log, 'ran')), true);
});

test('sshInstallScript stops before downloading when the login is not root, and checks its input like installCommand', () => {
  const dir = scratch('ssh-install-user');
  const log = join(dir, 'log');
  mkdirSync(log);
  const bin = binDir(join(dir, 'bin'), [], { id: 'echo 1000', curl: curlStub });
  const result = sshInstallScript({ ...input, key: undefined } as Omit<InstallCommandInput, 'key'>);
  assert.ok(result.ok);
  const run = spawnSync('sh', ['-c', result.script], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, PF_TEST_LOG: log } });
  assert.equal(run.status, 3);
  assert.deepEqual(markers(run.stdout.toString()), [{ type: 'error', code: 'not-root' }]);
  assert.equal(existsSync(join(log, 'curl')), false);
  assert.equal(sshInstallScript({ ...input, key: undefined, port: 0 } as Omit<InstallCommandInput, 'key'>).ok, false);
  assert.equal(sshInstallScript({ ...input, key: undefined, memoryMiB: 100 } as Omit<InstallCommandInput, 'key'>).ok, false);
  assert.throws(() => sshInstallScript({ ...input, key: undefined, installer: { url: '', sha256: '0'.repeat(64) } } as Omit<InstallCommandInput, 'key'>), TypeError);
});

const publicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq8w0Yb3dGQh5cN0bYcVbqKXv3rU5o2mGvO8Q2c3pXy polyforge-mac-20261201';
const blob = publicKey.split(' ')[1];

test('authorizedKeyCommand adds the key to /root/.ssh/authorized_keys once, 0700 / 0600, in sh, bash and zsh', () => {
  const line = authorizedKeyCommand(publicKey);
  assert.equal(ROOT_AUTHORIZED_KEYS, '/root/.ssh/authorized_keys');
  assert.equal(line, 'mkdir -p /root/.ssh && chmod 700 /root/.ssh && touch /root/.ssh/authorized_keys && ' +
    `chmod 600 /root/.ssh/authorized_keys && grep -qF '${blob}' /root/.ssh/authorized_keys || ` +
    `printf '\\n%s\\n' '${publicKey}' >> /root/.ssh/authorized_keys`);
  const keys = (file: string) => readFileSync(file, 'utf8').split('\n').filter(Boolean);
  for (const shell of ['sh', 'bash', 'zsh'].filter(name => systemTool(name))) {
    const run = (ssh: string) => execFileSync(shell, ['-c', line.replaceAll('/root/.ssh', ssh)]);
    // A new directory: created, then the same line twice leaves one key.
    const fresh = join(scratch(`keys-${shell}`), '.ssh');
    run(fresh);
    run(fresh);
    assert.deepEqual(keys(join(fresh, 'authorized_keys')), [publicKey], shell);
    assert.equal(mode(fresh), 0o700, shell);
    assert.equal(mode(join(fresh, 'authorized_keys')), 0o600, shell);
    // An existing file whose last line has no newline keeps that line; loose modes are tightened.
    const loose = join(scratch(`keys-${shell}`), '.ssh');
    mkdirSync(loose, { mode: 0o755 });
    writeFileSync(join(loose, 'authorized_keys'), 'ssh-ed25519 AAAAother admin@laptop', { mode: 0o644 });
    run(loose);
    assert.deepEqual(keys(join(loose, 'authorized_keys')), ['ssh-ed25519 AAAAother admin@laptop', publicKey], shell);
    assert.equal(mode(loose), 0o700, shell);
    assert.equal(mode(join(loose, 'authorized_keys')), 0o600, shell);
    // The same key under another comment is not added again.
    const same = join(scratch(`keys-${shell}`), '.ssh');
    mkdirSync(same);
    writeFileSync(join(same, 'authorized_keys'), `ssh-ed25519 ${blob} old-comment\n`);
    run(same);
    assert.equal(readFileSync(join(same, 'authorized_keys'), 'utf8'), `ssh-ed25519 ${blob} old-comment\n`, shell);
  }
  for (const bad of ["ssh-ed25519 AAAA' x", 'ssh-ed25519', 'ssh-dss AAAA x', `${publicKey}\n`, 'ssh-ed25519 AAAA x y', `${publicKey};id`]) {
    assert.throws(() => authorizedKeyCommand(bad), TypeError, JSON.stringify(bad));
  }
});

test('compareHostVersions: the release order of release-order.mjs; anything that is no release tag is unknown', () => {
  const app = 'v0.3.0-dev.21';
  for (const [host, against, expected] of [
    ['v0.3.0-dev.20', app, 'older'], ['v0.3.0-dev.21', app, 'same'], ['v0.3.0-dev.22', app, 'newer'],
    ['v0.3.0', app, 'newer'], ['v0.3.0-dev.99', 'v0.3.0', 'older'], ['v0.3.0', 'v0.3.0', 'same'],
    ['v0.2.9', 'v0.3.0-dev.1', 'older'], ['v0.10.0', 'v0.9.9', 'newer'], ['v1.0.0-dev.2', 'v0.99.99', 'newer'],
    ['v0.3.0-gmi.2', 'v0.3.0-gmi.1', 'newer'], ['v0.3.0-gmi.1', 'v0.3.0', 'older'],
    ['v0.3.0-rc.1', 'v0.3.0-dev.31', 'newer'], ['v0.3.0-dev.31', 'v0.3.0-rc.1', 'older'], ['v0.3.0-rc.1', 'v0.3.0', 'older'],
    ['v0.3.0-rc.3.1', 'v0.3.0-rc.3', 'newer'], ['v0.3.0-rc.3.1', 'v0.3.0-rc.4', 'older'],
    ['v0.3.0-rc.4.dev.1', 'v0.3.0-rc.4', 'older'], ['v0.3.0-rc.4.dev.2', 'v0.3.0-rc.4.dev.1', 'newer'],
    ['v0.3.0-rc.4.dev.1', 'v0.3.0-rc.3', 'newer'], ['v0.3.1.dev.1', 'v0.3.1', 'older'], ['v0.3.1.dev.1', 'v0.3.0', 'newer'],
    [undefined, app, 'unknown'], ['latest', app, 'unknown'], ['v0.3.0-beta.1', 'v0.3.0', 'unknown'], ['0.3.0', 'v0.3.0', 'unknown'],
    ['v0.3.0-rc.3.2', 'v0.3.0', 'unknown'], ['v0.3.0', 'garbage', 'unknown'], ['v99999999999999999999.0.0', 'v99999999999999999998.0.0', 'newer'],
  ] as const) {
    assert.equal(compareHostVersions(host, against), expected, `${host} vs ${against}`);
  }
});

// The release order of packages/shared/src/release-order.mjs: every pair compares by position.
const RELEASE_ORDER = ['0.2.9', '0.3.0-dev.9', '0.3.0-dev.10', '0.3.0-dev.31', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.3.1',
  '0.3.0-rc.4.dev.1', '0.3.0-rc.4.dev.2', '0.3.0-rc.4', '0.3.0-rc.10', '0.3.0.dev.1', '0.3.0', '0.3.1-dev.1', '0.3.1-rc.1', '0.3.1', '0.10.0'];
test('compareHostVersions follows the release order dev.N < rc.N < rc.N+1.dev.M < rc.N+1 < X.dev.M < X.Y.Z', { timeout: 10_000 }, () => {
  const word = { [-1]: 'older', 0: 'same', 1: 'newer' } as const;
  for (let i = 0; i < RELEASE_ORDER.length; i++) {
    for (let j = 0; j < RELEASE_ORDER.length; j++) {
      assert.equal(compareHostVersions(`v${RELEASE_ORDER[i]}`, `v${RELEASE_ORDER[j]}`), word[Math.sign(i - j) as -1 | 0 | 1],
        `${RELEASE_ORDER[i]} vs ${RELEASE_ORDER[j]}`);
    }
  }
});

test('an SSH target: host lowercased without a trailing dot or brackets, port 1–65535, a plain user name', () => {
  assert.equal(DEFAULT_SSH_USER, 'root');
  assert.equal(DEFAULT_SSH_PORT, 22);
  assert.deepEqual(parseSshTarget({ host: ' Office.Example.COM. ', port: 22, user: ' root ' }),
    { ok: true, host: 'office.example.com', port: 22, user: 'root' });
  assert.deepEqual(parseSshTarget({ host: '10.0.0.5', port: 2222, user: 'root' }), { ok: true, host: '10.0.0.5', port: 2222, user: 'root' });
  assert.equal((parseSshTarget({ host: '[::1]', port: 22, user: 'root' }) as { host: string }).host, '::1');
  assert.equal((parseSshTarget({ host: '2001:DB8:0:0::1', port: 22, user: 'root' }) as { host: string }).host, '2001:db8::1');
  for (const host of ['', '  ', 'a b', 'user@host', 'host:22', '999.1.1.1', 'fe80::1%eth0', 'under_score', 'https://h.example', 42]) {
    assert.deepEqual(sshTargetIssue({ host, port: 22, user: 'root' }),
      { ok: false, code: 'invalid', field: 'sshHost', message: WORKSTATION_COPY.ssh.err.host }, String(host));
  }
  for (const port of [0, 65536, 22.5, '22', Number.NaN]) {
    assert.equal(sshTargetIssue({ host: 'h.example', port, user: 'root' })?.field, 'sshPort', String(port));
  }
  for (const user of ['', '-oProxyCommand', 'a b', 'root;id', 'x'.repeat(33), undefined]) {
    assert.equal(sshTargetIssue({ host: 'h.example', port: 22, user })?.message, WORKSTATION_COPY.ssh.err.user, String(user));
  }
  assert.equal(sshTargetIssue({ host: 'h.example', port: 22, user: 'deploy.bot-1' }), undefined);
  assert.deepEqual(remoteIssueFailure(sshTargetIssue({ host: '', port: 22, user: 'root' })!),
    { ok: false, code: 'invalid', message: WORKSTATION_COPY.ssh.err.host, field: 'sshHost' });
  assert.equal(sshAuthIssue({ method: 'key' }), undefined);
  assert.equal(sshAuthIssue({ method: 'password', password: ' p w ' }), undefined);
  for (const auth of [{ method: 'password', password: '' }, { method: 'password', password: '   ' }, { method: 'password' },
    { method: 'password', password: 'x'.repeat(4097) }, { method: 'agent' }, null, 'key']) {
    assert.equal(sshAuthIssue(auth)?.field, 'password', JSON.stringify(auth));
  }
  assert.equal(hostKeyCheckCommand('ssh-ed25519'), 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub');
  assert.equal(hostKeyCheckCommand('ecdsa-sha2-nistp256'), 'ssh-keygen -lf /etc/ssh/ssh_host_ecdsa_key.pub');
  assert.equal(hostKeyCheckCommand('rsa-sha2-512'), 'ssh-keygen -lf /etc/ssh/ssh_host_rsa_key.pub');
  assert.equal(hostKeyCheckCommand('toString'), undefined);
  assert.equal(hostKeyCheckCommand('ssh-dss'), undefined);
});

test('Docker options: data-root absolute and clear of /run, /proc, /sys, /dev; log size like 10m; 1–100 files', () => {
  assert.deepEqual(DEFAULT_DOCKER_OPTIONS, { dataRoot: '/var/lib/docker', logMaxSize: '10m', logMaxFile: 3 });
  assert.equal(dockerOptionsIssue(DEFAULT_DOCKER_OPTIONS), undefined);
  const copy = WORKSTATION_COPY.docker.err;
  for (const dataRoot of ['', 'docker', '~/docker', '/', '/a//b', '/a/../b', '/a/./b', '/a:b', '/a\nb']) {
    assert.deepEqual(dockerOptionsIssue({ ...DEFAULT_DOCKER_OPTIONS, dataRoot }),
      { ok: false, code: 'invalid', field: 'dataRoot', message: copy.dataRoot }, JSON.stringify(dataRoot));
  }
  for (const dataRoot of ['/run/docker', '/proc', '/dev/shm/d']) {
    assert.equal(dockerOptionsIssue({ ...DEFAULT_DOCKER_OPTIONS, dataRoot })?.message, err.protected, dataRoot);
  }
  for (const logMaxSize of ['', '10', '10mb', '0m', '10M', '123456m']) {
    assert.equal(dockerOptionsIssue({ ...DEFAULT_DOCKER_OPTIONS, logMaxSize })?.field, 'logMaxSize', logMaxSize);
  }
  for (const logMaxFile of [0, 101, 1.5, Number.NaN]) {
    assert.equal(dockerOptionsIssue({ ...DEFAULT_DOCKER_OPTIONS, logMaxFile })?.field, 'logMaxFile', String(logMaxFile));
  }
  const config = dockerDaemonConfig({ dataRoot: '/data/docker/', logMaxSize: '20m', logMaxFile: 5 });
  assert.ok(config.endsWith('}\n'));
  // log-opts values are strings: Docker refuses numbers there. No registry mirror is configured.
  assert.deepEqual(JSON.parse(config),
    { 'data-root': '/data/docker', 'log-driver': 'json-file', 'log-opts': { 'max-size': '20m', 'max-file': '5' } });
});

test('the Docker preview lists the exact commands in order and daemon.json; the script runs those commands', () => {
  const preview = dockerInstallPreview(DEFAULT_DOCKER_OPTIONS);
  assert.ok(preview.ok);
  const content = dockerDaemonConfig(DEFAULT_DOCKER_OPTIONS);
  assert.deepEqual(preview.config, { path: DOCKER_DAEMON_JSON, content });
  assert.equal(DOCKER_DAEMON_JSON, '/etc/docker/daemon.json');
  assert.deepEqual(preview.commands, [
    'mkdir -p /etc/docker',
    '[ ! -e /etc/docker/daemon.json ] || mv /etc/docker/daemon.json "/etc/docker/daemon.json.bak-$(date -u +%Y%m%dT%H%M%SZ)"',
    `printf '%s' ${shellQuote(content)} > /etc/docker/daemon.json`,
    'dir=$(mktemp -d)',
    `curl -fsSL --proto '=https' --max-time 300 https://get.docker.com -o "$dir/get-docker.sh" </dev/null`,
    'sh "$dir/get-docker.sh" </dev/null',
    'systemctl enable --now docker',
    'docker version',
    'docker compose version',
  ]);
  const script = dockerInstallScript(DEFAULT_DOCKER_OPTIONS);
  assert.ok(script.ok);
  let from = 0;
  for (const line of preview.commands) {
    const at = script.script.indexOf(`\n${line}\n`, from);
    assert.ok(at >= from, line);
    from = at + line.length;
  }
  const bad = { ...DEFAULT_DOCKER_OPTIONS, dataRoot: 'relative' };
  assert.deepEqual(dockerInstallPreview(bad), dockerOptionsIssue(bad));
  assert.deepEqual(dockerInstallScript(bad), dockerOptionsIssue(bad));
});

/** Runs dockerInstallScript with /etc/docker moved into the sandbox and only stub tools on PATH. */
function runDockerScript(options: DockerInstallOptions, setup: { docker?: boolean; existing?: string; uid?: number } = {}) {
  const dir = scratch('docker');
  const etc = join(dir, 'etc-docker');
  const log = join(dir, 'log');
  mkdirSync(log);
  if (setup.existing !== undefined) {
    mkdirSync(etc);
    writeFileSync(join(etc, 'daemon.json'), setup.existing);
  }
  const source = join(dir, 'get-docker.sh');
  // A stand-in for get.docker.com: sees daemon.json as the packages would, then "installs" a docker command.
  writeFileSync(source, String.raw`echo "$0" > "$PF_TEST_LOG/script"
cp "$PF_TEST_ETC/daemon.json" "$PF_TEST_LOG/daemon-at-install"
printf '#!/bin/sh\necho "docker $*" >> "$PF_TEST_LOG/steps"\n' > "$PF_TEST_BIN/docker"
chmod 755 "$PF_TEST_BIN/docker"
echo get-docker >> "$PF_TEST_LOG/steps"
`);
  const bin = binDir(join(dir, 'bin'), ['sh', 'mkdir', 'mv', 'date', 'mktemp', 'rm', 'cut', 'cat', 'chmod', 'cp'], {
    id: `echo ${setup.uid ?? 0}`,
    curl: curlStub,
    systemctl: 'echo "systemctl $*" >> "$PF_TEST_LOG/steps"',
    ...setup.docker && { docker: 'echo "docker $*" >> "$PF_TEST_LOG/steps"' },
  });
  const built = dockerInstallScript(options);
  assert.ok(built.ok);
  assert.ok(built.script.includes('/etc/docker/daemon.json'));
  const run = spawnSync('sh', ['-c', built.script.replaceAll('/etc/docker', etc)], {
    env: { PATH: bin, PF_TEST_LOG: log, PF_TEST_SOURCE: source, PF_TEST_ETC: etc, PF_TEST_BIN: bin },
  });
  const steps = existsSync(join(log, 'steps')) ? readFileSync(join(log, 'steps'), 'utf8').split('\n').filter(Boolean) : [];
  return { run, etc, log, steps, stdout: run.stdout.toString() };
}

test('installing Docker writes daemon.json before the packages, then runs get.docker.com, enables the service and checks it', () => {
  const options = { dataRoot: "/srv/it's docker", logMaxSize: '10m', logMaxFile: 3 };
  const { run, etc, log, steps, stdout } = runDockerScript(options, { existing: '{"registry-mirrors":["https://m.example"]}' });
  assert.equal(run.status, 0, run.stderr.toString());
  const found = markers(stdout);
  assert.equal(found[0].type, 'pgid');
  assert.deepEqual(found.slice(1).map(marker => marker.type === 'phase' && marker.phase), ['config', 'download', 'install', 'start', 'verify']);
  assert.deepEqual(steps, ['get-docker', 'systemctl enable --now docker', 'docker version', 'docker compose version']);
  const content = dockerDaemonConfig(options);
  assert.equal(readFileSync(join(etc, 'daemon.json'), 'utf8'), content);
  assert.equal(readFileSync(join(log, 'daemon-at-install'), 'utf8'), content);
  assert.equal(JSON.parse(content)['data-root'], "/srv/it's docker");
  // A leftover daemon.json (Docker itself is not there) is kept aside, not lost.
  const backups = readdirSync(etc).filter(name => /^daemon\.json\.bak-\d{8}T\d{6}Z$/.test(name));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(etc, backups[0]), 'utf8'), '{"registry-mirrors":["https://m.example"]}');
  // The download directory is removed on exit.
  const downloaded = readFileSync(join(log, 'script'), 'utf8').trim();
  assert.ok(downloaded.endsWith('/get-docker.sh'));
  assert.equal(existsSync(downloaded), false);
});

test('a server that has Docker, or a login that is not root, is left untouched', () => {
  const present = runDockerScript(DEFAULT_DOCKER_OPTIONS, { docker: true, existing: '{"debug":true}' });
  assert.equal(present.run.status, 3);
  assert.deepEqual(markers(present.stdout), [{ type: 'error', code: 'docker-present' }]);
  assert.deepEqual(readdirSync(present.etc), ['daemon.json']);
  assert.equal(readFileSync(join(present.etc, 'daemon.json'), 'utf8'), '{"debug":true}');
  assert.deepEqual(present.steps, []);
  const user = runDockerScript(DEFAULT_DOCKER_OPTIONS, { uid: 1000 });
  assert.equal(user.run.status, 3);
  assert.deepEqual(markers(user.stdout), [{ type: 'error', code: 'not-root' }]);
  assert.equal(existsSync(user.etc), false);
});

test('os-release decides the package family and whether get.docker.com may install Docker', () => {
  const ubuntu = parseOsRelease('PRETTY_NAME="Ubuntu 24.04.1 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\nID_LIKE=debian\n');
  assert.deepEqual(ubuntu, { id: 'ubuntu', idLike: ['debian'], name: 'Ubuntu 24.04.1 LTS' });
  assert.deepEqual(dockerInstallOffer(ubuntu, true), { auto: true });
  assert.deepEqual(dockerInstallOffer(ubuntu, false), { auto: false, reason: 'systemd' });
  assert.equal(osFamily(ubuntu), 'deb');
  const rocky = parseOsRelease('NAME="Rocky Linux"\nVERSION_ID="9.4"\nID="rocky"\nID_LIKE="rhel centos fedora"\nPRETTY_NAME="Rocky Linux 9.4 (Blue Onyx)"\n');
  assert.deepEqual(rocky.idLike, ['rhel', 'centos', 'fedora']);
  assert.deepEqual(dockerInstallOffer(rocky, true), { auto: true });
  assert.equal(osFamily(rocky), 'rpm');
  for (const id of ['debian', 'centos', 'rhel', 'almalinux', 'ol', 'fedora']) {
    assert.deepEqual(dockerInstallOffer(parseOsRelease(`ID=${id}`), true), { auto: true }, id);
  }
  const mint = parseOsRelease('ID=linuxmint\nID_LIKE="ubuntu debian"\nPRETTY_NAME="Linux Mint 22"');
  assert.deepEqual(dockerInstallOffer(mint, true), { auto: false, reason: 'system' });
  assert.equal(osFamily(mint), 'deb');
  const amazon = parseOsRelease('NAME="Amazon Linux"\nVERSION_ID="2023"\nID="amzn"\nID_LIKE="fedora"');
  assert.deepEqual(dockerInstallOffer(amazon, true), { auto: false, reason: 'system' });
  assert.equal(amazon.name, 'Amazon Linux 2023');
  assert.equal(osFamily(amazon), 'rpm');
  assert.equal(osFamily(parseOsRelease('ID=arch')), 'other');
  assert.equal(parseOsRelease('PRETTY_NAME="A \\"B\\" \\$C"').name, 'A "B" $C');
  assert.deepEqual(parseOsRelease(''), { id: '', idLike: [], name: 'Linux' });
});

test('marker lines: pgid, a known phase or a known error, exactly three fields; anything else is ordinary output', () => {
  assert.deepEqual(parseRemoteMarker('@pf\tpgid\t4242'), { type: 'pgid', pgid: 4242 });
  assert.deepEqual(parseRemoteMarker('@pf\tphase\tconfig'), { type: 'phase', phase: 'config' });
  assert.deepEqual(parseRemoteMarker('@pf\tphase\tinstall\r'), { type: 'phase', phase: 'install' });
  assert.deepEqual(parseRemoteMarker('@pf\terror\tdocker-present'), { type: 'error', code: 'docker-present' });
  for (const line of ['@pf\tphase\tbogus', '@pf\terror\tother', '@pf\tpgid\t0', '@pf\tpgid\tx', '@pf\tphase\tinstall\textra',
    '@pf\tphase', 'pf\tphase\tinstall', ' @pf\tphase\tinstall', 'Pulling image …']) {
    assert.equal(parseRemoteMarker(line), undefined, JSON.stringify(line));
  }
});

test('the installer\'s progress lines (install-workstation.sh, from dev.26) become the step the dialog shows; the last one counts', () => {
  const at = (...lines: string[]) => installerProgress(lines);
  assert.equal(at('Upgrading the host of /srv/d (https://h:8443, workspace /srv/w).'), undefined);
  assert.deepEqual(at('Checking the host image polyforge-base-0.3.0-dev.26-amd64.tar.zst next to the installer...'),
    { step: 'check', text: '正在核对安装器旁的主机镜像…' });
  assert.deepEqual(at('Downloading the host image polyforge-base-0.3.0-dev.26-amd64.tar.zst (137 MB, 10 connections)...'),
    { step: 'download', text: '正在下载主机镜像（137 MB）…' });
  assert.deepEqual(at('Downloading the HTTPS front image (Caddy) caddy-2.10.2-alpine-aac61abc4024-amd64.tar.zst (16 MB, 10 connections)...'),
    { step: 'download', text: '正在下载 HTTPS 前置镜像（Caddy）（16 MB）…' });
  assert.deepEqual(at('Loading the host image into Docker...'), { step: 'load', text: '正在把主机镜像载入 Docker…' });
  assert.deepEqual(at('Copying the old volumes into /d/station and /w (the old host stops meanwhile)...'), { step: 'migrate', text: '正在迁移旧数据卷…' });
  assert.deepEqual(at('Starting the host (waiting up to 300 s for it to report healthy, up to 2000 s while a new Bundle is on trial)...'),
    { step: 'start', text: '正在启动主机，等待健康检查…' });
  assert.deepEqual(at('The host did not become healthy on the new image (health-timeout); going back to the previous image 0123456789ab...'),
    { step: 'rollback', text: '新镜像没有通过健康检查，正在回到上一镜像…' });
  assert.deepEqual(at('Starting the built-in AIHub...'), { step: 'aihub', text: '正在启动内置 AIHub…' });
  // segfetch's own progress (stderr) and other lines leave the step as it was.
  assert.deepEqual(at('Loading the host image into Docker...', '42.0%  57 / 137.0 MB  3.10 MB/s', 'Host image: 0.3.0-dev.26 (base level 1, image 0123456789ab)'),
    { step: 'load', text: '正在把主机镜像载入 Docker…' });
});

test('installer failures map to the page\'s sentence; every mapped English fragment is still in install-workstation.sh', () => {
  const copy = WORKSTATION_COPY.installer.errors;
  assert.deepEqual(installerError(['Downloading …', 'install-workstation: downloading the host image failed (http-403); rerun the same command to resume']),
    { message: '镜像下载失败：检查服务器能否访问 dl.polyforge.silgrid.ai（代理设 https_proxy）；重试会续传。' });
  assert.equal(installerError(['install-workstation: the new host image abc did not start (x); the host runs the previous image def again.'])?.message,
    '新镜像没起来，已回到上一镜像，数据无损，可直接连接。');
  assert.equal(WORKSTATION_COPY.installer.rolledBack, '新镜像没起来，已回到上一镜像，数据无损，可直接连接。');
  assert.equal(installerError(['install-workstation: the new host image did not start (x), nor did the previous image def in project p; both directories were retained'])?.message,
    '新镜像和回退都失败，目录已保留；查看容器日志后重试。');
  assert.deepEqual(installerError(['install-workstation: cannot reach the local Docker engine']),
    { message: '连不上服务器上的 Docker 服务。', fix: 'systemctl enable --now docker' });
  assert.deepEqual(installerError(['install-workstation: downloading the host image failed', 'install-workstation: something new ']),
    { message: 'something new' });
  assert.equal(installerError(['Error response from daemon', '']), undefined);
  // A new host whose HTTPS front did not start is removed again (its containers go, so no container logs to read);
  // removing it failing too keeps the command to run by hand as the fix.
  assert.deepEqual(installerError(["install-workstation: workstation startup failed (front-start-failed) in project pf-station-abc; the new host was removed (nothing of it runs) and both directories were retained. Fix the cause (a port: ss -tlnp 'sport = :9443') and run the same command again."]),
    { message: '新装的主机没起来（HTTPS 前置 Caddy 起不来，多半是端口刚被别的程序占用），已撤掉它的容器，两个目录已保留；排除原因后重试即可。' });
  assert.deepEqual(installerError(['install-workstation: workstation startup failed (front-start-failed) in project pf-station-abc, and removing the new host failed too; remove it with: docker compose --project-name pf-station-abc --project-directory /root/polyforge/a/data/.pf-station down']),
    { message: '新装的主机没起来，撤掉它的容器也失败了；请在服务器上运行下面的命令手工删除，再重试。',
      fix: 'docker compose --project-name pf-station-abc --project-directory /root/polyforge/a/data/.pf-station down' });
  // The first start could not download the Bundle (a refused proxy fails the gate at once): the network or the
  // proxy, not the container logs.
  assert.equal(installerError(["The host's first start downloads the latest Bundle through the proxy this installer passed in, and the proxy did not let it through (stage 0: download-proxy-refused). Fix the proxy variables (or their credentials) in this shell and run the installer again.",
    'install-workstation: workstation startup failed (first-start-needs-network) in project p; both directories were retained. Check the project in Docker and retry.'])?.message,
    '主机第一次启动要联网下载最新的 Bundle，没能下载下来，两个目录已保留。请检查服务器的网络；经代理上网时检查安装所用 shell 里的代理变量（或代理的用户名密码），再重试。');
  // Any other startup failure keeps the general sentence.
  assert.equal(installerError(['install-workstation: workstation startup failed (health-timeout) in project p; both directories were retained. Check the project in Docker and retry.'])?.message,
    '主机启动失败，两个目录已保留。可在服务器上查看容器日志后重试。');
  const script = readFileSync(new URL('../../workstation/install-workstation.sh', import.meta.url), 'utf8');
  assert.ok(copy.length >= 10);
  for (const { match } of copy) assert.ok(script.includes(match), match);
});

test('the SSH copy: root only in the owner\'s words, and the channels are distinct', () => {
  assert.equal(WORKSTATION_COPY.check.root.fail, '第一期需要用 root 登录部署。');
  assert.equal(WORKSTATION_COPY.ssh.fail['not-root'], WORKSTATION_COPY.check.root.fail);
  assert.ok(WORKSTATION_COPY.ssh.userHint.startsWith(WORKSTATION_COPY.check.root.fail));
  assert.equal(WORKSTATION_COPY.docker.noMirror, '不配置镜像加速。');
  const channels = Object.values(CLIENT_REMOTE_INSTALL);
  assert.equal(new Set(channels).size, channels.length);
  for (const channel of channels) assert.match(channel, /^client-remote-install:[a-z-]+$/);
  assert.equal(CLIENT_REMOTE_INSTALL.installDocker, 'client-remote-install:install-docker');
});

test('the image upgrade command: download, sha256 check, unpack, then --upgrade on the data directory with the key asked for', () => {
  const installer = { url: 'https://dl.example.com/channels/dev/installer/polyforge-host-installer-v0.3.0-dev.27.tar.gz', sha256: 'c'.repeat(64) };
  assert.equal(imageUpgradeCommand({ installer, dataDir: "/srv/o'k data" }),
    `curl -fsSL --proto '=https' -o polyforge-host-installer.tar.gz '${installer.url}' && ` +
    `printf '%s  %s\\n' ${'c'.repeat(64)} polyforge-host-installer.tar.gz | sha256sum -c --quiet && ` +
    `tar -xzf polyforge-host-installer.tar.gz && cd polyforge-host-installer && IFS= read -rsp 'Polyforge key: ' pf_key && printf '\\n' >&2 && ` +
    `printf '%s\\n' "$pf_key" | ./install-workstation.sh --upgrade --data-dir '/srv/o'\\''k data' --key-stdin; unset pf_key`);
  // A host that did not say where its data is: a placeholder the owner replaces (the installer refuses it as is).
  assert.match(imageUpgradeCommand({ installer, dataDir: null }), /--upgrade --data-dir '<安装时的数据目录>' --key-stdin;/);
  assert.match(imageUpgradeCommand({ installer, dataDir: 'relative' }), /--data-dir '<安装时的数据目录>'/);
  assert.equal(sshImageUpgradeScript({ installer, dataDir: '/' }).ok, false);
  assert.equal(sshImageUpgradeScript({ installer: { ...installer, url: 'http://x/y' }, dataDir: '/srv/d' }).ok, false);
  assert.equal(sshImageUpgradeScript({ installer: { ...installer, sha256: 'x' }, dataDir: '/srv/d' }).ok, false);
});
