// Closing and quitting the Mac app (main/app-quit.ts, CLOSE-QUIT polyforge#332): the red button, ⌘W and ⌘Q are one quit
// that stops this Mac's host (kept, not removed) behind 「正在保存本机现场…」 and then quits; a remote host's page only
// disconnects; a slow or failed stop says so and offers 「强制退出」. The fake app below does what Electron's does: quit()
// emits before-quit to every listener, and only when none prevented it closes each window, whose 'close' may prevent it
// again; the menu's role 'close' (⌘W) closes the focused window as the red button does, role 'quit' (⌘Q) is app.quit().
import assert from 'node:assert/strict';
import test from 'node:test';
import type { MenuItemConstructorOptions } from 'electron';
import { applicationMenu } from '../src/main/app-menu.ts';
import { closeAction, QUIT_PATIENCE_MS, quitFlow } from '../src/main/app-quit.ts';
import type { HostMode } from '../src/main/app-quit.ts';
import type { QuitView } from '../src/launcher/bridge.ts';
import { WORKSTATION_COPY } from '../src/shared/workstation-copy.ts';

type Event = { preventDefault(): void; prevented: boolean };
const event = (): Event => ({ prevented: false, preventDefault() { this.prevented = true; } });
const settle = () => new Promise(resolve => setImmediate(resolve));

function harness(options: { local?: boolean; remote?: boolean; held?: () => boolean; mode?: () => HostMode } = {}) {
  const local = options.local ?? true;
  let resolveStop!: () => void;
  let rejectStop!: (error: Error) => void;
  const stop = new Promise<void>((ok, fail) => { resolveStop = ok; rejectStop = fail; });
  const calls = { begin: 0, quit: 0, exit: 0, hide: 0 };
  // Whether each begin kept this Mac's host running (the background mode's quit).
  const kept: boolean[] = [];
  // What a forced quit does before it exits (index.ts: the copied host key leaves the clipboard), in order.
  const forced: string[] = [];
  let finishCleanup!: () => void;
  const views: QuitView[] = [];
  let now = 0;
  const tickers = new Set<() => void>();
  const beforeQuit: ((event: Event) => void)[] = [];
  const windowClose: ((event: Event) => void)[] = [];
  const state = { ended: false, windowOpen: true };
  const app = {
    quit() {
      calls.quit++;
      const quitting = event();
      for (const listener of beforeQuit) listener(quitting);
      if (quitting.prevented) return;
      if (state.windowOpen) {
        const closing = event();
        for (const listener of windowClose) listener(closing);
        if (closing.prevented) return;
        state.windowOpen = false;
      }
      state.ended = true;
    },
    exit() {
      calls.exit++;
      state.ended = true;
    },
  };
  // The red button: the window's 'close', which closes it unless a listener prevents that.
  const closeWindow = () => {
    if (!state.windowOpen) return;
    const closing = event();
    for (const listener of windowClose) listener(closing);
    if (!closing.prevented) state.windowOpen = false;
  };
  const flow = quitFlow({
    mode: options.mode ?? (() => 'foreground'),
    held: options.held ?? (() => false),
    begin(keep) {
      calls.begin++;
      kept.push(keep);
      return { stop: local && !keep ? stop : undefined, remote: options.remote ?? false };
    },
    hide: () => { calls.hide++; },
    show: view => views.push(view),
    quit: () => app.quit(),
    exit: () => { forced.push('exit'); app.exit(); },
    cleanup: () => {
      forced.push('cleanup');
      return new Promise<void>(resolve => { finishCleanup = resolve; });
    },
    clock: {
      now: () => now,
      every(_ms, tick) {
        tickers.add(tick);
        return () => tickers.delete(tick);
      },
    },
  });
  // remote-install.ts's quit gate comes first and prevents the quit while its question is up.
  beforeQuit.push(event => { if (options.held?.()) event.preventDefault(); });
  beforeQuit.push(event => flow.beforeQuit(event));
  windowClose.push(event => flow.closeWindow(event));
  // The menu's ⌘W and ⌘Q (app-menu.ts) by their roles, as Electron runs them.
  const menu = applicationMenu('darwin', {
    openSettings() {}, connectionSettings() {}, reloadWorkstation() {}, updateWorkstation() {}, cancelLocalUpdate() {},
  });
  const roles = menu.flatMap(item => item.submenu as MenuItemConstructorOptions[]).map(item => item.role);
  const role = (name: 'close' | 'quit') => {
    assert.ok(roles.includes(name), `the menu has role ${name}`);
    return name === 'close' ? closeWindow : () => app.quit();
  };
  const advance = (ms: number) => {
    now += ms;
    for (const tick of [...tickers]) tick();
  };
  return {
    flow, app, calls, kept, views, state, closeWindow, role, advance, tickers, forced, finishCleanup: () => finishCleanup(),
    resolveStop: () => resolveStop(), rejectStop: (error: Error) => rejectStop(error),
  };
}

