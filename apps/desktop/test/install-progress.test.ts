// carries: apps/desktop/src/renderer/settings/install-progress.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyPrepareEvent, checkRowsAlign, checkRowsItem, checkRowsStart, checkRowsUnfinished, engineRefusalLine, failPrepareRow, installBarOf, installElapsedSeconds, installStageOf, installStepRows, interruptedVersion, legacyInterrupted, outcomeOf, pollsItself, prepareRowsStart, wizardScreenOf, wizardStepBar } from '../src/renderer/settings/install-progress.ts';

const ev = (step: string, name: string, extra = {}) => ({ step, ev: name, ...extra });

test('the stage walks ①–④: offline, preflight, the operation, and its completion', () => {
  assert.equal(installStageOf({ connected: false, events: [] }), 0);
  assert.equal(installStageOf({ connected: true, events: [] }), 1);
  assert.equal(installStageOf({ connected: true, events: [ev('preflight', 'start')] }), 1);
  assert.equal(installStageOf({ connected: true, events: [ev('claim', 'start')] }), 2);
  assert.equal(installStageOf({ connected: true, events: [ev('preflight', 'done'), ev('host-files', 'start')] }), 2);
  // undo-* and cancel stay in ③; a failure or a rollback stops there too.
  assert.equal(installStageOf({ connected: true, events: [ev('migrate', 'start'), ev('undo-stop', 'start')] }), 2);
  assert.equal(installStageOf({ connected: true, events: [ev('verify', 'start')], done: 'failed' }), 2);
  assert.equal(installStageOf({ connected: true, events: [ev('commit', 'done')], done: 'rolled-back' }), 2);
  assert.equal(installStageOf({ connected: true, events: [ev('commit', 'done')], done: 'committed' }), 3);
});

test('an operation is polled by itself until it ends or stops; another client\'s only where the window follows it', () => {
  const statuses = ['waiting', 'running', 'committed', 'rolled-back', 'failed', 'stuck', 'blocked'] as const;
  assert.deepEqual(statuses.filter(status => outcomeOf({ status })), ['committed', 'rolled-back', 'failed']);
  assert.equal(outcomeOf(null), undefined);
  for (const onBusy of ['follow', 'wait'] as const) {
    assert.deepEqual(statuses.filter(status => pollsItself({ status }, onBusy)), ['waiting', 'running']);
  }
  const busy = { kind: 'upgrade', client: 'other', startedAt: '', step: 'start', phase: 'running', id: 'op', attempt: 1, pid: 1, events: [] } as const;
  assert.equal(pollsItself({ status: 'blocked', busy: { ...busy, events: [] } }, 'follow'), true);
  assert.equal(pollsItself({ status: 'blocked', busy: { ...busy, events: [] } }, 'wait'), false);
});

test('a preparation request that ends without a fail event still marks its current step failed', () => {
  const running = applyPrepareEvent(prepareRowsStart(), { kind: 'prepare', step: 'download', state: 'running' });
  assert.deepEqual(failPrepareRow(running).map(row => `${row.step}:${row.state}`),
    ['recheck:done', 'download:fail', 'verify:pending', 'unpack:pending']);
  const failed = applyPrepareEvent(running, { kind: 'prepare', step: 'download', state: 'fail', code: 'fetch' });
  assert.deepEqual(failPrepareRow(failed), failed);
});

test('the step list keeps each step once, marks the ones before the last done and a failed one with its code', () => {
  assert.deepEqual(installStepRows([
    ev('claim', 'start', { t: '2026-12-16T01:00:00Z' }),
    ev('claim', 'done'),
    ev('preflight', 'start', { t: '2026-12-16T01:00:02Z' }),
    ev('preflight', 'fail', { code: 'hostop-openssl-missing' }),
    ev('host-files', 'start'),
  ]), [
    { step: 'claim', state: 'done', at: '2026-12-16T01:00:00Z' },
    { step: 'preflight', state: 'fail', code: 'hostop-openssl-missing', at: '2026-12-16T01:00:02Z' },
    { step: 'host-files', state: 'current' },
  ]);
  // A committed operation ticks every step; a skipped step reads as done, and terminal events stay out of the rows.
  assert.deepEqual(installStepRows([ev('verify', 'skip'), ev('commit', 'done')], 'committed'), [
    { step: 'verify', state: 'done' },
    { step: 'commit', state: 'done' },
  ]);
  assert.deepEqual(installStepRows([]), []);
});

