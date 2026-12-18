// carries: apps/desktop/src/main/index.ts, apps/desktop/src/main/remote-auth.ts, apps/desktop/src/shared/native-remote.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';
import { createHash } from 'node:crypto';
import { X509Certificate } from 'node:crypto';
import { netCall } from '../src/main/remote-auth.ts';
import { classifyVersionAnswer } from '../src/main/offline-reason.ts';
import type { NativeDesktop } from '../src/main/remote-install-native.ts';
import { NativeClientError, NativeRemote, type NativeDeps } from '../src/shared/native-remote.ts';

const origin = 'https://host.fixture.example.com';
const hostJson = JSON.stringify({ port: 30141, aihubPort: 8420, origin, preview: 'https://host.fixture.example.com:30142' });
const hostKeyPath = '/var/lib/polyforge/station/host/host-key';

/** A self-signed certificate, as openssl makes it in a temporary directory; the host the SSH flow pins. */
function signed(): string {
  const dir = mkdtempSync(join(tmpdir(), 'native-version-probe-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '2', '-nodes',
      '-keyout', join(dir, 'server.key'), '-out', join(dir, 'server.crt'), '-subj', '/CN=host.fixture.example.com']);
    return readFileSync(join(dir, 'server.crt'), 'utf8');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const cert = signed();
const certSha = createHash('sha256').update(new X509Certificate(cert).raw).digest('hex');

const file = new URL('../src/main/index.ts', import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
// Execute the registered callback without launching Electron or running main-process initialization.
function versionMethod(): ts.MethodDeclaration {
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (name.getText(source) !== 'remoteInstall' || !initializer || !ts.isCallExpression(initializer) ||
          initializer.expression.getText(source) !== 'registerRemoteInstall') continue;
      const options = initializer.arguments[0];
      if (!options || !ts.isObjectLiteralExpression(options)) continue;
      const native = options.properties.find(property => property.name?.getText(source) === 'native');
      if (!native || !ts.isPropertyAssignment(native) || !ts.isObjectLiteralExpression(native.initializer)) continue;
      const version = native.initializer.properties.find(property => property.name?.getText(source) === 'version');
      if (version && ts.isMethodDeclaration(version)) return version;
    }
  }
  throw new Error('registered native version probe not found');
}
function probeFunction(): string {
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.getText(source) === 'versionProbe') return statement.getText(source);
  }
  throw new Error('registered version probe helper not found');
}
const versionFactory = new Function('netCall', 'net', 'session', 'NativeClientError', 'partitions', 'workstationSession',
  'classifyVersionAnswer',
  `${stripTypeScriptTypes(`${probeFunction()}\nconst version = ({ ${versionMethod().getText(source)} }).version;`)}\nreturn version;`);

type Reply = { status: number; body?: string } | Error;
function fixture(reply: Reply, options: { cert?: boolean } = {}) {
  const requests: unknown[] = [];
  const operations: string[] = [];
  const fromPartitions: string[] = [];
  const profile = {};
  const session0 = { fromPartition(name: string) { fromPartitions.push(name); return profile; } };
  // main/index.ts names a host's partition after its origin and its pinned certificate's SHA-256; the probe reaches
  // the host through the same one, so a fingerprint-suffixed name is what it must ask for.
  const expectedPartition = (withCert: boolean) =>
    `workstation-${createHash('sha256').update(origin).digest('hex')}${withCert ? `-${certSha}` : ''}`;
  const version: NativeDesktop['version'] = versionFactory(
    netCall,
    { request(options: unknown) {
      requests.push(options);
      // The net this probe uses answers on the request itself; an EventEmitter is the request, with the methods
      // netCall uses added.
      const request = new EventEmitter() as unknown as { abort(): void; end(body?: string): void; emit(event: string, ...args: unknown[]): void; on(event: string, listener: (...args: never[]) => void): void };
      request.abort = () => {};
      request.end = (body?: string) => {
        assert.equal(body, undefined);
        queueMicrotask(() => {
          if (reply instanceof Error) { request.emit('error', reply); return; }
          const response = Object.assign(new EventEmitter(), { statusCode: reply.status, headers: {} });
          request.emit('response', response);
          if (reply.body) response.emit('data', Buffer.from(reply.body));
          response.emit('end');
        });
      };
      return request;
    } },
    { fromPartition(name: string) { fromPartitions.push(name); return profile; } }, NativeClientError,
    { prepare: async () => {} },
    (withOrigin: string, _owned: boolean, withCert?: string) =>
      session0.fromPartition(`workstation-${createHash('sha256').update(withOrigin).digest('hex')}${withCert ? `-${createHash('sha256').update(new X509Certificate(withCert).raw).digest('hex')}` : ''}`),
    classifyVersionAnswer,
  );
  const unexpected = (): never => assert.fail('version refusal must not access keys, state or the install flow');
  const deps: NativeDeps = {
    version,
    prepare: unexpected, catalogue: unexpected, start: unexpected, poll: unexpected, readIntent: unexpected, writeIntent: unexpected,
    open: unexpected, newId: unexpected, clientVersion: '0.3.0-rc.5', minHost: '0.3.0-rc.5',
    async exec(argv) {
      operations.push(argv.join(' '));
      assert.equal(argv[0], 'cat');
      if (argv.at(-1) === hostKeyPath) return { code: 0, stderr: '', stdout: 'k\n' };
      if (argv.at(-1) === '/var/lib/polyforge/station/host/tls/server.crt') {
        return options.cert ? { code: 0, stderr: '', stdout: cert } : { code: 1, stderr: '', stdout: '' };
      }
      assert.deepEqual(argv, ['cat', '--', '/var/lib/polyforge/station/host/host.json']);
      return { code: 0, stderr: '', stdout: hostJson };
    },
  };
  return { version, flow: new NativeRemote(deps), requests, operations, fromPartitions, expectedPartition,
    expectedRequest: { method: 'GET', url: `${origin}/api/version`, session: profile, origin, credentials: 'omit', redirect: 'error', cache: 'no-store' } };
}

