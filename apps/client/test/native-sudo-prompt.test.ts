import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { BaseWindow, BrowserWindowConstructorOptions, IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron';
import { channelOf } from '../src/main/channel.ts';
import { holdDevBuild, rootFetchSetup } from '../src/main/root-setup-staging.ts';
import { nativeUIFlow, startOrdinaryFromLauncher, type NativeDesktop } from '../src/main/remote-install-native.ts';
import type { SetupChannel } from '../src/main/native-sudo-approval.ts';
import type { SshConnection } from '../src/main/ssh-session.ts';
import { nativeSudoPrompt, type PromptWindow } from '../src/main/native-sudo-prompt.ts';
import { SUDO_PROMPT } from '../src/sudo-prompt/wire.ts';
import { NativeRemote } from '../src/shared/native-remote.ts';
import { NATIVE_SETUP } from '../src/launcher/bridge.ts';
import { registerRemoteInstall, RemoteInstaller } from '../src/main/remote-install.ts';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const channel = { ...channelOf('rc'), origin: 'https://fixture.invalid', keyId: 'isolated-fixture',
  publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
const selection = { version: '0.3.0-rc.5', platform: 'linux/amd64', minClient: '0.3.0-rc.4' } as const;
const sha256 = 'a'.repeat(64);
const payload = Buffer.from(JSON.stringify({ ...selection, sha256, schema: 1, kind: 'native-host', channel: 'rc', published: '2026-12-11T00:00:00Z' }));
const envelope = Buffer.from(JSON.stringify({ key: channel.keyId, payload: payload.toString('base64'), signature: sign(null, payload, privateKey).toString('base64') }));
const url = `${channel.origin}/channels/rc/bundle/linux-amd64/${selection.version}/polyforge-host-${selection.version}-linux-amd64.tar`;
const setup = () => rootFetchSetup(channel)({ channel, selection, sha256, url, envelope }, { name: 'fixture', uid: '1000', home: '/home/fixture' }, selection.version);
const request = () => ({ target: { host: 'fixture.invalid', port: 22, user: 'fixture' }, hostKey: { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:fixture' }, setup: setup() });
const fixtureBytes = () => new TextEncoder().encode('inert-prompt-input-fixture');

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
class View extends EventEmitter {
  handlers = new Map<string, Handler>();
  mainFrame = { url: '' };
  destroyed = false;
  ipc = { handle: (name: string, handler: Handler) => { this.handlers.set(name, handler); },
    removeHandler: (name: string) => { this.handlers.delete(name); } };
  isDestroyed() { return this.destroyed; }
  setWindowOpenHandler() {}
  event(frame = this.mainFrame) { return { sender: this, senderFrame: frame } as unknown as IpcMainInvokeEvent; }
}
class Window extends EventEmitter {
  webContents = new View();
  visible = false;
  isDestroyed() { return this.webContents.destroyed; }
  isVisible() { return this.visible; }
  show() { this.visible = true; this.emit('shown'); }
  async loadURL(url: string) {
    this.webContents.emit('did-start-navigation', { url, isMainFrame: true, isSameDocument: false });
    this.webContents.mainFrame.url = url;
  }
  destroy() { if (!this.isDestroyed()) { this.webContents.destroyed = true; this.webContents.emit('destroyed'); this.emit('closed'); } }
}
function fixture() {
  const windows: Window[] = [];
  const options: BrowserWindowConstructorOptions[] = [];
  const stop = new AbortController();
  const opened = Promise.withResolvers<Window>();
  let live = true;
  const prompt = nativeSudoPrompt((input) => {
    options.push(input);
    const view = new Window();
    windows.push(view);
    opened.resolve(view);
    return view as unknown as PromptWindow;
  }, '/app/renderer/sudo-prompt.html', '/app/preload/native-sudo-prompt.js');
  const scope = { parent: {} as BaseWindow, signal: stop.signal, live: () => live };
  return { prompt, windows, options, stop, scope, opened: opened.promise, hide: () => { live = false; } };
}

async function shown(f: ReturnType<typeof fixture>, req = request()) {
  const result = f.prompt(req, f.scope);
  await Promise.resolve();
  const window = f.windows.at(-1)!;
  const view = window.webContents;
  const review = view.handlers.get(SUDO_PROMPT.review)!;
  const reply = view.handlers.get(SUDO_PROMPT.reply)!;
  return { result, window, view, review, reply };
}

test('only the exact local top frame can review and consume its bound intent once', async () => {
  const f = fixture();
  const req = request();
  const { result, view, window, review, reply } = await shown(f, req);
  const good = view.event();
  const foreign = new View();
  foreign.mainFrame.url = view.mainFrame.url;
  for (const bad of [foreign.event(), view.event({ ...view.mainFrame }), { ...good, senderFrame: null }]) {
    assert.equal(review(bad), null);
    assert.equal(reply(bad, fixtureBytes()), false);
  }
  assert.equal(reply(good, fixtureBytes()), false, 'review must bind the frame before a reply');
  const details = review(good);
  assert.deepEqual(details, { host: 'fixture.invalid', port: 22, fingerprint: 'SHA256:fixture', user: 'fixture', uid: '1000',
    home: '/home/fixture', ...selection, sha256 });
  assert.match(view.mainFrame.url, /^file:\/\/\/app\/renderer\/sudo-prompt\.html$/);
  assert.equal(window.visible, true);
  assert.deepEqual(f.options[0]?.webPreferences, { preload: '/app/preload/native-sudo-prompt.js', partition: 'native-sudo-prompt',
    sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
    webviewTag: false, webSecurity: true, devTools: false, navigateOnDragDrop: false });
  const input = fixtureBytes();
  assert.equal(reply(good, input), true);
  assert(input.every(byte => byte === 0));
  const answer = await result;
  assert(answer?.kind === 'password');
  assert.deepEqual(answer.bytes, Buffer.from(fixtureBytes()));
  answer.bytes.fill(0);
  assert.equal(view.handlers.size, 0);
  assert.equal(window.isDestroyed(), true);
  assert.equal(reply(good, fixtureBytes()), false);
});

test('cancel, destroyed window, navigation, and source invalidation do not provide input', async () => {
  for (const mode of ['cancel', 'close', 'navigate', 'abort', 'hidden', 'replaced-frame', 'changed-url'] as const) {
    const f = fixture();
    const { result, view, window, review, reply } = await shown(f);
    const event = view.event();
    assert(review(event));
    if (mode === 'cancel') assert.equal(reply(event, null), true);
    if (mode === 'close') window.destroy();
    if (mode === 'navigate') view.emit('did-start-navigation', { url: view.mainFrame.url, isMainFrame: true, isSameDocument: false });
    if (mode === 'abort') f.stop.abort();
    if (mode === 'hidden') { f.hide(); assert.equal(reply(event, fixtureBytes()), false); }
    if (mode === 'replaced-frame') { view.mainFrame = { ...view.mainFrame }; assert.equal(reply(view.event(), fixtureBytes()), false); window.destroy(); }
    if (mode === 'changed-url') { view.mainFrame.url += '#changed'; assert.equal(reply(event, fixtureBytes()), false); window.destroy(); }
    assert.equal(await result, null, mode);
    assert.equal(reply(event, fixtureBytes()), false, mode);
  }
});

test('a new prompt invalidates the previous view and refuses a second turn for the same plan', async () => {
  const f = fixture();
  const first = request();
  const a = await shown(f, first);
  const b = await shown(f);
  assert.equal(await a.result, null);
  assert.equal(a.reply(a.view.event(), fixtureBytes()), false);
  assert.equal(await f.prompt(first, f.scope), null);
  b.window.destroy();
  assert.equal(await b.result, null);
  const unsignedShape = { ...first, setup: { ...first.setup } };
  assert.equal(await f.prompt(unsignedShape, f.scope), null);
  assert.equal(f.windows.length, 2);
});

async function composition(t: TestContext, dev = false) {
  const f = fixture();
  const userData = await mkdtemp(join(tmpdir(), 'native-prompt-fixture-'));
  t.after(() => rm(userData, { recursive: true, force: true }));
  const parent = new Window();
  const contents = parent.webContents;
  contents.mainFrame.url = 'file:///app/renderer/index.html';
  const from = { parent: parent as unknown as BaseWindow, contents: contents as unknown as WebContents,
    frame: contents.mainFrame as unknown as WebFrameMain, localUrl: contents.mainFrame.url, replaced: f.stop.signal, shown: () => true };
  const target = request().target;
  const hostKey = request().hostKey;
  const build = holdDevBuild({ ...selection, version: '0.3.0-rc.5-local.20261212T0500' }, Buffer.from('inert build bytes'));
  const calls = { catalogue: 0, dispatch: 0, finishInput: false };
  const channelOpened = Promise.withResolvers<AbortSignal>();
  const setupChannel: SetupChannel = async ({ target: where, hostKey: key, setup }, argv, output, signal) => {
    assert.deepEqual(where, target);
    assert.deepEqual(key, hostKey);
    assert.deepEqual(setup.login, { name: 'fixture', uid: '1000', home: '/home/fixture' });
    assert.deepEqual(setup.selection, dev ? build.selection : selection);
    assert.equal(setup.sha256, dev ? build.sha256 : sha256);
    assert.equal(argv, setup.passwordArgv);
    calls.dispatch++;
    return {
      async end(line) {
        assert.equal(line?.equals(Buffer.concat([Buffer.from(fixtureBytes()), Buffer.from('\n')])), true);
        calls.finishInput = true;
        output('stderr', fixtureBytes());
        channelOpened.resolve(signal);
      },
      done: new Promise(() => {}), close() {},
    };
  };
  const connection = {
    alive: true, closed: new Promise(() => {}), nativeSetupChannel: () => setupChannel,
    matchesRememberedLogin: () => true,
    async execArgv(args: readonly string[], stdin: string | null) {
      assert.equal(stdin, null);
      const stdout = args[0] === '/usr/bin/uname' ? 'Linux x86_64' : args[0] === '/usr/bin/id' ? '1000' :
        args[0] === '/usr/bin/getent' ? 'fixture:x:1000:1000::/home/fixture:/bin/bash' :
        args[0] === '/usr/bin/systemctl' ? 'LoadState=not-found' : args[0] === '/usr/bin/busctl' ? 'b false' :
        args[3] === 'ordinary-first-install' ? '' : undefined;
      assert.notEqual(stdout, undefined, 'only preflight may run before approval is confirmed');
      return { code: 0, stdout: stdout!, stderr: '' };
    },
  } as unknown as SshConnection;
  const desktop: NativeDesktop = { clientVersion: selection.version, async version() {}, async confirm() { return false; }, async confirmRequest() { return false; } };
  const input = { desktop, userData, target, hostKey, connection, async open() { assert.fail('ordinary setup must not open a workstation'); } };
  const policy = { channel: 'rc' as const, allowInput: (current: SshConnection) => connection === current,
    pins: (name: string) => ({ ...channel, name, root: `/channels/${name}` }), prompt: f.prompt,
    async fetch(uri: string) {
      calls.catalogue++;
      assert(uri.startsWith(channel.origin + '/channels/'));
      return uri.includes('/rc/') ? new Response(new Uint8Array(envelope)) : new Response(null, { status: 404 });
    },
  };
  return { f, calls, input, from, policy, build, channelOpened: channelOpened.promise, signal: new AbortController().signal };
}

test('no policy or wrong source frame cannot fetch, prompt or dispatch; root composition stays separate', async t => {
  const c = await composition(t);
  await assert.rejects(startOrdinaryFromLauncher(c.input, c.from, c.signal), /批准通道/);
  await assert.rejects(startOrdinaryFromLauncher(c.input, c.from, c.signal, { ...c.policy, allowInput: () => false }), /批准通道/);
  await assert.rejects(startOrdinaryFromLauncher(c.input, { ...c.from, frame: { url: c.from.localUrl } as WebFrameMain }, c.signal, c.policy), /批准通道/);
  const root = { ...c.input, target: { ...c.input.target, user: 'root' } };
  assert.equal(nativeUIFlow(root).ordinary, undefined);
  await assert.rejects(startOrdinaryFromLauncher(root, c.from, c.signal, c.policy), /批准通道/);
  assert.deepEqual(c.calls, { catalogue: 0, dispatch: 0, finishInput: false });
  assert.equal(c.f.windows.length, 0);
});

test('signed catalogue and exact launcher scope compose one isolated result, with no input in the intent', { timeout: 4000 }, async t => {
  const c = await composition(t);
  const result = startOrdinaryFromLauncher(c.input, c.from, c.signal, c.policy);
  const rejected = assert.rejects(result, /结果不明/);
  const window = await c.f.opened;
  if (!window.visible) await once(window, 'shown');
  const view = window.webContents;
  assert(view.handlers.get(SUDO_PROMPT.review)!(view.event()));
  assert.equal(view.handlers.get(SUDO_PROMPT.reply)!(view.event(), fixtureBytes()), true);
  const channelSignal = await c.channelOpened;
  c.f.stop.abort();
  await rejected;
  assert.equal(channelSignal.aborted, true);
  assert.deepEqual(c.calls, { catalogue: 2, dispatch: 1, finishInput: true });
  const [dir] = await readdir(c.input.userData);
  const record = JSON.parse(await readFile(join(c.input.userData, dir!, 'intent.json'), 'utf8'));
  assert.deepEqual(await readdir(join(c.input.userData, dir!)), ['intent.json']);
  assert.deepEqual(Object.keys(record).sort(), ['account', 'op', 'phase', 'signed']);
  assert.equal(record.phase, 'approval-pending');
  assert.equal(JSON.stringify(record).includes(Buffer.from(fixtureBytes()).toString('utf8')), false);
  assert.equal(JSON.stringify(record).includes(JSON.stringify([...fixtureBytes()])), false);
  await assert.rejects(startOrdinaryFromLauncher(c.input, c.from, c.signal, c.policy), /批准通道/);
  assert.equal(c.calls.dispatch, 1);
});

test('ordinary entry accepts only a shown launcher session and explicit retry flag', async t => {
  const c = await composition(t, true);
  const handlers = new Map<string, Handler>();
  const event = (c.from.contents as unknown as View).event();
  const other = new View().event();
  const install = t.mock.method(RemoteInstaller.prototype, 'ordinaryFirstInstall', async () => ({ ok: true as const }));
  const connect = t.mock.method(RemoteInstaller.prototype, 'connect', async () => ({ ok: false as const, code: 'cancelled' as const, message: '' }));
  let shown = true;
  const host = { ready: Promise.resolve(), quitting: () => false, sender: () => undefined,
    launcherSender: (from: IpcMainInvokeEvent) => from === event ? { shown } : undefined,
    ordinarySetup: { origin: () => c.from, prompt: c.f.prompt, pickBuild: async () => c.build },
    app: { on() {} }, ipc: { handle: (name: string, handler: Handler) => { handlers.set(name, handler); } },
  } as unknown as Parameters<typeof registerRemoteInstall>[0];
  registerRemoteInstall(host);
  const launch = handlers.get(NATIVE_SETUP.installOrdinary)!;
  assert.equal((await launch(other, 'session', false) as { ok: boolean }).ok, false);
  assert.equal((await launch(event, 'session', { path: '/fixture.tar' }) as { ok: boolean }).ok, false);
  shown = false;
  assert.equal((await launch(event, 'session', true) as { ok: boolean }).ok, false);
  assert.equal(install.mock.callCount(), 0);
  shown = true;
  await handlers.get(NATIVE_SETUP.connect)!(event, { host: 'fixture.invalid', port: 22, user: 'fixture', attempt: 'a'.repeat(32), auth: { method: 'password' } });
  assert.deepEqual(connect.mock.calls[0]?.arguments[1], { host: 'fixture.invalid', port: 22, user: 'fixture', attempt: 'a'.repeat(32),
    trust: undefined, auth: { method: 'key' } });
  await launch(event, 'session', true);
  assert.deepEqual(install.mock.calls[0]?.arguments.slice(1, 3), ['session', c.from]);
  assert.equal((install.mock.calls[0]?.arguments[3] as { retry: boolean }).retry, true);
});

test('launcher picks a local build on the existing fixed approval path, not the signed catalogue', { timeout: 4000 }, async t => {
  const c = await composition(t, true);
  const preflight = t.mock.method(NativeRemote.prototype, 'preflight', async () => ({ checks: [], versions: [] }));
  let picks = 0;
  const policy = { prompt: c.f.prompt, retry: false, async pickBuild() { picks++; return c.build; } };
  await assert.rejects(startOrdinaryFromLauncher(c.input, { ...c.from, shown: () => false }, c.signal, policy), /批准通道/);
  assert.equal(picks, 0);
  const result = startOrdinaryFromLauncher(c.input, c.from, c.signal, policy);
  const rejected = assert.rejects(result, /重试/);
  const window = await c.f.opened;
  if (!window.visible) await once(window, 'shown');
  const view = window.webContents;
  assert(view.handlers.get(SUDO_PROMPT.review)!(view.event()));
  assert.equal(view.handlers.get(SUDO_PROMPT.reply)!(view.event(), fixtureBytes()), true);
  await c.channelOpened;
  c.f.stop.abort();
  await rejected;
  assert.equal(picks, 1);
  assert.deepEqual(preflight.mock.calls[0]?.arguments, [{ uid: '1000', home: '/home/fixture', user: 'fixture' }]);
  assert.deepEqual(c.calls, { catalogue: 0, dispatch: 1, finishInput: true });
});

test('replacing the originating launcher while the prompt is visible invalidates the turn', { timeout: 4000 }, async t => {
  const c = await composition(t);
  const result = startOrdinaryFromLauncher(c.input, c.from, c.signal, c.policy);
  const rejected = assert.rejects(result, /未批准/);
  const window = await c.f.opened;
  const view = window.webContents;
  assert(view.handlers.get(SUDO_PROMPT.review)!(view.event()));
  const reply = view.handlers.get(SUDO_PROMPT.reply)!;
  c.f.stop.abort();
  await rejected;
  assert.equal(window.isDestroyed(), true);
  assert.equal(reply(view.event(), fixtureBytes()), false);
  assert.equal(c.calls.dispatch, 0);
});
