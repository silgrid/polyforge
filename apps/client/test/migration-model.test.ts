// The 「数据迁移」 panel's pure rules (renderer/migration/migration-model.ts): sizes and times in people's words, which
// step a job is at and whether the panel polls it, the ④ line for each status, a refusal's sentence by its code, and the
// history merged across hosts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bridgeError, MigrationError, relayAnswer, settleBridge } from '../src/renderer/migration/migration-api.ts';
import type { MigrationJob, MigrationPackage } from '../src/renderer/migration/migration-api.ts';
import {
  duration, failureText, kitFailureText, madeJob, mergeHistory, moving, packageRows, pumpable, removable, sourceAddress, sshLabel, stage, transferLine,
} from '../src/renderer/migration/migration-model.ts';
import { MIGRATION_COPY as copy } from '../src/shared/migration-copy.ts';

const job = (patch: Partial<MigrationJob> = {}): MigrationJob => ({
  id: '0123456789abcdef', createdAt: Date.parse('2026-12-04T01:02:03Z'), host: 'gpu-01', workspace: { path: '/workspace/work', name: 'work' },
  source: { kind: 'ssh', label: 'root@10.0.0.5', host: '10.0.0.5', port: 22, user: 'root' }, status: 'login', keyRemoved: false, ...patch,
});

test('sizes and times read like the design\'s sketch', () => {
  assert.equal(duration(0.4), '1 秒');
  assert.equal(duration(42), '42 秒');
  assert.equal(duration(125), '3 分钟');
  assert.equal(duration(7_260), '2 小时 1 分钟');
});

test('a job\'s step, its polling and its removal follow its status', () => {
  assert.equal(stage(job({ status: 'login' })), 'login');
  assert.equal(stage(job({ status: 'needs-auth' })), 'transfer');
  assert.equal(stage(job({ status: 'ready' })), 'choose');
  for (const status of ['transferring', 'reconnecting', 'waiting-pump', 'verifying', 'canceled', 'failed'] as const) {
    assert.equal(stage(job({ status })), 'transfer', status);
  }
  assert.equal(stage(job({ status: 'importable' })), 'import');
  assert.equal(stage(job({ status: 'imported' })), 'import');
  assert.deepEqual(['login', 'ready', 'transferring', 'reconnecting', 'waiting-pump', 'verifying', 'importable', 'imported', 'canceled', 'failed',
    'needs-auth'].filter(status => moving(status as MigrationJob['status'])), ['transferring', 'reconnecting', 'waiting-pump', 'verifying']);
  assert.deepEqual(['login', 'ready', 'transferring', 'reconnecting', 'waiting-pump', 'verifying', 'importable', 'imported', 'canceled', 'failed',
    'needs-auth'].filter(status => removable(status as MigrationJob['status'])), ['importable', 'imported', 'canceled', 'failed', 'needs-auth']);
  // The Mac app moves bytes only for a job that waits for them (MIGX-MAC/interface.md §3 pumpLocal), never one already in place.
  assert.deepEqual(['login', 'ready', 'transferring', 'reconnecting', 'waiting-pump', 'verifying', 'importable', 'imported', 'canceled', 'failed',
    'needs-auth'].filter(status => pumpable(status as MigrationJob['status'])), ['transferring', 'reconnecting', 'waiting-pump']);
});

test('an SSH source goes as the host takes it: an IPv6 address without brackets, a label within 255', () => {
  assert.equal(sourceAddress(' [fd00::5] '), 'fd00::5');
  assert.equal(sourceAddress('[::1]'), '::1');
  assert.equal(sourceAddress(' 10.0.0.5 '), '10.0.0.5');
  assert.equal(sourceAddress('old.example.com'), 'old.example.com');
  assert.equal(sshLabel('root', '10.0.0.5'), 'root@10.0.0.5');
  assert.equal(sshLabel('deploy', 'a'.repeat(253)).length, 255);
});

