// The menu bar's item in the background mode (main/menu-bar.ts, HOST-BACKGROUND polyforge#331): a status line for this
// Mac's host, 「打开 Polyforge」, 「停止本机并退出」 and 「退出 Polyforge（本机继续运行）」; it shows while the host runs in
// the background mode, checks every 30 s (and on wake) that the container still runs, and only reads.
import assert from 'node:assert/strict';
import test from 'node:test';
import { MENU_BAR_CHECK_MS, menuBar, menuBarIcon, menuBarItems } from '../src/main/menu-bar.ts';
import type { MenuBarPhase, MenuBarTray } from '../src/main/menu-bar.ts';
import { WORKSTATION_COPY } from '../src/shared/workstation-copy.ts';

const copy = WORKSTATION_COPY.menuBar;
const settle = () => new Promise(resolve => setImmediate(resolve));

test('the menu: the host\'s state (not clickable), open, stop and quit, and quit keeping the host', () => {
  const clicked: string[] = [];
  const items = menuBarItems('running', { open: () => clicked.push('open'), stopAndQuit: () => clicked.push('stop'), quit: () => clicked.push('quit') });
  assert.deepEqual(items.map(item => item.type === 'separator' ? '—' : [item.label, item.enabled !== false]), [
    ['本机：运行中', false], ['打开 Polyforge', true], '—', ['停止本机并退出', true], ['退出 Polyforge（本机继续运行）', true],
  ]);
  for (const item of items) (item.click as (() => void) | undefined)?.();
  assert.deepEqual(clicked, ['open', 'stop', 'quit']);
  assert.equal(menuBarItems('unreachable', { open() {}, stopAndQuit() {}, quit() {} })[0].label, '本机：无法连接本地运行环境');
  for (const phase of Object.keys(copy.state)) assert.match(copy.state[phase as MenuBarPhase], /^本机：/);
});

test('the icon is a 16 pt template image at 1× and 2×: black with alpha only', () => {
  for (const scale of [1, 2]) {
    const { width, height, bitmap } = menuBarIcon(scale);
    assert.deepEqual([width, height, bitmap.length], [16 * scale, 16 * scale, 16 * scale * 16 * scale * 4]);
    let opaque = 0;
    for (let at = 0; at < bitmap.length; at += 4) {
      // BGRA, premultiplied: a template image's colour is black, its shape the alpha.
      assert.deepEqual([bitmap[at], bitmap[at + 1], bitmap[at + 2]], [0, 0, 0]);
      if (bitmap[at + 3] > 200) opaque++;
    }
    assert.ok(opaque > 0 && opaque < width * height / 2, `${opaque}`);
  }
});

function harness(phase: () => MenuBarPhase, probe: () => Promise<boolean | undefined>) {
  const trays: { menu: string[]; tooltip: string; destroyed: boolean }[] = [];
  const timers = new Set<() => void>();
  const bar = menuBar({
    createTray(): MenuBarTray {
      const tray = { menu: [] as string[], tooltip: '', destroyed: false };
      trays.push(tray);
      return {
        setMenu: items => { tray.menu = items.filter(item => item.type !== 'separator').map(item => item.label!); },
        setToolTip: text => { tray.tooltip = text; },
        destroy: () => { tray.destroyed = true; },
      };
    },
    phase, probe, open() {}, stopAndQuit() {}, quit() {},
    every(ms, tick) {
      assert.equal(ms, MENU_BAR_CHECK_MS);
      timers.add(tick);
      return () => timers.delete(tick);
    },
  });
  const tick = async () => {
    for (const run of [...timers]) run();
    await settle();
  };
  return { bar, trays, timers, tick };
}

test('it shows once, follows the host\'s state, checks the container every 30 s and on wake, and goes with the host', { timeout: 10_000 }, async () => {
  let phase: MenuBarPhase = 'running';
  let running: boolean | undefined = true;
  let probes = 0;
  const h = harness(() => phase, async () => { probes++; return running; });
  assert.equal(MENU_BAR_CHECK_MS, 30_000);
  h.bar.sync(true);
  h.bar.sync(true);
  await settle();
  assert.equal(h.trays.length, 1);
  assert.equal(h.trays[0].menu[0], '本机：运行中');
  assert.equal(h.trays[0].tooltip, 'Polyforge · 本机：运行中');
  assert.equal(probes, 1);
  // The container stopped behind the app's back: the line says so; the host's own state is not changed.
  running = false;
  await h.tick();
  assert.equal(h.trays[0].menu[0], '本机：已停止');
  running = undefined;
  h.bar.wake();
  await settle();
  assert.equal(h.trays[0].menu[0], '本机：无法连接本地运行环境');
  assert.equal(probes, 3);
  // While the host is busy its own state shows; the check only runs on a running host.
  phase = 'updating';
  h.bar.sync(true);
  await h.tick();
  assert.equal(h.trays[0].menu[0], '本机：正在更新…');
  assert.equal(probes, 3);
  phase = 'running';
  running = true;
  await h.tick();
  assert.equal(h.trays[0].menu[0], '本机：运行中');
  h.bar.sync(false);
  assert.equal(h.trays[0].destroyed, true);
  assert.equal(h.timers.size, 0);
  h.bar.sync(false);
  h.bar.sync(true);
  assert.equal(h.trays.length, 2);
});

test('a check that answers after the item went changes nothing', { timeout: 10_000 }, async () => {
  let answer!: (value: boolean) => void;
  const h = harness(() => 'running', () => new Promise(resolve => { answer = resolve; }));
  h.bar.sync(true);
  const tray = h.trays[0];
  const before = [...tray.menu];
  h.bar.sync(false);
  answer(false);
  await settle();
  assert.deepEqual(tray.menu, before);
});
