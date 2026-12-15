// carries: apps/desktop/src/main/index.ts, apps/desktop/src/main/remote-auth.ts, apps/desktop/src/shared/native-remote.ts
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';
import { netCall } from '../src/main/remote-auth.ts';
import type { NativeDesktop } from '../src/main/remote-install-native.ts';
import { NativeClientError, NativeRemote, type NativeDeps } from '../src/shared/native-remote.ts';

const origin = 'https://host.fixture.ts.net';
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
const versionFactory = new Function('netCall', 'nodeNet', 'session', 'NativeClientError', 'partitions', 'noteTailnet',
  `${stripTypeScriptTypes(`const version = ({ ${versionMethod().getText(source)} }).version;`)}\nreturn version;`);

type Reply = { status: number; body?: string } | Error;
function fixture(reply: Reply) {
  const requests: unknown[] = [];
  const operations: string[] = [];
  const profile = {};
  const version: NativeDesktop['version'] = versionFactory(
    netCall,
    { request(options: unknown) {
      requests.push(options);
      // The net this probe uses answers the proxy's credential on the request itself (nodeNet): an EventEmitter is the
      // request, with the methods netCall uses added.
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
    { fromPartition(name: string) { assert.equal(name, 'native-version-probe'); return profile; } }, NativeClientError,
    { prepare: async () => {} }, () => {},
  );
  const unexpected = (): never => assert.fail('version refusal must not access keys, state or the install flow');
  const deps: NativeDeps = {
    version,
    prepare: unexpected, catalogue: unexpected, start: unexpected, poll: unexpected, readIntent: unexpected, writeIntent: unexpected,
    open: unexpected, newId: unexpected, clientVersion: '0.3.0-rc.5', minHost: '0.3.0-rc.5',
    async localTailnet() { return 'fixture.ts.net'; },
    async ping() { operations.push('ping'); return true; },
    async exec(argv) {
      operations.push(argv.join(' '));
      assert.deepEqual(argv, ['/opt/polyforge/current/tailscale/tailscale', '--socket',
        '/var/lib/polyforge/station/tailscale/tailscaled.sock', 'status', '--json']);
      return { code: 0, stderr: '', stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'host.fixture.ts.net' },
        CertDomains: ['host.fixture.ts.net'] }) };
    },
  };
  return { version, flow: new NativeRemote(deps), requests, operations, expectedRequest: {
    method: 'GET', url: `${origin}/api/version`, session: profile, origin, credentials: 'omit', redirect: 'error', cache: 'no-store',
  } };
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
    assert.deepEqual(f.operations, ['/opt/polyforge/current/tailscale/tailscale --socket /var/lib/polyforge/station/tailscale/tailscaled.sock status --json']);
  }
});

test('404 keeps its refusal; other HTTP failures are not treated as legacy', async () => {
  for (const [status, message] of [
    [404, '此 HTTPS 地址没有原生主机版本接口。'],
    [403, 'Tailscale HTTPS 已响应，但主机版本接口不可用。'],
    [503, 'Tailscale HTTPS 已响应，但主机版本接口不可用。'],
  ] as const) {
    const f = fixture({ status });
    await refuses(f.flow, message);
    assert.deepEqual(f.requests, [f.expectedRequest]);
    assert.deepEqual(f.operations, ['/opt/polyforge/current/tailscale/tailscale --socket /var/lib/polyforge/station/tailscale/tailscaled.sock status --json']);
  }
});

test('TLS, redirect, and network failures retain their own diagnosis without probing a different protocol', async () => {
  for (const [wire, message, ping] of [
    ['net::ERR_CERT_AUTHORITY_INVALID', /HTTPS 证书校验失败或收到重定向；未发送主机密钥/, false],
    ['redirect not allowed', /HTTPS 证书校验失败或收到重定向；未发送主机密钥/, false],
    ['net::ERR_CONNECTION_REFUSED', /Tailscale 节点可达，但主机服务未响应/, true],
  ] as const) {
    const f = fixture(new Error(wire));
    await refuses(f.flow, message);
    assert.deepEqual(f.requests, [f.expectedRequest]);
    assert.deepEqual(f.operations, ping ? ['/opt/polyforge/current/tailscale/tailscale --socket /var/lib/polyforge/station/tailscale/tailscaled.sock status --json', 'ping'] : ['/opt/polyforge/current/tailscale/tailscale --socket /var/lib/polyforge/station/tailscale/tailscaled.sock status --json']);
  }
});

test('public metadata still reaches the existing compatibility decision unchanged', async () => {
  const meta = { version: '0.3.0-rc.5', minClient: '0.3.0-rc.5' };
  const valid = fixture({ status: 200, body: JSON.stringify(meta) });
  assert.deepEqual(await valid.version(origin), meta);
  assert.deepEqual(valid.requests, [valid.expectedRequest]);
  const legacy = fixture({ status: 200, body: '{"version":"0.3.0-rc.4.dev.5"}' });
  await assert.rejects(legacy.flow.connect('待检查的主机'), /无法确认原生主机的版本声明/);
  assert.deepEqual(legacy.operations, ['/opt/polyforge/current/tailscale/tailscale --socket /var/lib/polyforge/station/tailscale/tailscaled.sock status --json']);
  const invalid = fixture({ status: 200, body: '<html>' });
  await assert.rejects(invalid.flow.connect('待检查的主机'), /没有返回有效的声明/);
  assert.deepEqual(invalid.operations, ['/opt/polyforge/current/tailscale/tailscale --socket /var/lib/polyforge/station/tailscale/tailscaled.sock status --json']);
});