test('the transfer line says how the bytes travel and what went wrong', () => {
  assert.equal(transferLine(job({ status: 'transferring', transport: 'samehost' })), copy.transfer.sameHost);
  assert.equal(transferLine(job({ status: 'transferring', transport: 'stream', fallbackReason: '目标工作空间是命名卷' })),
    copy.transfer.fallback('目标工作空间是命名卷'));
  assert.equal(transferLine(job({ status: 'transferring', transport: 'stream' })), copy.transfer.stream);
  assert.equal(transferLine(job({ status: 'transferring', source: { kind: 'mac-local', label: '本机 Docker' } })), copy.transfer.macLocal);
  assert.equal(transferLine(job({ status: 'reconnecting', transport: 'stream',
    progress: { received: 844_103_680, size: 1_288_490_188, rate: 0, eta: 0, stalledFor: 6, attempt: 2, retryIn: 4 } })),
  copy.transfer.reconnecting(4, '805 MB', 2));
  assert.equal(transferLine(job({ status: 'reconnecting', transport: 'stream',
    progress: { received: 1, size: 2, rate: 0, eta: 0, stalledFor: 6, attempt: 1 } })), copy.transfer.stalled);
  assert.equal(transferLine(job({ status: 'reconnecting', transport: 'samehost' })), copy.transfer.sameHostRestart);
  assert.equal(transferLine(job({ status: 'transferring', transport: 'stream', error: { code: 'source-changed', message: 'changed' } })),
    copy.transfer.sourceChanged);
  assert.equal(transferLine(job({ status: 'verifying' })), copy.transfer.verifying);
  assert.equal(transferLine(job({ status: 'waiting-pump' })), copy.transfer.waitingPump);
  assert.equal(transferLine(job({ status: 'needs-auth' })), copy.transfer.needsAuth);
  assert.equal(transferLine(job({ status: 'failed', error: { code: 'sha-mismatch', message: 'x' } })), copy.transfer.shaMismatch);
  assert.equal(transferLine(job({ status: 'failed', error: { code: 'ssh', message: 'docker: no such container' } })),
    copy.transfer.failed('docker: no such container'));
  assert.equal(transferLine(job({ status: 'canceled', keyRemoved: true })), copy.transfer.canceled);
  assert.equal(transferLine(job({ status: 'canceled', keyRemoved: false })), `${copy.transfer.canceled}${copy.transfer.keyLeft}`);
  assert.equal(transferLine(job({ status: 'importable' })), copy.transfer.done);
});

test('a refusal reads as the design\'s sentence for its code, else the host\'s own words', () => {
  const failure = (status: number, code: string | undefined, body: Record<string, unknown> = {}) =>
    new MigrationError(status, typeof body.error === 'string' ? body.error : 'raw', code, body);
  const at = { name: 'gpu-01', address: '10.0.0.5', port: 22 };
  assert.equal(failureText(failure(401, 'auth-failed'), at), copy.source.passwordWrong);
  // The host words a refused login per route (a wrong password, a key not installed yet, a key refused, a changed host key).
  const notInstalled = '那台机器还没有装上临时钥匙。请在那台机器上执行那一行命令，再点继续。';
  assert.equal(failureText(failure(401, 'auth-failed', { error: notInstalled }), at), notInstalled);
  const keyRejected = '那台机器拒绝了临时钥匙（可能已过期或被删除），请重新登录。';
  assert.equal(failureText(failure(409, 'auth-failed', { error: keyRejected }), at), keyRejected);
  assert.equal(failureText(failure(502, 'unreachable'), at), copy.source.unreachable('10.0.0.5', 22));
  // A 502 is the source machine: without its address at hand the host's own sentence names it, never the host itself.
  const sourceDown = '目标主机连不上 fd00::5:22。请确认它能访问那台机器。（No route to host）';
  assert.equal(failureText(failure(502, 'unreachable', { error: sourceDown }), { name: 'gpu-01' }), sourceDown);
  assert.equal(failureText(failure(403, 'docker-denied'), at), copy.source.dockerDenied);
  assert.equal(failureText(failure(404, 'docker-absent'), at), copy.source.dockerAbsent);
  assert.equal(failureText(failure(409, 'container-stopped'), at), copy.source.containerStopped);
  assert.equal(failureText(failure(422, 'not-package'), at), copy.source.notPackage);
  assert.equal(failureText(failure(404, 'kit-missing'), at), copy.kit.missing);
  assert.equal(failureText(failure(409, 'busy'), at), copy.transfer.busy);
  assert.equal(failureText(failure(507, 'no-space', { needed: 2_576_980_378, free: 1_181_116_006 }), at),
    copy.target.noSpace('2.4 GB', '1.1 GB'));
  assert.equal(failureText(failure(507, 'no-space', { error: '磁盘空间不足。' }), at), '磁盘空间不足。');
  assert.equal(failureText(failure(0, 'unreachable'), at), copy.failure.unreachable('gpu-01'));
  assert.equal(failureText(failure(0, 'timeout'), at), copy.failure.unreachable('gpu-01'));
  assert.equal(failureText(failure(0, 'key-rejected'), at), copy.failure.keyRejected('gpu-01'));
  assert.equal(failureText(failure(409, 'conflict', { error: '这个工作空间里已有另一个包的导入目录。' }), at), '这个工作空间里已有另一个包的导入目录。');
  assert.equal(failureText(new Error('boom'), at), 'boom');
});

