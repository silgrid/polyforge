// carries: apps/desktop/src/shared/workstation-install.ts
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CLIENT_REMOTE_INSTALL } from '../src/shared/client-app-bridge.ts';
import { LOCAL_ORIGIN } from '../src/shared/local-workstation-bridge.ts';
import { TERM, WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import {
  authorizedKeyCommand, draftIssue, hostKeyCheckCommand, issueFailure, keyIssue,
  loopbackHost, nameIssue, parseAddress, parseOrigin, parseRemoteMarker, parseSshTarget, remoteIssueFailure, ROOT_AUTHORIZED_KEYS,
  splitPastedAddress, sshAuthIssue,
} from '../src/shared/workstation-install.ts';
import type { WorkstationAddress } from '../src/shared/workstation-install.ts';

const { err } = WORKSTATION_COPY;

function address(scheme: 'https' | 'http', text: string): WorkstationAddress {
  const result = parseAddress(scheme, text);
  assert.ok(result.ok, JSON.stringify(result));
  return result;
}

test('a pasted address with a scheme splits into the protocol select and the rest', () => {
  assert.deepEqual(splitPastedAddress('https://office.example.com:8443'), { scheme: 'https', address: 'office.example.com:8443' });
  assert.deepEqual(splitPastedAddress('  HTTP://10.0.0.5/'), { scheme: 'http', address: '10.0.0.5/' });
  assert.equal(splitPastedAddress('office.example.com'), undefined);
  assert.equal(splitPastedAddress('ftp://office.example.com'), undefined);
});

test('an address takes HTTP or HTTPS on any host name; a loopback host is known as one', () => {
  assert.deepEqual(address('http', 'office.example.com:8080'),
    { ok: true, origin: 'http://office.example.com:8080', scheme: 'http', host: 'office.example.com', port: 8080 });
  assert.deepEqual(address('http', '10.0.0.5'), { ok: true, origin: 'http://10.0.0.5', scheme: 'http', host: '10.0.0.5', port: 80 });
  assert.deepEqual(address('https', 'Office.Example.COM.:443/'),
    { ok: true, origin: 'https://office.example.com', scheme: 'https', host: 'office.example.com', port: 443 });
  assert.equal(address('https', '[::1]:9443').origin, 'https://[::1]:9443');
  assert.deepEqual(parseOrigin('HTTP://box.lan:30143'), { ok: true, origin: 'http://box.lan:30143', scheme: 'http', host: 'box.lan', port: 30143 });
  for (const host of ['localhost', 'box.localhost', '127.0.0.1', '127.1.2.3', '[::1]']) assert.equal(loopbackHost(host), true, host);
  for (const host of ['localhost.example.com', '10.0.0.5', '128.0.0.1', '[::]', '[::2]', '127.example.com']) assert.equal(loopbackHost(host), false, host);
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

test('a key is not blank, has no control character, is at most 4096 bytes, and is never trimmed', () => {
  assert.equal(keyIssue(' k '), undefined);
  assert.equal(keyIssue('a'.repeat(4096)), undefined);
  assert.equal(keyIssue('中'.repeat(1365)), undefined);
  for (const key of ['', '   ', '\t', undefined]) assert.equal(keyIssue(key)?.message, err.key, JSON.stringify(key));
  for (const key of ['a\nb', 'a\tb', 'a\u007f', 'a\u0085', 'a'.repeat(4097), '中'.repeat(1366)]) {
    assert.equal(keyIssue(key)?.message, err.keyChars, JSON.stringify(key).slice(0, 20));
  }
});

test('a name is 1–60 characters after trimming, not this Mac\'s name and not one in use', () => {
  assert.equal(nameIssue(' 办公室 Linux ', ['家里']), undefined);
  assert.equal(nameIssue('名'.repeat(60), []), undefined);
  for (const name of ['', '  ', '名'.repeat(61), 'a\u0000b', null]) assert.equal(nameIssue(name, [])?.message, err.name);
  assert.deepEqual(nameIssue(TERM.local, []), { ok: false, code: 'duplicate', field: 'name', message: err.nameTaken });
  assert.equal(nameIssue('家里 ', ['家里'])?.message, err.nameTaken);
});

test('a draft is checked in form order and maps to a bridge failure', () => {
  const draft = { name: '办公室', origin: 'https://office.example.com:8443', key: 'k' };
  const taken = { names: ['家里'], origins: ['https://home.example.com'] };
  assert.equal(draftIssue(draft, taken), undefined);
  assert.equal(draftIssue({ ...draft, origin: 'http://10.1.2.3:9000' }, taken), undefined);
  assert.equal(draftIssue({ ...draft, name: '家里', origin: 'bad' }, taken)?.field, 'name');
  assert.equal(draftIssue({ ...draft, origin: LOCAL_ORIGIN }, taken)?.message, err.isLocal);
  assert.deepEqual(issueFailure(draftIssue({ ...draft, origin: 'https://home.example.com/' }, taken)!),
    { ok: false, code: 'duplicate', message: err.duplicate, field: 'origin' });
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
  // The client update sentence names the client explicitly; every other sentence names hosts only through TERM.
  const clientUpdate = [WORKSTATION_COPY.wizard.clientUpdate('名称', true), WORKSTATION_COPY.wizard.clientUpdate('名称', false),
    WORKSTATION_COPY.wizard.installedIncompatibleLine('名称'), WORKSTATION_COPY.version.client];
  for (const text of texts) if (!clientUpdate.includes(text)) assert.doesNotMatch(text, /工作站|客户端|Cell|宿主机/, text);
  assert.equal(WORKSTATION_COPY.dialog.httpHint, 'HTTP 会明文传输主机密钥，只适合内网或 VPN。');
  assert.equal('http' in WORKSTATION_COPY.err, false);
  assert.equal(WORKSTATION_COPY.menu.add, `添加${TERM.remote}`);
  // One name for the host key and the app's SSH public key; no leftovers of the old words.
  const { dialog, err, fail, manual, ssh, settings, wizard, manage } = WORKSTATION_COPY;
  assert.equal(dialog.key, '主机密钥');
  assert.equal(dialog.testOk, '测试通过：主机可访问，主机密钥有效。');
  assert.equal(dialog.hostKeyFindHint, '主机密钥在主机上的路径：/var/lib/polyforge/station/host/host-key（root 安装；sudo cat 查看）或 ~/.local/state/polyforge/station/host/host-key（普通账户）。');
  assert.equal(err.key, '请输入主机密钥。');
  assert.equal(err.keyChars, '主机密钥不能含控制字符，且不超过 4096 字节。');
  assert.equal(fail.keyRejected('办公室'), '办公室 的主机密钥已更换或不正确，请更新主机密钥。');
  assert.deepEqual(Object.keys(fail).filter(key => /https/i.test(key)), ['httpsOnly']);
  assert.equal(fail.httpsOnly, '这个地址是 HTTPS，请改用 https://');
  assert.equal(manual.sshEntryMain, '添加远程主机（SSH）');
  assert.equal(manual.advancedEntry, '手动添加（高级）');
  assert.equal(manual.formTitle, '手动添加（高级）');
  assert.equal(manual.sshEntry, '通过 SSH 连接（自动读取证书和主机密钥）');
  assert.equal(manual.certRetry, '信任证书并连接');
  assert.equal(manual.pendingInspect, '正在读取证书…');
  assert.equal(ssh.authKey, 'SSH 公钥（本应用）');
  assert.equal(ssh.publicKey, 'SSH 公钥（本应用）');
  assert.equal(ssh.copyKey, '复制 SSH 公钥（本应用）');
  assert.equal(ssh.regenerated, 'SSH 公钥（本应用）已重新生成，需要重新加到服务器。');
  assert.equal(ssh.hostKeyPathHint, '服务器上的主机密钥在 /var/lib/polyforge/station/host/host-key（root 安装，用 sudo cat 查看）或 ~/.local/state/polyforge/station/host/host-key（普通账户）。');
  assert.equal(ssh.fail['password-not-allowed'], '服务器禁止密码登录：先以 root 运行追加命令，再用 SSH 公钥（本应用）。');
  assert.equal(settings.link, '地址与主机密钥');
  assert.equal(manage.publicKey, '显示 SSH 公钥（本应用）');
  for (const text of [dialog.key, err.key, err.keyChars, dialog.testOk, fail.keyRejected('x'), manual.sshEntry, manual.certRetry,
    ssh.authKey, ssh.publicKey, ssh.regenerated, ssh.copyKey, ssh.keyNotOnServer, ssh.passwordRejected, ssh.hostKeyPathHint,
    ssh.fail['password-not-allowed'], settings.link, settings.removeHelp, settings.removeBody[0], settings.signOutHelp, settings.signOutBody,
    manage.publicKey]) assert.doesNotMatch(text, /应用公钥|主机密码/);
  assert.equal(wizard.clientUpdate('0.3.0-rc.6', true), '请用开发版重新构建客户端（需要 0.3.0-rc.6 或更新版本）。');
  assert.equal(wizard.clientUpdate('0.3.0-rc.6', false), '请先更新客户端（需要 0.3.0-rc.6 或更新版本）。');
});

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

const mode = (path: string) => statSync(path).mode & 0o777;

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

test('an SSH target: host lowercased without a trailing dot or brackets, port 1–65535, a plain user name', () => {
  const sshTargetIssue = (input: Parameters<typeof parseSshTarget>[0]) => {
    const parsed = parseSshTarget(input);
    return parsed.ok ? undefined : parsed;
  };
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
  assert.equal(hostKeyCheckCommand('ssh-ed25519', 2222), 'ssh-keyscan -p 2222 -t ed25519 localhost 2>/dev/null | ssh-keygen -lf -');
  assert.equal(hostKeyCheckCommand('ecdsa-sha2-nistp256', 22), 'ssh-keyscan -p 22 -t ecdsa localhost 2>/dev/null | ssh-keygen -lf -');
  assert.equal(hostKeyCheckCommand('rsa-sha2-512', 2200), 'ssh-keyscan -p 2200 -t rsa localhost 2>/dev/null | ssh-keygen -lf -');
  assert.equal(hostKeyCheckCommand('toString', 22), undefined);
  assert.equal(hostKeyCheckCommand('ssh-dss', 22), undefined);
});

test('marker lines: a known error, exactly three fields; anything else is ordinary output', () => {
  assert.deepEqual(parseRemoteMarker('@pf\terror\tnot-root'), { type: 'error', code: 'not-root' });
  assert.deepEqual(parseRemoteMarker('@pf\terror\tnot-root\r'), { type: 'error', code: 'not-root' });
  for (const line of ['@pf\terror\tother', '@pf\tpgid\t4242', '@pf\terror\tnot-root\textra', '@pf\terror', 'pf\terror\tnot-root',
    ' @pf\terror\tnot-root', 'Pulling image …']) {
    assert.equal(parseRemoteMarker(line), undefined, JSON.stringify(line));
  }
});

test('the SSH copy: root only in the owner\'s words, and the channels are distinct', () => {
  assert.equal(WORKSTATION_COPY.ssh.fail['not-root'], '第一期需要用 root 登录部署。');
  assert.ok(WORKSTATION_COPY.ssh.userHint.startsWith(WORKSTATION_COPY.ssh.fail['not-root']));
  const channels = Object.values(CLIENT_REMOTE_INSTALL);
  assert.equal(new Set(channels).size, channels.length);
  for (const channel of channels) assert.match(channel, /^client-remote-install:[a-z-]+$/);
});