test('the rows follow the last attempt only: an earlier failure does not outlive a resume', () => {
  assert.deepEqual(installStepRows([
    ev('claim', 'start', { t: '2026-12-16T01:00:00Z', attempt: 1 }),
    ev('host-files', 'fail', { attempt: 1, code: 'hostop-openssl-missing' }),
    ev('claim', 'start', { t: '2026-12-16T01:02:00Z', attempt: 2 }),
    ev('host-files', 'done', { attempt: 2 }),
    ev('select', 'start', { attempt: 2, t: '2026-12-16T01:03:00Z' }),
  ]), [
    { step: 'claim', state: 'done', at: '2026-12-16T01:02:00Z' },
    { step: 'host-files', state: 'done' },
    { step: 'select', state: 'current', at: '2026-12-16T01:03:00Z' },
  ]);
});

test('the bar fills by the steps that finished, and a committed operation fills it', () => {
  assert.equal(installBarOf([]), 0);
  const rows = installStepRows([ev('claim', 'start'), ev('claim', 'done'), ev('host-files', 'start')]);
  assert.equal(installBarOf(rows), 0.5);
  assert.equal(installBarOf(rows, 'failed'), 0.5);
  assert.equal(installBarOf(installStepRows([ev('claim', 'start')], 'committed')), 1);
});

test('the engine refusal line is the last pf daemon: line of the host log', () => {
  assert.equal(engineRefusalLine(undefined), undefined);
  assert.equal(engineRefusalLine('nothing but station lines'), undefined);
  assert.equal(engineRefusalLine('station: engine down\npf daemon: refusing to start: default Cell\nstation: engine down, retry in 30s'),
    'pf daemon: refusing to start: default Cell');
  assert.equal(engineRefusalLine('pf daemon: older verdict\npf daemon: newer verdict'), 'pf daemon: newer verdict');
  assert.equal(engineRefusalLine('station: prefix pf daemon: refusing to start: default Cell'),
    'pf daemon: refusing to start: default Cell');
});

test('a terminal failed marks its row red even without a fail line before it, and a rollback ticks the last row', () => {
  // An uninstall's finish fails with no fail event: the terminal line itself is the only witness.
  assert.deepEqual(installStepRows([
    ev('uninstall-pause', 'start', { t: '2026-12-16T01:00:00Z' }),
    ev('uninstall-stop', 'start', { t: '2026-12-16T01:00:30Z' }),
    ev('uninstall-stop', 'failed', { code: 'hostop-stop-failed' }),
  ], 'failed'), [
    { step: 'uninstall-pause', state: 'done', at: '2026-12-16T01:00:00Z' },
    { step: 'uninstall-stop', state: 'fail', code: 'hostop-stop-failed', at: '2026-12-16T01:00:30Z' },
  ]);
  // A rollback ends with its undo steps, not with the step that failed still hanging on 「…」.
  assert.deepEqual(installStepRows([
    ev('verify', 'fail', { code: 'hostop-readiness-timeout' }),
    ev('undo-stop', 'start'),
    ev('undo-commit', 'done'),
  ], 'rolled-back'), [
    { step: 'verify', state: 'fail', code: 'hostop-readiness-timeout' },
    { step: 'undo-stop', state: 'done' },
    { step: 'undo-commit', state: 'done' },
  ]);
});