test('the export tool refused: a host without the route (dev.29) or without the machine\'s own directories (dev.31) says its version cannot; a stopped container; the script\'s own reason', () => {
  const at = { name: 'gpu-01', address: '10.0.0.5', port: 22 };
  // dev.29's station answers a path it does not know with a bare 404: every refusal of the route itself names its code.
  assert.equal(kitFailureText(new MigrationError(404, 'Not found.', undefined, { error: 'Not found.' }), at), copy.kit.unsupported('gpu-01'));
  assert.equal(copy.kit.unsupported('gpu-01'), '目标主机 gpu-01 的版本还不能直接装进去。');
  // dev.30–dev.31 take a container only: their 400 for the machine itself (polyforge#319 a); a container's 400 is the host's words.
  assert.equal(kitFailureText(new MigrationError(400, '缺少字段：container', 'invalid'), at, true), copy.kit.unsupported('gpu-01'));
  assert.equal(kitFailureText(new MigrationError(400, '容器无效。', 'invalid'), at), '容器无效。');
  assert.equal(kitFailureText(new MigrationError(404, '主机上没有这个迁移任务。', 'not-found'), at), '主机上没有这个迁移任务。');
  assert.equal(kitFailureText(new MigrationError(404, 'x', 'kit-missing'), at), copy.kit.missing);
  assert.equal(kitFailureText(new MigrationError(409, 'x', 'container-stopped'), at), copy.kit.stopped);
  assert.equal(kitFailureText(new MigrationError(502, '装不进这个容器：tar: not found', 'install-failed'), at), '装不进这个容器：tar: not found');
  // The Mac app's own failures, through bridgeError.
  assert.equal(kitFailureText(bridgeError({ ok: false, code: 'install-failed', detail: 'mkdir: Permission denied' }, 'gpu-01'), at),
    '装不进这个容器：mkdir: Permission denied');
  assert.equal(kitFailureText(bridgeError({ ok: false, code: 'container-stopped' }, 'gpu-01'), at), copy.kit.stopped);
  assert.equal(kitFailureText(new MigrationError(502, 'x', 'unreachable'), at), copy.source.unreachable('10.0.0.5', 22));
});

