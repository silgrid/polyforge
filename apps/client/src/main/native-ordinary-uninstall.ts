import { randomBytes } from 'node:crypto';
import type { SshHostKey, SshTarget } from '../shared/client-app-bridge.ts';
import { NativeClientError, type NativeIntent, type NativeOp, type NativeProgress } from '../shared/native-remote.ts';
import { ordinaryCleanup } from '../../../workstation/hostop/ordinary-cleanup.ts';
import { isHostVersion } from './hostop-paths.ts';
import { pollHostOp, readHostOpFiles, readHostOpReleaseSource } from './hostop-transport.ts';
import { approveNativeSystem } from './native-sudo-approval.ts';
import { rootUninstallPlan } from './root-setup-staging.ts';
import type { nativeSudoPrompt, PromptScope } from './native-sudo-prompt.ts';
import type { SshConnection } from './ssh-session.ts';

type Uninstall = Extract<NativeOp, { kind: 'uninstall' }>;

/** Only the desktop management turn can supply the prompt scope. Reading progress never opens a channel for approval. */
export function ordinaryUninstallFlow(connection: SshConnection, target: SshTarget, hostKey: SshHostKey,
  account: () => Promise<{ uid: string; home: string }>, read: () => Promise<NativeIntent | null>, write: (intent: NativeIntent) => Promise<void>) {
  const transport = { exec: connection.execArgv.bind(connection) };
  const paths = (home: string) => ({ install: `${home}/.local/lib/polyforge`, host: `${home}/.local/state/polyforge/station/host` });
  async function current(home: string) {
    const { install } = paths(home);
    const reply = await transport.exec(['readlink', '--', `${install}/current`], null);
    const version = /^releases\/([^\n]+)\n?$/.exec(reply.stdout)?.[1];
    if (reply.code !== 0 || reply.stderr || !isHostVersion(version)) return;
    const dir = `${install}/releases/${version}`;
    const source = await readHostOpReleaseSource(transport, 'linux-user', dir, version).catch(() => undefined);
    if (!source) return;
    const supported = await transport.exec(['grep', '-Fq', '--', 'polyforge-ordinary-uninstall-apply ', `${dir}/hostop/hostop.mjs`], null);
    if (supported.code === 0 && !supported.stderr) return { version, dir, source };
  }
  async function inspect(op: Uninstall, home: string) {
    const { host, install } = paths(home);
    if (op.releaseDir !== `${install}/releases/${op.from}` || !/^[a-f0-9]{32}(?![\s\S])/.test(op.id)) {
      throw new NativeClientError('无法确认原卸载操作。');
    }
    const view = await pollHostOp(transport, host, op, undefined, true);
    const missing = view.status === 'waiting' && !view.events.length && (await readHostOpFiles(transport, host, op.id)).stateJson === null;
    return { view, missing };
  }
  return {
    async version() { return (await current((await account()).home))?.version ?? null; },
    async poll(op: Uninstall, expectedUid?: string): Promise<NativeProgress> {
      const { uid, home } = await account();
      if (uid !== expectedUid) throw new NativeClientError('无法确认原卸载账户。');
      const { view, missing } = await inspect(op, home);
      const events = view.events.slice(-40).map(({ step, ev, code }) => ({ step, ev, ...(code && { code }) }));
      if (view.status === 'terminal') {
        const warnings = view.events.filter(event => event.attempt === view.event.attempt).flatMap(({ code }) => {
          const match = /^serve-(443|8443)-(preserved|off-failed|unverified)$/.exec(code ?? '');
          return match ? [`请检查 HTTPS ${match[1]} 的 Serve 映射（${match[2]}）。`] : [];
        });
        return { status: view.event.ev, events, reason: view.event.ev === 'committed' ?
          ['已卸载，数据和工作空间保留。', ...warnings].join(' ') : view.event.ev === 'rolled-back' ? '已取消卸载。' : '卸载未完成。' };
      }
      if (view.status === 'resume' || missing) return { status: 'blocked', events, retryOperation: true, reason: '卸载未完成，可重试原操作。' };
      return { status: view.status === 'running' || view.status === 'waiting' ? view.status : 'blocked', events };
    },
    async uninstall(version: string | undefined, scope: PromptScope, prompt: ReturnType<typeof nativeSudoPrompt>,
      confirm: (version: string) => Promise<boolean>) {
      const login = { ...await account(), name: target.user };
      const live = () => !scope.signal.aborted && scope.live() && connection.matchesRememberedLogin(target, hostKey);
      if (!live()) return false;
      const saved = await read();
      let op: Uninstall;
      let resume = false, cleanupOnly = false;
      const { host } = paths(login.home);
      const sameAccount = async () => {
        const fresh = await account();
        return live() && fresh.uid === login.uid && fresh.home === login.home;
      };
      if (version === undefined) {
        if (saved?.op.kind !== 'uninstall' || saved.ordinaryUninstallUid !== login.uid) return false;
        op = saved.op;
        const { view, missing } = await inspect(op, login.home);
        if (view.status !== 'resume' && !missing) return false;
        if (!await confirm(op.from) || !await sameAccount()) return false;
        if (view.status === 'resume' && view.state.step === 'ordinary-cleanup') {
          cleanupOnly = true;
          const present = await transport.exec(['/bin/sh', '-c', '[ -x "$1/runtime/bin/node" ] && [ -f "$1/hostop/hostop.mjs" ]',
            'ordinary-cleanup', op.releaseDir], null);
          if (present.code === 1 && !present.stderr) {
            if (!live()) return false;
            const result = await transport.exec(['/usr/bin/python3', '-I', '-S', '-c', ordinaryCleanup, login.uid, login.home, op.id], null, 300_000);
            if (result.code !== 0) throw new NativeClientError('文件清理未完成，请重试原操作。');
            const after = (await inspect(op, login.home)).view;
            return after.status === 'terminal' && after.event.ev === 'committed';
          }
          if (present.code !== 0 || present.stderr) throw new NativeClientError('无法检查当前安装文件。');
        }
        if (missing) {
          const selected = await current(login.home);
          if (selected?.version !== op.from || selected.source.type !== op.releaseSource.type || selected.source.sha256 !== op.releaseSource.sha256) return false;
        }
        resume = view.status === 'resume';
      } else {
        const selected = await current(login.home);
        if (!selected || version !== selected.version) throw new NativeClientError('当前安装版本已变更，请重新检查。');
        op = { kind: 'uninstall', id: randomBytes(16).toString('hex'), from: version, releaseDir: selected.dir,
          client: 'desktop', releaseSource: selected.source };
        if ((await readHostOpFiles(transport, host, op.id)).stateJson !== null) throw new NativeClientError('主机还有未完成的操作。');
        if (saved && (saved.op.kind === 'uninstall' ? (await inspect(saved.op, login.home)).view :
          await pollHostOp(transport, host, saved.op)).status !== 'terminal') {
          throw new NativeClientError('请先完成原主机操作。');
        }
        if (!await confirm(version) || !live()) return false;
        await write({ op, ordinaryUninstallUid: login.uid });
      }
      if (!await sameAccount()) return false;
      const open = connection.nativeSetupChannel(target, hostKey, live);
      if (!open) return false;
      const ready = Promise.withResolvers<void>();
      const child = await connection.ordinaryUninstall(login.home, login.uid, op.from, op.id, resume, () => {
        if (!cleanupOnly) ready.resolve();
      });
      const stop = new AbortController();
      const interrupted = Promise.withResolvers<null>();
      const abort = () => { stop.abort(); child.close(); interrupted.resolve(null); };
      const ended = child.done;
      void ended.then(() => stop.abort());
      const timeout = setTimeout(abort, 600_000);
      scope.signal.addEventListener('abort', abort, { once: true });
      let declined = false;
      try {
        if (!live()) return false;
        if (cleanupOnly) child.end();
        if (await Promise.race([ready.promise.then(() => true), ended.then(() => false), interrupted.promise])) {
          const result = await approveNativeSystem({ target, hostKey, setup: rootUninstallPlan(login, op) }, () => live() && !stop.signal.aborted,
            request => prompt(request, { ...scope, signal: stop.signal }), open, 290_000, stop.signal);
          if (!stop.signal.aborted && live()) {
            if (result === 'declined') { declined = true; child.write('cancel\n'); }
            else if (typeof result !== 'string') child.write(JSON.stringify(result) + '\n');
          }
          child.end();
        }
        // A channel timeout can close without an exit result.
        const result = await Promise.race([ended, interrupted.promise]);
        if (declined && result?.code === 1) {
          const view = (await inspect(op, login.home)).view;
          if (view.status === 'terminal' && view.event.ev === 'rolled-back') return false;
        }
        if (result?.code !== 0) throw new NativeClientError('卸载未完成。若批准失败或连接中断，请重试原操作。');
        const view = (await inspect(op, login.home)).view;
        if (view.status !== 'terminal' || view.event.ev !== 'committed') throw new NativeClientError('未确认卸载完成，请查询原操作。');
        return true;
      } finally { clearTimeout(timeout); scope.signal.removeEventListener('abort', abort); abort(); }
    },
  };
}