test('the wizard screen follows only its own install: finished records from an earlier visit stay in ②', () => {
  const screen = (progress: Parameters<typeof wizardScreenOf>[0]['progress'], adopted?: string) =>
    wizardScreenOf({ connected: true, opened: false, progress, ...(adopted !== undefined && { adopted }) });
  assert.equal(screen(null), 'checks');
  // Another client's live operation and a dead owner's record show their own card in ③.
  assert.equal(screen({ status: 'blocked', events: [], busy: { id: 'op_other' } }), 'install');
  // A committed uninstall left by an earlier visit does not pass for a finished install: ②, not ④.
  assert.equal(screen({ status: 'committed', events: [], op: { id: 'op_old', kind: 'uninstall' } }), 'checks');
  // A failed upgrade from the manage window does not hold the failure card either.
  assert.equal(screen({ status: 'failed', events: [], op: { id: 'op_up', kind: 'upgrade' } }), 'checks');
  // An install still under way is adopted on connecting: ③, and its own failure keeps the retry card.
  const op = { id: 'op_install', kind: 'install', to: '0.3.0-rc.5' };
  assert.equal(screen({ status: 'running', events: [], op }), 'install');
  assert.equal(screen({ status: 'failed', events: [], op }, 'op_install'), 'install');
  assert.equal(screen({ status: 'stuck', events: [], op }), 'install');
  // The same finished record, unadopted, is an earlier visit's outcome: ②.
  assert.equal(screen({ status: 'failed', events: [], op }), 'checks');
  assert.equal(screen({ status: 'committed', events: [], op }), 'checks');
  // This visit's own install commits into ④; an opened host is ④ whatever the record says.
  assert.equal(screen({ status: 'committed', events: [], op }, 'op_install'), 'done');
  assert.equal(wizardScreenOf({ connected: true, opened: true, progress: null }), 'done');
  // No session is ①; a blocked answer without a busy card stays in ②.
  assert.equal(wizardScreenOf({ connected: false, opened: false, progress: null }), 'connect');
  assert.equal(screen({ status: 'blocked', events: [] }), 'checks');
});
test('connect flow screens: installed host opens the connect-existing screen and expired records fall back', () => {
  const base = { connected: true, opened: false, checkMode: 'connect' as const };
  assert.equal(wizardScreenOf({ ...base, progress: null }), 'connect-existing');
  assert.equal(wizardScreenOf({ ...base, progress: { status: 'expired', events: [] } }), 'connect-existing');
  assert.equal(wizardScreenOf({ ...base, checkMode: 'install', progress: { status: 'expired', events: [] } }), 'checks');
  assert.equal(wizardScreenOf({ ...base, progress: { status: 'committed', events: [], op: { id: 'op_up', kind: 'upgrade' } }, adopted: 'op_up', upgrading: true }), 'done');
  assert.equal(wizardScreenOf({ ...base, upgrading: true, progress: null }), 'checks');
});
test('wizardStepBar shows 3 stages in connect flow and moves on pending before any reply', () => {
  assert.deepEqual(wizardStepBar({ screen: 'connect', flow: 'install', pending: 'checking' }), { at: 1, variant: 'install' });
  assert.deepEqual(wizardStepBar({ screen: 'checks', flow: 'install', pending: 'installing', error: true }), { at: 2, variant: 'install' });
  assert.deepEqual(wizardStepBar({ screen: 'connect-existing', flow: 'connect', pending: 'opening' }), { at: 2, variant: 'connect' });
  assert.deepEqual(wizardStepBar({ screen: 'connect-existing', flow: 'connect', pending: 'upgrading' }), { at: 2, variant: 'install' });
  assert.deepEqual(wizardStepBar({ screen: 'done', flow: 'connect' }), { at: 3, variant: 'connect' });
  assert.deepEqual(wizardStepBar({ screen: 'checks', flow: 'install', error: true }), { at: 1, variant: 'install', error: true });
});
test('legacyInterrupted turns an unknown-version install record into the non-resumable card', () => {
  const progress = { status: 'stuck', op: { id: 'op_old', kind: 'install', to: '0.3.0-dev.20261215.1' },
    events: [{ step: 'claim', ev: 'start', t: '2026-12-15T10:33:00Z', attempt: 2 }, { step: 'select', ev: 'start', attempt: 2 }] };
  const check = { installed: '0.3.0-rc.5', versions: [{ version: '0.3.0-rc.6' }] };
  assert.deepEqual(legacyInterrupted(progress, check), { kind: 'install', client: 'desktop', startedAt: '2026-12-15T10:33:00Z',
    step: 'select', phase: 'stuck', to: '0.3.0-dev.20261215.1', id: 'op_old', attempt: 2, pid: 0,
    release: '0.3.0-dev.20261215.1', events: progress.events });
  assert.equal(legacyInterrupted(progress, { versions: [{ version: '0.3.0-dev.20261215.1' }] }), undefined);
  assert.equal(legacyInterrupted({ ...progress, busy: { id: 'op_b' } }, check), undefined);
  // Before the preflight arrives the record is still shown, but its version is unconfirmed (neutral card).
  assert.equal(interruptedVersion(progress, undefined), 'checking');
  assert.equal(interruptedVersion(progress, check), 'old');
  assert.equal(interruptedVersion(progress, { installed: '0.3.0-dev.20261215.1' }), 'known');
  assert.deepEqual(legacyInterrupted(progress, undefined), legacyInterrupted(progress, check));
});
test('installElapsedSeconds only counts this visit and floors at ownSince', () => {
  const progress = { status: 'running', op: { id: 'op_now', kind: 'install' },
    events: [{ step: 'claim', ev: 'start', t: '2026-12-15T10:00:00Z', attempt: 1 },
      { step: 'select', ev: 'start', t: '2026-12-16T12:00:10Z', attempt: 2 }] };
  const ownSince = Date.parse('2026-12-16T12:00:05Z');
  assert.equal(installElapsedSeconds({ progress, ownOpId: 'op_now', ownSince, now: Date.parse('2026-12-16T12:00:45Z') }), 35);
  assert.equal(installElapsedSeconds({ progress, ownOpId: 'op_other', ownSince, now: Date.parse('2026-12-16T12:01:00Z') }), undefined);
  assert.equal(installElapsedSeconds({ progress: { ...progress, status: 'committed' }, ownOpId: 'op_now', ownSince, now: Date.parse('2026-12-16T12:01:00Z') }), undefined);
});