test('a mac-local job the host made while the main process gave up waiting is found again by its source and workspace', () => {
  const input = { workspace: '/workspace/work', source: { kind: 'mac-local' as const, engine: 'docker-desktop' as const,
    container: 'c'.repeat(64), path: '/workspace/pf.tar.gz', size: 5, sha256: 'a'.repeat(64) } };
  const local = (patch: Partial<MigrationJob>) => job({ source: { kind: 'mac-local', label: 'c'.repeat(64), container: 'c'.repeat(64),
    path: '/workspace/pf.tar.gz' }, status: 'transferring', ...patch });
  // Newest first, as the host lists them: the newest one that fits, whether it moves or the package was already in place.
  const jobs = [local({ id: 'aaaaaaaaaaaaaaa1', status: 'canceled' }), local({ id: 'aaaaaaaaaaaaaaa2' }), local({ id: 'aaaaaaaaaaaaaaa3' })];
  assert.equal(madeJob(jobs, input)?.id, 'aaaaaaaaaaaaaaa2');
  assert.equal(madeJob([local({ id: 'aaaaaaaaaaaaaaa4', status: 'importable' })], input)?.id, 'aaaaaaaaaaaaaaa4');
  // Another package, container, workspace or source kind is not it.
  assert.equal(madeJob([local({ source: { kind: 'mac-local', label: 'x', container: 'c'.repeat(64), path: '/workspace/other.tar.gz' } })], input), undefined);
  assert.equal(madeJob([local({ source: { kind: 'mac-local', label: 'x', path: '/workspace/pf.tar.gz' } })], input), undefined);
  assert.equal(madeJob([local({ workspace: { path: '/workspace/alpha', name: 'alpha' } })], input), undefined);
  assert.equal(madeJob([job({ status: 'transferring' })], input), undefined);
  assert.equal(madeJob([local({ status: 'failed' })], input), undefined);
});

test('the history merges every host\'s jobs newest first and names the hosts it could not read', () => {
  const a = { key: 'self', name: '本主机' };
  const b = { key: 'r-1', name: 'gpu-01' };
  const c = { key: 'r-2', name: 'mac-mini' };
  const merged = mergeHistory([
    { host: a, jobs: [job({ id: 'aaaaaaaaaaaaaaaa', createdAt: Date.parse('2026-12-04T01:00:00Z') }),
      job({ id: 'bbbbbbbbbbbbbbbb', createdAt: Date.parse('2026-12-02T00:00:00Z') })] },
    { host: b, jobs: [job({ id: 'cccccccccccccccc', createdAt: Date.parse('2026-12-03T00:00:00Z') })] },
    { host: c, error: 'down' },
  ]);
  assert.deepEqual(merged.rows.map(row => [row.host.key, row.job.id]),
    [['self', 'aaaaaaaaaaaaaaaa'], ['r-1', 'cccccccccccccccc'], ['self', 'bbbbbbbbbbbbbbbb']]);
  assert.deepEqual(merged.unreachable, ['mac-mini']);
});

test('the Mac app\'s answers read as the host\'s refusals or in the page\'s words (MIGX-MAC/interface.md §1)', async () => {
  // A relayed host refusal keeps its status, code and body.
  assert.throws(() => relayAnswer({ ok: true, status: 507, body: { ok: false, error: 'No space.', code: 'no-space', needed: 3, free: 1 } }, 'gpu-01'),
    (error: MigrationError) => error.status === 507 && error.code === 'no-space' && error.body.needed === 3);
  assert.deepEqual(relayAnswer({ ok: true, status: 200, body: { jobs: [] } }, 'gpu-01'), { jobs: [] });
  // The main process's own sentence wins; without one the page names the failure.
  assert.equal(bridgeError({ ok: false, code: 'unreachable', message: 'gpu-01 当前离线。' }, 'gpu-01').message, 'gpu-01 当前离线。');
  assert.equal(bridgeError({ ok: false, code: 'unreachable' }, 'gpu-01').message, copy.failure.unreachable('gpu-01'));
  assert.equal(bridgeError({ ok: false, code: 'kit-corrupt' }, 'gpu-01').message, copy.failure.kitCorrupt);
  assert.equal(bridgeError({ ok: false, code: 'container-stopped' }, 'gpu-01').message, copy.source.containerStopped);
  assert.equal(bridgeError({ ok: false, code: 'docker-failed', detail: 'Cannot connect to the Docker daemon' }, 'gpu-01').message,
    copy.failure.docker('Cannot connect to the Docker daemon'));
  const hostError = bridgeError({ ok: false, code: 'host-error', status: 404, body: { ok: false, error: 'no kit', code: 'kit-missing' } }, 'gpu-01');
  assert.equal(failureText(hostError, { name: 'gpu-01' }), copy.kit.missing);
  // A write from a page that is not the shown one is refused by rejecting: it reads as that.
  assert.deepEqual(await settleBridge(() => Promise.reject(new Error('REFUSED'))), { ok: false, code: 'refused' });
  assert.equal(bridgeError({ ok: false, code: 'refused' }, 'gpu-01').message, copy.failure.refused);
});

