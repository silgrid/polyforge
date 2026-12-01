// carries: v0.3.0/client/src/shared/workstation-install.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { LOCAL_ORIGIN } from '../src/shared/local-workstation-bridge.ts';
import { TERM, WORKSTATION_COPY } from '../src/shared/workstation-copy.ts';
import {
  DEFAULT_DATA_DIR, DEFAULT_WORKSPACE_DIR, draftIssue, INSTALLER_DIR, installAddressIssue, installCommand, installPathIssue,
  issueFailure, keyIssue, linkedWorkspaceDir, nameIssue, parseAddress, parseOrigin, parsePort, reinstallCommand, shellPath,
  shellQuote, splitPastedAddress,
} from '../src/shared/workstation-install.ts';
import type { InstallCommandInput, WorkstationAddress } from '../src/shared/workstation-install.ts';

const { err } = WORKSTATION_COPY;

const input: InstallCommandInput = {
  scheme: 'https', host: 'office.example.com', port: 8443, dataDir: DEFAULT_DATA_DIR, workspaceDir: '/srv/pf/workspace',
  key: 'k3y', version: 'v0.3.0-dev.19', installerUrl: 'http://dev.example.net:30081/polyforge-host-installer.tar.gz',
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

test('the install command downloads the bundle, unpacks it and runs the installer with each field as its argument', () => {
  assert.equal(command(),
    "curl -fsSL 'http://dev.example.net:30081/polyforge-host-installer.tar.gz' | tar -xz && cd polyforge-host-installer && " +
    "printf '%s\\n' 'k3y' | ./install-workstation.sh --scheme https --host 'office.example.com' --port 8443 " +
    "--data-dir \"$HOME\"'/polyforge/data' --workspace-dir '/srv/pf/workspace' --version 'v0.3.0-dev.19' --key-stdin");
  assert.equal(INSTALLER_DIR, 'polyforge-host-installer');
});

test('the installer URL and the version enter the command as given', () => {
  const odd = command({ installerUrl: 'https://x.example/a b?c=1&d=$e', version: "v9.9.9-dev.1'x" });
  assert.ok(odd.startsWith("curl -fsSL 'https://x.example/a b?c=1&d=$e' | tar -xz"));
  assert.ok(odd.includes(`--version 'v9.9.9-dev.1'\\''x' --key-stdin`));
  assert.throws(() => installCommand({ ...input, version: '' }), TypeError);
  assert.throws(() => installCommand({ ...input, installerUrl: '' }), TypeError);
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

test('HTTP and HTTPS both take any host name', () => {
  assert.deepEqual(address('http', 'office.example.com:8080'),
    { ok: true, origin: 'http://office.example.com:8080', scheme: 'http', host: 'office.example.com', port: 8080 });
  assert.deepEqual(address('http', '10.0.0.5'), { ok: true, origin: 'http://10.0.0.5', scheme: 'http', host: '10.0.0.5', port: 80 });
  assert.deepEqual(address('https', 'Office.Example.COM.:443/'),
    { ok: true, origin: 'https://office.example.com', scheme: 'https', host: 'office.example.com', port: 443 });
  assert.equal(address('https', '[::1]:9443').origin, 'https://[::1]:9443');
  assert.deepEqual(parseOrigin('HTTP://box.lan:30143'), { ok: true, origin: 'http://box.lan:30143', scheme: 'http', host: 'box.lan', port: 30143 });
  assert.ok(command({ scheme: 'http', host: '192.168.1.20', port: 8080 }).includes('--scheme http --host \'192.168.1.20\' --port 8080 '));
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
  assert.equal(installAddressIssue(address('http', 'h.example'), 80), undefined);
  assert.equal(installAddressIssue(address('https', 'h.example:8443'), 8443), undefined);
  assert.deepEqual(installAddressIssue(address('https', 'h.example'), 8443),
    { ok: false, code: 'invalid', field: 'address', message: '主机地址的端口应为 8443。HTTPS 的默认端口 443 可省略。' });
  assert.equal(installAddressIssue(address('http', 'h.example:8080'), 8081)?.message, '主机地址的端口应为 8081。HTTP 的默认端口 80 可省略。');
  for (const port of [0, 65536, 1.5, Number.NaN, parsePort('8e3'), parsePort('')]) {
    assert.equal(installAddressIssue(address('https', 'h.example'), port)?.field, 'port', String(port));
  }
  assert.equal(parsePort(' 8443 '), 8443);
  assert.equal(installAddressIssue(address('https', '[::1]:443'), 443)?.message, err.installHost);
  assert.equal(installAddressIssue(address('https', 'under_score.example'), 443)?.message, err.installHost);
});

test('install directories: absolute or ~/, not /, no control character, ":", "//", "." or ".." segment', () => {
  assert.equal(installPathIssue(DEFAULT_DATA_DIR, DEFAULT_WORKSPACE_DIR), undefined);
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

test('the workspace directory follows the data directory as its sibling until the user edits it', () => {
  assert.equal(DEFAULT_DATA_DIR, '~/polyforge/data');
  assert.equal(DEFAULT_WORKSPACE_DIR, '~/polyforge/workspace');
  assert.equal(linkedWorkspaceDir(DEFAULT_DATA_DIR), DEFAULT_WORKSPACE_DIR);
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
  const install = { scheme: 'https', host: 'office.example.com', port: 8443, dataDir: DEFAULT_DATA_DIR, workspaceDir: DEFAULT_WORKSPACE_DIR } as const;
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
  for (const text of texts) assert.doesNotMatch(text, /工作站|客户端|Cell|宿主机/, text);
  assert.equal(WORKSTATION_COPY.dialog.httpHint, 'HTTP 会明文传输密钥，只适合内网或 VPN。');
  assert.equal(WORKSTATION_COPY.dialog.installIntro, '在 Linux amd64 机器上运行，需要 Docker 与 Compose v2。');
  assert.equal('http' in WORKSTATION_COPY.err, false);
  assert.equal(WORKSTATION_COPY.menu.add, `添加${TERM.remote}`);
});