test('the red button, ⌘W and ⌘Q are one quit: this Mac\'s host stops once behind 「正在保存本机现场…」, then the app quits', { timeout: 10_000 }, async () => {
  const ways = {
    'red button': (h: ReturnType<typeof harness>) => h.closeWindow(),
    '⌘W': (h: ReturnType<typeof harness>) => h.role('close')(),
    '⌘Q': (h: ReturnType<typeof harness>) => h.role('quit')(),
  };
  for (const [name, trigger] of Object.entries(ways)) {
    const h = harness();
    trigger(h);
    assert.equal(h.calls.begin, 1, name);
    assert.deepEqual(h.views, [{ phase: 'stopping', seconds: 0, remote: false }], name);
    assert.equal(h.flow.quitting, true, name);
    // The window stays with the box while the host stops; nothing has quit yet.
    assert.deepEqual(h.state, { ended: false, windowOpen: true }, name);
    h.advance(1_000);
    h.advance(1_000);
    assert.deepEqual(h.views.map(view => view.phase === 'failed' ? view.reason : view.seconds), [0, 1, 2], name);
    h.resolveStop();
    await settle();
    assert.deepEqual(h.state, { ended: true, windowOpen: false }, name);
    assert.equal(h.calls.begin, 1, name);
    assert.equal(h.calls.exit, 0, name);
    assert.equal(h.tickers.size, 0, `${name}: the ticker stops`);
  }
  assert.equal(closeAction('foreground'), 'quit');
  assert.equal(closeAction('background'), 'hide');
});

test('closing or quitting again while the host stops keeps the box and stops nothing twice', { timeout: 10_000 }, async () => {
  const h = harness();
  h.role('quit')();
  h.closeWindow();
  h.role('close')();
  h.role('quit')();
  assert.equal(h.calls.begin, 1);
  assert.deepEqual(h.state, { ended: false, windowOpen: true });
  // 强制退出 is not offered yet: the button's request does nothing.
  h.flow.forceQuit();
  assert.equal(h.calls.exit, 0);
  h.resolveStop();
  await settle();
  assert.deepEqual(h.state, { ended: true, windowOpen: false });
});

test('a stop that takes longer than the patience offers 强制退出 while it still waits; 强制退出 exits at once', { timeout: 10_000 }, async () => {
  const h = harness();
  h.closeWindow();
  h.advance(QUIT_PATIENCE_MS - 1_000);
  assert.equal(h.views.at(-1)?.phase, 'stopping');
  h.advance(1_000);
  assert.deepEqual(h.views.at(-1), { phase: 'slow', seconds: QUIT_PATIENCE_MS / 1_000, remote: false });
  assert.deepEqual(h.state, { ended: false, windowOpen: true });
  h.flow.forceQuit();
  // app.exit() skips will-quit and its cleanup: the forced quit runs it first and exits only once it is done.
  assert.deepEqual(h.forced, ['cleanup']);
  assert.equal(h.state.ended, false);
  h.flow.forceQuit();
  assert.deepEqual(h.forced, ['cleanup']);
  h.finishCleanup();
  await settle();
  assert.deepEqual(h.forced, ['cleanup', 'exit']);
  assert.equal(h.calls.exit, 1);
  assert.equal(h.state.ended, true);
  assert.equal(h.tickers.size, 0);
  // The stop ending afterwards quits nothing again.
  const quits = h.calls.quit;
  h.resolveStop();
  await settle();
  assert.equal(h.calls.quit, quits);
});

test('a stop that fails says why and offers 强制退出; the app does not quit by itself', { timeout: 10_000 }, async () => {
  const h = harness();
  h.role('quit')();
  h.rejectStop(new Error('无法停止本机，请检查本地运行环境。'));
  await settle();
  assert.deepEqual(h.views.at(-1), { phase: 'failed', reason: '无法停止本机，请检查本地运行环境。', remote: false });
  assert.deepEqual(h.state, { ended: false, windowOpen: true });
  assert.equal(h.tickers.size, 0);
  h.flow.forceQuit();
  h.finishCleanup();
  await settle();
  assert.deepEqual(h.forced, ['cleanup', 'exit']);
  assert.equal(h.state.ended, true);

  // After a failure there is nothing left to wait for: closing or quitting again quits.
  const again = harness();
  again.closeWindow();
  again.rejectStop(new Error(''));
  await settle();
  assert.equal((again.views.at(-1) as { reason: string }).reason, '无法停止本机。');
  again.closeWindow();
  assert.deepEqual(again.state, { ended: true, windowOpen: false });
  assert.equal(again.calls.exit, 0);
});