test('the package list as the owner saw it: one row per sha256 with every place, its source, the imported one marked, test packages apart', { timeout: 10_000 }, () => {
  const sha = (c: string) => c.repeat(64);
  const real = { exportId: '1111222233334444', createdAt: '2026-12-06T07:22:00Z', environment: 'v0.2-workstation', workspace: '/workspace/demo-ws', entries: 9, bytes: 9 };
  const found: MigrationPackage[] = [
    { path: '/root/a/pf-v02-export-1.tar.gz', size: 10, mtime: Date.parse('2026-12-06T07:30:00Z'), sha256: sha('a'), manifest: real },
    { path: '/root/release/w/migrate-e2e/local/pf-v02-export-2.tar.gz', size: 20, mtime: Date.parse('2026-12-07T01:00:00Z'), sha256: sha('b'),
      manifest: { ...real, workspace: '/workspace', test: 'migrate-e2e' } },
    { path: '/home/u/copy/pf-v02-export-1.tar.gz', size: 10, mtime: Date.parse('2026-12-06T08:00:00Z'), sha256: sha('a'), manifest: real },
    { path: '/root/old/pf-v02-export-3.tar.gz', size: 30, mtime: '2026-12-05T00:00:00.000Z' },
    { path: '/root/v3/pf-v02-export-4.tar.gz', size: 40, mtime: Date.parse('2026-12-07T02:00:00Z'), sha256: sha('c'),
      manifest: { createdAt: '2026-12-07T02:00:00Z', environment: 'v0.3-host', workspace: '/workspace/team/' } },
    { path: '/root/v3/again/pf-v02-export-3.tar.gz', size: 30, mtime: Date.parse('2026-12-05T00:00:00Z') },
  ];
  const { rows, tests } = packageRows(found, [sha('a')]);
  assert.deepEqual(rows.map(row => [row.path, row.paths, row.workspace, row.environment, row.imported]), [
    ['/root/v3/pf-v02-export-4.tar.gz', ['/root/v3/pf-v02-export-4.tar.gz'], 'team', copy.source.environments['v0.3-host'], false],
    ['/root/a/pf-v02-export-1.tar.gz', ['/root/a/pf-v02-export-1.tar.gz', '/home/u/copy/pf-v02-export-1.tar.gz'], 'demo-ws', copy.source.environments['v0.2-workstation'], true],
    // No .sha256: nothing to tell two copies apart by, each its own row; no manifest summary: its source is unknown.
    ['/root/old/pf-v02-export-3.tar.gz', ['/root/old/pf-v02-export-3.tar.gz'], undefined, undefined, false],
    ['/root/v3/again/pf-v02-export-3.tar.gz', ['/root/v3/again/pf-v02-export-3.tar.gz'], undefined, undefined, false],
  ]);
  assert.equal(rows[1].createdAt, Date.parse('2026-12-06T07:22:00Z'));
  assert.equal(rows[2].createdAt, undefined);
  assert.equal(rows[2].mtime, Date.parse('2026-12-05T00:00:00Z'));
  assert.deepEqual(tests.map(row => [row.path, row.test, row.workspace]), [['/root/release/w/migrate-e2e/local/pf-v02-export-2.tar.gz', 'migrate-e2e', 'workspace']]);
  // An environment this page does not know is shown as the package names it; bare metal has its own word.
  assert.equal(packageRows([{ path: '/x', size: 1, mtime: 0, manifest: { environment: 'bare-metal' } }], []).rows[0].environment, copy.source.environments['bare-metal']);
  assert.equal(packageRows([{ path: '/x', size: 1, mtime: 0, manifest: { environment: 'v0.9-future' } }], []).rows[0].environment, 'v0.9-future');
  assert.deepEqual(packageRows([], []), { rows: [], tests: [] });
});
