import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BaseWindow, Rectangle, WebContentsView } from 'electron';
import { createStage } from '../src/main/host-stage.ts';

// Stand-ins for a BaseWindow, its root View and WebContentsViews: they keep what Electron keeps and log each call.
type Log = string[];

class FakeView {
  bounds?: Rectangle;
  visible = true;
  background?: string;
  readonly webContents;
  readonly name: string;
  constructor(name: string, log: Log) {
    this.name = name;
    let destroyed = false;
    this.webContents = {
      focus: () => { log.push(`focus ${name}`); },
      close: () => { log.push(`close ${name}`); destroyed = true; },
      isDestroyed: () => destroyed,
    };
    const record = <T>(call: string, apply: (value: T) => void) => (value: T) => { log.push(`${call} ${name}`); apply(value); };
    this.setBounds = record('bounds', (value: Rectangle) => { this.bounds = value; });
    this.setVisible = record('visible', (value: boolean) => { this.visible = value; });
    this.setBackgroundColor = (value: string) => { this.background = value; };
  }
  setBounds: (bounds: Rectangle) => void;
  setVisible: (visible: boolean) => void;
  setBackgroundColor: (color: string) => void;
}

function fakeWindow() {
  const log: Log = [];
  const children: FakeView[] = [];
  const listeners = new Map<string, (() => void)[]>();
  let size = [1280, 840];
  let destroyed = false;
  const window = {
    background: '',
    material: undefined as string | null | undefined,
    minimized: false,
    visible: false,
    contentView: {
      get children() { return [...children]; },
      addChildView(view: FakeView, index?: number) {
        const at = children.indexOf(view);
        if (at >= 0) children.splice(at, 1);
        children.splice(index ?? children.length, 0, view);
        log.push(`add ${view.name}${index === undefined ? '' : `@${index}`}`);
      },
      removeChildView(view: FakeView) {
        const at = children.indexOf(view);
        if (at >= 0) children.splice(at, 1);
        log.push(`remove ${view.name}`);
      },
    },
    getContentSize: () => size,
    setBackgroundColor(color: string) { window.background = color; },
    setVibrancy(type: string | null) { window.material = type; },
    isMinimized: () => window.minimized,
    isVisible: () => window.visible,
    isDestroyed: () => destroyed,
    on(event: string, listener: () => void) { listeners.set(event, [...listeners.get(event) ?? [], listener]); return window; },
  };
  return {
    log, children, window,
    view: (name: string) => new FakeView(name, log),
    resize(width: number, height: number, event = 'resize') {
      size = [width, height];
      for (const listener of listeners.get(event) ?? []) listener();
    },
    turn(event: 'show' | 'hide' | 'minimize' | 'restore') {
      window.visible = event === 'show' || event === 'restore';
      window.minimized = event === 'minimize';
      for (const listener of listeners.get(event) ?? []) listener();
    },
    destroy() { destroyed = true; },
  };
}

const stageOf = (fake: ReturnType<typeof fakeWindow>, platform = 'linux') =>
  createStage(fake.window as unknown as BaseWindow, '#f7f7f8', platform);
const asView = (view: FakeView) => view as unknown as WebContentsView;
const names = (views: FakeView[]) => views.map(view => view.name);
const full = { x: 0, y: 0, width: 1280, height: 840 };

test('a page that loads waits hidden at the bottom, at full size, under the shown one', () => {
  const fake = fakeWindow();
  const stage = stageOf(fake);
  const [a, b] = [fake.view('a'), fake.view('b')];
  stage.show(asView(a));
  fake.log.length = 0;
  stage.stage(asView(b));
  assert.deepEqual(fake.log, ['bounds b', 'visible b', 'add b@0']);
  assert.deepEqual(names(fake.children), ['b', 'a']);
  assert.deepEqual([b.visible, b.bounds, a.visible], [false, full, true]);
});

test('show puts the page on top and focuses it before any other page is detached; a loading page stays', () => {
  const fake = fakeWindow();
  const stage = stageOf(fake);
  const [a, b, c] = [fake.view('a'), fake.view('b'), fake.view('c')];
  stage.show(asView(a));
  stage.stage(asView(b));
  stage.stage(asView(c));
  fake.log.length = 0;
  stage.show(asView(b));
  assert.deepEqual(fake.log, ['bounds b', 'add b', 'visible b', 'focus b', 'remove a']);
  // c still loads under b; a is detached but kept (its page is not closed).
  assert.deepEqual(names(fake.children), ['c', 'b']);
  assert.equal(a.webContents.isDestroyed(), false);
  // Back to a: attached again on top, c still loading, b detached.
  stage.show(asView(a));
  assert.deepEqual(names(fake.children), ['c', 'a']);
  assert.deepEqual([a.visible, c.visible], [true, false]);
  // c's load ends: it shows and a goes.
  stage.show(asView(c));
  assert.deepEqual(names(fake.children), ['c']);
  assert.equal(c.visible, true);
});