test('a remote host is never stopped: with only remote pages the app quits at once, and the box says they only disconnect', { timeout: 10_000 }, async () => {
  const remoteOnly = harness({ local: false, remote: true });
  remoteOnly.closeWindow();
  assert.equal(remoteOnly.calls.begin, 1);
  assert.deepEqual(remoteOnly.views, []);
  assert.deepEqual(remoteOnly.state, { ended: true, windowOpen: false });

  const both = harness({ remote: true });
  both.role('close')();
  assert.deepEqual(both.views, [{ phase: 'stopping', seconds: 0, remote: true }]);
  both.resolveStop();
  await settle();
  assert.equal(both.state.ended, true);
  // The words: the box names this Mac's host, and a remote host only disconnects.
  const copy = WORKSTATION_COPY.quit;
  assert.equal(copy.title, '正在保存本机现场…');
  assert.match(copy.remote, /^远程主机只断开连接，不会停止。$/);
  assert.equal(copy.force, '强制退出');
});

test('an image upgrade\'s question holds the quit: nothing stops until it is confirmed', { timeout: 10_000 }, async () => {
  let held = true;
  const h = harness({ held: () => held });
  h.closeWindow();
  assert.equal(h.calls.begin, 0);
  assert.equal(h.flow.quitting, false);
  assert.deepEqual(h.state, { ended: false, windowOpen: true });
  // Confirmed (remote-install.ts quits again): the same quit as any other.
  held = false;
  h.app.quit();
  assert.equal(h.calls.begin, 1);
  h.resolveStop();
  await settle();
  assert.equal(h.state.ended, true);
});

test('a cleanup that never ends does not keep 强制退出 from exiting: it exits after at most 2 s', { timeout: 10_000 }, async () => {
  const h = harness();
  h.role('quit')();
  h.rejectStop(new Error('无法停止本机，请检查本地运行环境。'));
  await settle();
  const started = Date.now();
  h.flow.forceQuit();
  await new Promise(resolve => setTimeout(resolve, 2_200));
  assert.deepEqual(h.forced, ['cleanup', 'exit']);
  assert.ok(Date.now() - started >= 1_900);
  assert.equal(h.state.ended, true);
});

// HOST-BACKGROUND (polyforge#331): in the background mode the red button and ⌘W only close the window — the app stays in
// the menu bar, this Mac's host runs on — and ⌘Q quits the app without stopping the host. The menu bar's 「停止本机并退出」
// is the foreground's quit: 「正在保存本机现场…」 until the host has stopped.
test('background mode: closing the window only hides the app, the host runs on; ⌘Q quits without stopping it', { timeout: 10_000 }, async () => {
  for (const close of ['red button', '⌘W'] as const) {
    const h = harness({ mode: () => 'background' });
    if (close === 'red button') h.closeWindow();
    else h.role('close')();
    assert.equal(h.calls.hide, 1, close);
    // The window closes (its pages with it); nothing quits, nothing stops.
    assert.deepEqual(h.state, { ended: false, windowOpen: false }, close);
    assert.deepEqual([h.calls.begin, h.calls.quit, h.views.length, h.flow.quitting], [0, 0, 0, false], close);
  }
  const h = harness({ mode: () => 'background' });
  h.role('quit')();
  assert.deepEqual(h.kept, [true]);
  assert.deepEqual(h.views, []);
  assert.deepEqual(h.state, { ended: true, windowOpen: false });
  assert.equal(h.calls.hide, 0);
});

test('background mode: 停止本机并退出 stops the host behind 「正在保存本机现场…」 and then quits, from the menu bar or the window', { timeout: 10_000 }, async () => {
  for (const windowOpen of [false, true]) {
    const h = harness({ mode: () => 'background' });
    if (!windowOpen) h.closeWindow();
    h.flow.stopAndQuit();
    assert.deepEqual(h.kept, [false]);
    assert.deepEqual(h.views, [{ phase: 'stopping', seconds: 0, remote: false }]);
    assert.equal(h.state.ended, false);
    // Asking again while it stops changes nothing.
    h.flow.stopAndQuit();
    h.role('quit')();
    assert.equal(h.calls.begin, 1);
    h.resolveStop();
    await settle();
    assert.equal(h.state.ended, true);
  }
  // A stop that fails offers 强制退出 as in the foreground; asking again then quits.
  const failed = harness({ mode: () => 'background' });
  failed.flow.stopAndQuit();
  failed.rejectStop(new Error('无法停止本机，请检查本地运行环境。'));
  await settle();
  assert.equal(failed.views.at(-1)?.phase, 'failed');
  failed.flow.stopAndQuit();
  assert.equal(failed.state.ended, true);
});

test('the mode that applies is read at each close: a host that is not running (or not settled) in the background quits as in the foreground', { timeout: 10_000 }, async () => {
  let mode: HostMode = 'foreground';
  const h = harness({ mode: () => mode });
  mode = 'background';
  h.closeWindow();
  assert.equal(h.calls.hide, 1);
  // Opened again (index.ts makes a new window); the host is no longer in the background mode's settled state.
  h.state.windowOpen = true;
  mode = 'foreground';
  h.closeWindow();
  assert.deepEqual(h.kept, [false]);
  assert.deepEqual(h.views, [{ phase: 'stopping', seconds: 0, remote: false }]);
  h.resolveStop();
  await settle();
  assert.equal(h.state.ended, true);
});