test('streamed check rows start pending, insert conditional items in fixed order and align with the final checks', () => {
  const start = checkRowsStart(['linux', 'root', 'owner', 'host-files']);
  assert.deepEqual(start, [{ id: 'linux', state: 'checking' }, { id: 'root', state: 'checking' },
    { id: 'owner', state: 'checking' }, { id: 'host-files', state: 'checking' }]);
  const withRootInstall = checkRowsItem(start, 'connect', { id: 'root-install', status: 'fail', message: 'root 安装' });
  assert.deepEqual(withRootInstall.map(row => row.id), ['linux', 'root', 'owner', 'host-files', 'root-install']);
  assert.deepEqual(checkRowsItem(start, 'connect', { id: 'linux', status: 'pass', message: 'Linux 已支持。' })[0],
    { id: 'linux', state: 'pass', message: 'Linux 已支持。' });
  const installStart = checkRowsStart(['linux', 'account', 'glibc', 'tools', 'git', 'owner', 'ports', 'disk']);
  const withOtherPf = checkRowsItem(installStart, 'install', { id: 'other-pf-daemon', status: 'warn', message: '另一个 pf' });
  assert.deepEqual(withOtherPf.map(row => row.id), ['linux', 'account', 'glibc', 'tools', 'git', 'owner',
    'other-pf-daemon', 'ports', 'disk']);
  const withChannel = checkRowsItem(withOtherPf, 'install', { id: 'channel', status: 'warn', message: '频道读取失败' });
  assert.deepEqual(withChannel.map(row => row.id), ['linux', 'account', 'glibc', 'tools', 'git', 'owner',
    'other-pf-daemon', 'ports', 'disk', 'channel']);
  assert.deepEqual(checkRowsAlign([{ id: 'linux', status: 'pass', message: 'Linux 已支持。' },
    { id: 'root-install', status: 'fail', message: 'root 安装' }]), [{ id: 'linux', state: 'pass', message: 'Linux 已支持。' },
    { id: 'root-install', state: 'fail', message: 'root 安装' }]);
});
test('a failed check leaves finished rows and marks only pending rows unfinished', () => {
  assert.deepEqual(checkRowsUnfinished([{ id: 'linux', state: 'pass', message: 'Linux 已支持。' },
    { id: 'tools', state: 'warn', message: '建议' }, { id: 'owner', state: 'checking' }]),
  [{ id: 'linux', state: 'pass', message: 'Linux 已支持。' }, { id: 'tools', state: 'warn', message: '建议' },
    { id: 'owner', state: 'unfinished' }]);
});

test('the preparation rows walk 复核预检, download, verify and unpack ahead of hostop steps', () => {
  let rows = prepareRowsStart();
  assert.deepEqual(rows.map(row => `${row.step}:${row.state}`),
    ['recheck:current', 'download:pending', 'verify:pending', 'unpack:pending']);
  const apply = (step: 'recheck' | 'download' | 'verify' | 'unpack', state: 'running' | 'done' | 'fail', code?: string) => {
    rows = applyPrepareEvent(rows, { kind: 'prepare', step, state, ...(code !== undefined && { code }) } as Parameters<typeof applyPrepareEvent>[1]);
  };
  apply('recheck', 'done');
  assert.deepEqual(rows.map(row => row.state), ['done', 'current', 'pending', 'pending']);
  apply('download', 'running'); apply('download', 'done');
  apply('verify', 'running'); apply('verify', 'done');
  apply('unpack', 'running');
  assert.deepEqual(rows.map(row => row.state), ['done', 'done', 'done', 'current']);
  apply('unpack', 'done');
  assert.deepEqual(rows.map(row => row.state), ['done', 'done', 'done', 'done']);
  let failed = applyPrepareEvent(prepareRowsStart(), { kind: 'prepare', step: 'recheck', state: 'done' });
  failed = applyPrepareEvent(failed, { kind: 'prepare', step: 'download', state: 'running' });
  failed = applyPrepareEvent(failed, { kind: 'prepare', step: 'download', state: 'fail', code: 'fetch' });
  assert.deepEqual(failed, [
    { step: 'recheck', state: 'done' }, { step: 'download', state: 'fail', code: 'fetch' },
    { step: 'verify', state: 'pending' }, { step: 'unpack', state: 'pending' },
  ]);
});

test('preparation opens the install screen and keeps stage ③', () => {
  assert.equal(wizardScreenOf({ connected: true, opened: false, progress: null, preparing: true }), 'install');
  assert.equal(wizardScreenOf({ connected: false, opened: false, progress: null, preparing: true }), 'connect');
  assert.equal(wizardStepBar({ screen: 'checks', flow: 'install', pending: 'installing' }).at, 2);
});
