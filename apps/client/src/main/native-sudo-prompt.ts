import { pathToFileURL } from 'node:url';
import type { BaseWindow, BrowserWindow, BrowserWindowConstructorOptions, IpcMainInvokeEvent, WebFrameMain } from 'electron';
import { SUDO_PROMPT, type SetupReview } from '../sudo-prompt/wire.ts';
import type { NativeSetupRequest, PromptNativeSetup } from './native-sudo-approval.ts';
import { isRootFetchPlan, isRootUninstallPlan, type NativeApprovalPlan } from './root-setup-staging.ts';

export type PromptWindow = Pick<BrowserWindow, 'webContents' | 'once' | 'isDestroyed' | 'isVisible' | 'show' | 'loadURL' | 'destroy'>;
export type PromptScope = { parent: BaseWindow; signal: AbortSignal; live(): boolean };

/** Main only. The dedicated view can review and answer one intent, not start or parameterize a command. */
export function nativeSudoPrompt(createWindow: (options: BrowserWindowConstructorOptions) => PromptWindow, path: string, preload: string) {
  const local = pathToFileURL(path).href;
  const used = new WeakSet<NativeApprovalPlan>();
  let active: (() => void) | undefined;
  return (request: NativeSetupRequest<NativeApprovalPlan>, scope: PromptScope): ReturnType<PromptNativeSetup> => {
    const { setup, target, hostKey } = request;
    const live = () => !scope.signal.aborted && scope.live();
    if (!live() || (!isRootFetchPlan(setup) && !isRootUninstallPlan(setup)) || used.has(setup) || target.user !== setup.login.name || !hostKey.fingerprint) {
      return Promise.resolve(null);
    }
    used.add(setup);
    active?.();
    const details: SetupReview = { host: target.host, port: target.port, fingerprint: hostKey.fingerprint,
      user: setup.login.name, uid: setup.login.uid, home: setup.login.home, ...setup.selection, sha256: setup.sha256,
      ...(isRootUninstallPlan(setup) && { uninstall: true }) };
    return new Promise(resolve => {
      const window = createWindow({ parent: scope.parent, modal: true, show: false, width: 580, height: 560,
        title: details.uninstall ? '批准卸载并保留数据' : '批准原生主机首装',
        autoHideMenuBar: true, webPreferences: { preload, partition: 'native-sudo-prompt', sandbox: true, contextIsolation: true,
          nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webviewTag: false,
          webSecurity: true, devTools: false, navigateOnDragDrop: false } });
      const { webContents: contents } = window;
      const ipc = contents.ipc;
      let initial = true;
      let frame: WebFrameMain | undefined;
      function finish(answer: Awaited<ReturnType<PromptNativeSetup>>) {
        if (active !== cancel) return;
        active = undefined;
        scope.signal.removeEventListener('abort', cancel);
        ipc.removeHandler(SUDO_PROMPT.review);
        ipc.removeHandler(SUDO_PROMPT.reply);
        if (!window.isDestroyed()) window.destroy();
        resolve(answer);
      }
      function cancel() { finish(null); }
      function sender(event: IpcMainInvokeEvent) {
        if (active !== cancel) return;
        if (!live()) { cancel(); return; }
        if (contents.isDestroyed() || event.sender !== contents) return;
        const from = event.senderFrame;
        if (from && from === contents.mainFrame && from.url === local && (!frame || from === frame)) return from;
      }
      active = cancel;
      ipc.handle(SUDO_PROMPT.review, event => {
        const from = sender(event);
        if (!from || frame) return null;
        frame = from;
        return details;
      });
      ipc.handle(SUDO_PROMPT.reply, (event, value: unknown) => {
        try {
          if (!sender(event) || !window.isVisible()) return false;
          if (value === null) { cancel(); return true; }
          if (!frame || !(value instanceof Uint8Array) || !value.length || value.length > 255 ||
              value.some(byte => byte === 0 || byte === 10 || byte === 13)) return false;
          finish({ kind: 'password', bytes: Buffer.from(value) });
          return true;
        } finally {
          if (value instanceof Uint8Array) value.fill(0);
        }
      });
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      const refuse = (event: { preventDefault(): void }) => { event.preventDefault(); cancel(); };
      contents.on('will-frame-navigate', refuse);
      contents.on('will-redirect', refuse);
      contents.on('will-attach-webview', refuse);
      contents.on('did-start-navigation', event => {
        if (initial && event.isMainFrame && !event.isSameDocument && event.url === local) initial = false;
        else cancel();
      });
      contents.once('did-navigate-in-page', cancel);
      contents.once('render-process-gone', cancel);
      contents.once('destroyed', cancel);
      window.once('closed', cancel);
      scope.signal.addEventListener('abort', cancel, { once: true });
      if (!live()) { cancel(); return; }
      void window.loadURL(local).then(() => {
        if (active !== cancel) return;
        if (!live() || contents.isDestroyed() || contents.mainFrame.url !== local) cancel();
        else window.show();
      }).catch(cancel);
    });
  };
}
