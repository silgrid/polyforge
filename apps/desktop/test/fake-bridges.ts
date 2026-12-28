import type { Page } from '@playwright/test';
import type { ClientAppBridge, ClientWorkstations } from '../src/shared/client-app-bridge.ts';
import type { Launcher } from '../src/launcher/bridge.ts';

type Loose<T> = { [K in keyof T]?: T[K] extends (...args: infer A) => unknown ? (...args: A) => unknown : unknown };
type Part<Tools, Bridge, A> = (tools: Tools, arg: A) => Bridge | void;

// One script: the order of two init scripts is not defined.
const inject = (page: Page, install: (part: never, arg: never) => void, part: unknown, arg: unknown) =>
  page.addInitScript({ content: `(${install})(${part ?? '() => {}'}, ${JSON.stringify(arg)});` });

export type LauncherTools = {
  calls: unknown[];
  emit: (event: unknown) => void;
  hostKey: { algorithm: string; fingerprint: string };
};
type LauncherPart = Omit<Loose<Launcher>, 'nativeSetup'> & { nativeSetup?: {
  identity?: () => unknown; connect?: (input: { host: string; trust?: string; replace?: boolean; attempt?: string }) => unknown;
  action?: (session: string, input: { action: string; run?: string; name?: string; savedId?: string; start?: { kind: string } }) => unknown;
  check?: (hostId: string, input: { action: string }) => unknown; close?: (session: string) => unknown;
} };

export async function fakeLauncher<A = undefined>(page: Page, part?: Part<LauncherTools, LauncherPart, A>, arg?: A) {
  await inject(page, (part: Part<LauncherTools, LauncherPart, A>, arg: A) => {
    const noop = () => {}, ok = async () => ({ ok: true });
    const calls: unknown[] = [], listeners = new Set<(event: unknown) => void>();
    const hostKey = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:synthetic-fingerprint' };
    const { nativeSetup, ...own } = part({ calls, hostKey, emit: event => { for (const listener of [...listeners]) listener(event); } }, arg) || {};
    const launcher: Record<string, unknown> = {
      dark: false, onTheme: noop, onStatus: noop, onLocalOp: noop, onWorkstations: noop, onQuit: noop, forceQuit: ok,
      workstations: async () => [], importOffer: async () => ({ available: false }), importSkip: async () => {},
      addWorkstation: ok, testWorkstation: ok, abortWorkstation: async () => {}, manageWorkstation: async () => null,
      openWorkstation: ok, removeWorkstation: ok, editWorkstation: ok, localAction: ok, ...own,
    };
    launcher.refreshWorkstations ??= launcher.workstations;
    const setup: Record<string, unknown> = {
      identity: async () => ({ publicKey: 'ssh-ed25519 synthetic-public-key' }),
      connect: async (input: { trust?: string }) => input.trust === hostKey.fingerprint
        ? { ok: true, session: 'fixture-session', hostKey, keyAdded: false }
        : { ok: false, code: 'host-unknown', hostKey, message: '请核对指纹' },
      action: ok, close: noop,
      onCheckProgress: (listener: (event: unknown) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      ...nativeSetup,
    };
    const recorded = (bridge: Record<string, unknown>, name: string, entry: (...args: unknown[]) => unknown) => {
      const answer = bridge[name] as (...args: unknown[]) => unknown;
      bridge[name] = async (...args: unknown[]) => { calls.push(entry(...args)); return answer(...args); };
    };
    for (const [name, word] of [['openWorkstation', 'open'], ['removeWorkstation', 'remove'], ['editWorkstation', 'edit'], ['localAction', 'local']]) {
      recorded(launcher, name, (...args) => [word, ...args]);
    }
    recorded(setup, 'connect', input => input);
    recorded(setup, 'close', id => id);
    recorded(setup, 'action', (id, input) => [id, input]);
    Object.assign(window, { launcherCalls: calls, polyforgeLauncher: { ...launcher, nativeSetup: setup } });
  }, part, arg);
}
export const launcherCalls = (page: Page) => page.evaluate(() => Reflect.get(window, 'launcherCalls') as unknown[]);

type ClientPart = Omit<Loose<ClientAppBridge>, 'workstations'> & { workstations?: Loose<ClientWorkstations> } & Record<string, unknown>;

export async function fakeMacApp<A = undefined>(page: Page, rows?: object[], part?: Part<{ rows: object[] }, ClientPart, A>, arg?: A) {
  await inject(page, (part: Part<{ rows: object[] }, ClientPart, A>, { given, arg }: { given?: object[]; arg: A }) => {
    const rows = given ?? [{ id: 'r-0123456789abcdef', local: false, name: '办公室 Linux', origin: location.origin, current: true, status: 'online' }];
    const ok = async () => ({ ok: true });
    const { workstations, ...own } = part({ rows }, arg) || {};
    Object.assign(window, { polyforgeClient: { setThemeSource() {}, ...own, workstations: {
      list: async () => rows, refresh: async () => rows, onChange: () => () => {}, generateKey: async () => 'key', test: ok,
      add: async () => ({ ok: true, id: 'r-1111111111111111' }), abort: async () => {}, open: ok, localAction: ok, update: ok, remove: ok, signInAgain: ok,
      reportConnection() {}, ...workstations,
    } } });
  }, part, { given: rows, arg });
}

export async function fakeAndroidApp<A = undefined>(page: Page, part?: Part<object, ClientPart, A>, arg?: A) {
  await inject(page, (part: Part<object, ClientPart, A>, arg: A) => {
    const win = window as { __pfBack?: () => boolean };
    Object.assign(window, { polyforgeClient: { platform: 'android', version: '0.3.0-test',
      onBack(listener: () => boolean) {
        win.__pfBack = listener;
        return () => { if (win.__pfBack === listener) win.__pfBack = undefined; };
      },
      listHosts: async () => [{ id: 'h1', name: location.host, origin: location.origin, current: true, status: 'online' }],
      switchHost: async () => ({ ok: true }), openHostList() {},
      ...part({}, arg) } });
  }, part, arg);
}
export const pressBack = (page: Page) => page.evaluate(() => (window as { __pfBack?: () => boolean }).__pfBack?.() ?? false);