function refuses(flow: NativeRemote, message: string | RegExp) {
  return assert.rejects(flow.connect('待检查的主机'), error => {
    assert.ok(error instanceof NativeClientError);
    if (typeof message === 'string') assert.equal(error.message, message);
    else assert.match(error.message, message);
    return true;
  });
}

test('anonymous 401 refuses the connection as an unconfirmable native host', async () => {
  for (const body of ['{"error":"主机登录已失效，请重新登录。","accepted":false}', 'Authentication required']) {
    const f = fixture({ status: 401, body });
    await refuses(f.flow, /版本接口要求认证，无法确认这是原生主机。/);
    assert.deepEqual(f.requests, [f.expectedRequest]);
    assert.deepEqual(f.fromPartitions, [f.expectedPartition(false)]);
    assert.deepEqual(f.operations, ['cat -- /var/lib/polyforge/station/host/host.json',
      'cat -- /var/lib/polyforge/station/host/tls/server.crt']);
  }
});

test('404 keeps its refusal; other HTTP failures are not treated as legacy', async () => {
  for (const [status, message] of [
    [404, '此 HTTPS 地址没有原生主机版本接口。'],
    [403, 'HTTPS 已响应，但主机版本接口不可用。'],
    [503, 'HTTPS 已响应，但主机版本接口不可用。'],
  ] as const) {
    const f = fixture({ status });
    await refuses(f.flow, message);
    assert.deepEqual(f.requests, [f.expectedRequest]);
    assert.deepEqual(f.operations, ['cat -- /var/lib/polyforge/station/host/host.json',
      'cat -- /var/lib/polyforge/station/host/tls/server.crt']);
  }
});

test('TLS, redirect, and network failures retain their own diagnosis without probing a different protocol', async () => {
  for (const [wire, message] of [
    ['net::ERR_CERT_AUTHORITY_INVALID', /HTTPS 证书校验失败或收到重定向；未发送主机密钥/],
    ['redirect not allowed', /HTTPS 证书校验失败或收到重定向；未发送主机密钥/],
    ['net::ERR_CONNECTION_REFUSED', /^连接被拒绝：https:\/\/host\.fixture\.example\.com 没有接受连接。请确认防火墙已放行 443 和 444，并确认服务已运行。$/],
  ] as const) {
    const f = fixture(new Error(wire));
    await refuses(f.flow, message);
    assert.deepEqual(f.requests, [f.expectedRequest]);
    assert.deepEqual(f.operations, ['cat -- /var/lib/polyforge/station/host/host.json',
      'cat -- /var/lib/polyforge/station/host/tls/server.crt']);
  }
});

test('the probe runs in the host\'s own partition: the certificate read over SSH rides its name and the request', async () => {
  const f = fixture({ status: 401, body: 'Authentication required' }, { cert: true });
  await refuses(f.flow, /版本接口要求认证/);
  assert.deepEqual(f.fromPartitions, [f.expectedPartition(true)]);
  assert.deepEqual(f.requests, [f.expectedRequest]);
  assert.deepEqual(f.operations, ['cat -- /var/lib/polyforge/station/host/host.json',
    'cat -- /var/lib/polyforge/station/host/tls/server.crt']);
});

test('public metadata still reaches the existing compatibility decision unchanged', async () => {
  const meta = { version: '0.3.0-rc.5', minClient: '0.3.0-rc.5' };
  const valid = fixture({ status: 200, body: JSON.stringify(meta) });
  assert.deepEqual(await valid.version(origin), meta);
  assert.deepEqual(valid.requests, [valid.expectedRequest]);
  const legacy = fixture({ status: 200, body: '{"version":"0.3.0-rc.4.dev.5"}' });
  await assert.rejects(legacy.flow.connect('待检查的主机'), /无法确认原生主机的版本声明/);
  assert.deepEqual(legacy.operations, ['cat -- /var/lib/polyforge/station/host/host.json',
    'cat -- /var/lib/polyforge/station/host/tls/server.crt']);
  const invalid = fixture({ status: 200, body: '<html>' });
  await assert.rejects(invalid.flow.connect('待检查的主机'), /没有返回有效的声明/);
  assert.deepEqual(invalid.operations, ['cat -- /var/lib/polyforge/station/host/host.json',
    'cat -- /var/lib/polyforge/station/host/tls/server.crt']);
});