test('a resize or a full-screen change sizes the attached pages; a detached one takes the size when it shows again', () => {
  const fake = fakeWindow();
  const stage = stageOf(fake);
  const [a, b, c] = [fake.view('a'), fake.view('b'), fake.view('c')];
  stage.show(asView(a));
  stage.show(asView(b));
  stage.stage(asView(c));
  fake.resize(1000, 700);
  const size = { x: 0, y: 0, width: 1000, height: 700 };
  assert.deepEqual([a.bounds, b.bounds, c.bounds], [full, size, size]);
  fake.resize(1512, 982, 'enter-full-screen');
  assert.deepEqual(b.bounds, { x: 0, y: 0, width: 1512, height: 982 });
  fake.resize(1000, 700, 'leave-full-screen');
  assert.deepEqual(b.bounds, size);
  stage.show(asView(a));
  assert.deepEqual(a.bounds, size);
  // A closed window sizes nothing.
  fake.destroy();
  fake.resize(800, 600);
  assert.deepEqual(a.bounds, size);
});

test('close detaches the page first, then closes it; a detached page or a destroyed window is closed all the same', () => {
  const fake = fakeWindow();
  const stage = stageOf(fake);
  const [a, b, c] = [fake.view('a'), fake.view('b'), fake.view('c')];
  stage.show(asView(a));
  stage.show(asView(b));
  fake.log.length = 0;
  stage.close(asView(b));
  assert.deepEqual(fake.log, ['remove b', 'close b']);
  assert.deepEqual(fake.children, []);
  // a is detached: nothing to remove, its page closes.
  fake.log.length = 0;
  stage.close(asView(a));
  assert.deepEqual(fake.log, ['close a']);
  // A page already closed is not closed again.
  stage.close(asView(a));
  assert.deepEqual(fake.log, ['close a']);
  // The window closed: no View call, the page still closes.
  stage.stage(asView(c));
  fake.destroy();
  fake.log.length = 0;
  stage.close(asView(c));
  assert.deepEqual(fake.log, ['close c']);
});

test('the background reaches the window and every page, attached or not, and a page added later', () => {
  const fake = fakeWindow();
  const stage = stageOf(fake);
  assert.equal(fake.window.background, '#f7f7f8');
  const [a, b, c] = [fake.view('a'), fake.view('b'), fake.view('c')];
  stage.show(asView(a));
  stage.show(asView(b));
  assert.deepEqual([a.background, b.background], ['#f7f7f8', '#f7f7f8']);
  stage.setBackground('#1e1e20');
  assert.deepEqual([fake.window.background, a.background, b.background], ['#1e1e20', '#1e1e20', '#1e1e20']);
  stage.stage(asView(c));
  assert.equal(c.background, '#1e1e20');
  // A closed page carries no colour.
  stage.close(asView(a));
  stage.setBackground('#f7f7f8');
  assert.deepEqual([a.background, b.background, c.background], ['#1e1e20', '#f7f7f8', '#f7f7f8']);
});

const clear = '#00000000';

test('on a Mac the shown window has the under-window material, and only a page that asked is transparent over it', () => {
  const fake = fakeWindow();
  const stage = stageOf(fake, 'darwin');
  const [launcher, a, b] = [fake.view('launcher'), fake.view('a'), fake.view('b')];
  const pages = () => [launcher.background, a.background, b.background];
  stage.show(asView(launcher));
  fake.turn('show');
  assert.deepEqual([fake.window.material, fake.window.background], ['under-window', clear]);
  stage.stage(asView(a));
  stage.show(asView(a));
  stage.stage(asView(b));
  assert.deepEqual(pages(), ['#f7f7f8', '#f7f7f8', '#f7f7f8']);
  stage.glassRail(asView(a));
  assert.deepEqual(pages(), ['#f7f7f8', clear, '#f7f7f8']);
  // Another theme: the others follow it, the window and the page with the glass sidebar stay transparent.
  stage.setBackground('#1e1e20');
  assert.deepEqual(pages(), ['#1e1e20', clear, '#1e1e20']);
  assert.deepEqual([fake.window.material, fake.window.background], ['under-window', clear]);
  // Switched away and back.
  stage.show(asView(b));
  stage.show(asView(a));
  assert.deepEqual(pages(), ['#1e1e20', clear, '#1e1e20']);
});

test('a hidden or minimized Mac window is opaque without the material, in the theme of that moment, until it is back', () => {
  const fake = fakeWindow();
  const stage = stageOf(fake, 'darwin');
  // Made hidden.
  assert.deepEqual([fake.window.material, fake.window.background], [null, '#f7f7f8']);
  for (const [away, back] of [['minimize', 'restore'], ['hide', 'show']] as const) {
    fake.turn(back);
    assert.deepEqual([fake.window.material, fake.window.background], ['under-window', clear], back);
    stage.setBackground('#f7f7f8');
    fake.turn(away);
    assert.deepEqual([fake.window.material, fake.window.background], [null, '#f7f7f8'], away);
    stage.setBackground('#1e1e20');
    assert.deepEqual([fake.window.material, fake.window.background], [null, '#1e1e20'], away);
    fake.turn(back);
    assert.deepEqual([fake.window.material, fake.window.background], ['under-window', clear], back);
  }
});

test('off macOS the window never gets the material and stays opaque', () => {
  const fake = fakeWindow();
  const stage = stageOf(fake);
  for (const event of ['show', 'minimize', 'restore', 'hide', 'show'] as const) {
    fake.turn(event);
    assert.deepEqual([fake.window.material, fake.window.background], [undefined, '#f7f7f8'], event);
  }
  stage.setBackground('#1e1e20');
  assert.deepEqual([fake.window.material, fake.window.background], [undefined, '#1e1e20']);
});
