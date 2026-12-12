import { useEffect, useRef, useState } from 'react';
import type { SshFailure } from '../../shared/client-app-bridge.ts';
import type { NativePreflight, NativeProgress, NativeRequestAction } from '../../shared/native-remote.ts';
import type { NativeRemoteAction, NativeRemoteBridge, NativeSetupSsh } from '../../shared/native-remote-bridge.ts';
import { parsePort, parseSshTarget } from '../../shared/workstation-install.ts';
import { settleRemote } from '../client-workstations.ts';
import { Button, Dialog, Field } from '../ui/index.ts';
import { HostKeyCard } from './RemoteInstallSteps.tsx';

const terminal = (progress: NativeProgress | null) => progress && ['committed', 'failed', 'rolled-back', 'stuck', 'blocked'].includes(progress.status);
const statusText: Record<NativeProgress['status'], string> = {
  waiting: '等待主机写入操作记录', running: '主机操作进行中', committed: '操作已完成',
  'rolled-back': '操作已回退', failed: '操作失败', stuck: '操作停住，需检查日志', blocked: '暂不能继续查询操作',
};

export function NativeRemoteDialog({ bridge, ssh, installOnly = false, onClose }: {
  bridge: Pick<NativeRemoteBridge, 'action'>; ssh?: NativeSetupSsh; installOnly?: boolean; onClose(): void;
}) {
  const [host, setHost] = useState('');
  const [port, setPort] = useState('22');
  const [user, setUser] = useState('root');
  const chooseAccount = !!ssh && (!installOnly || !!ssh.installOrdinary);
  const ordinary = chooseAccount && user.trim() !== 'root';
  const [name, setName] = useState('');
  const [session, setSession] = useState<string>();
  const [fingerprint, setFingerprint] = useState<SshFailure>();
  const [verified, setVerified] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [requestNotice, setRequestNotice] = useState('');
  const [check, setCheck] = useState<NativePreflight>();
  const [uninstallVersion, setUninstallVersion] = useState<string | null>();
  const [candidate, setCandidate] = useState('');
  const [progress, setProgress] = useState<NativeProgress | null>(null);
  const [auto, setAuto] = useState(false);
  const [publicKey, setPublicKey] = useState('');
  const attempt = useRef<string>(undefined);
  const active = useRef<string>(undefined);
  const locked = useRef(false);
  const target = parseSshTarget({ host, port: parsePort(port), user });
  useEffect(() => () => {
    const id = active.current ?? attempt.current;
    if (id) void ssh?.close(id).catch(() => {});
  }, [ssh]);

  async function run(task: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setPending(true);
    setError('');
    try { await task(); }
    catch (error) { setError(error instanceof Error ? error.message : '操作失败，请重试。'); }
    finally { locked.current = false; setPending(false); }
  }

  async function login(trust?: string) {
    if (!target.ok || !ssh) { setError('请输入有效的 SSH 地址和端口。'); return; }
    await run(async () => {
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
      attempt.current = id;
      const result = await settleRemote(() => ssh.connect({ host: target.host, port: target.port, ...(chooseAccount && { user: target.user }), attempt: id, trust }));
      if (!result.ok) {
        setFingerprint(result.code === 'host-unknown' ? result : undefined);
        setVerified(false);
        throw new Error(result.message);
      }
      active.current = result.session;
      setSession(result.session);
      setFingerprint(undefined);
      await request(result.session, { action: 'poll' });
    });
  }

  async function request(id: string, input: NativeRemoteAction) {
    const result = await settleRemote(() => bridge.action(id, input));
    if (!result.ok) throw new Error(result.message);
    if (result.check) {
      setCheck(result.check);
      setCandidate(result.check.versions[0] ?? '');
    }
    if (result.progress !== undefined) {
      setProgress(result.progress);
      setAuto(result.progress !== null && !terminal(result.progress));
    }
    if (result.uninstallVersion !== undefined) setUninstallVersion(result.uninstallVersion);
    if (result.opened) onClose();
    return result;
  }

  useEffect(() => {
    if (!auto || !session || pending) return;
    const timer = setTimeout(() => void run(async () => {
      try { await request(session, { action: 'poll' }); }
      catch (error) { setAuto(false); throw error; }
    }), 2000);
    return () => clearTimeout(timer);
  }, [auto, session, pending]); // eslint-disable-line react-hooks/exhaustive-deps -- Each turn schedules only the next poll.

  const action = (input: NativeRemoteAction) => {
    if (session) void run(async () => { await request(session, input); });
  };
  function start(input: Extract<NativeRemoteAction, { action: 'start' | 'uninstall' }> | { action: 'retry' }) {
    if (!session) return;
    void run(async () => {
      setRequestNotice('');
      setUninstallVersion(undefined);
      try { await request(session, input); }
      finally { setAuto(true); }
    });
  }
  function installOrdinary(retry: boolean) {
    if (!session || !ssh?.installOrdinary) return;
    void run(async () => {
      try {
        const result = await settleRemote(() => ssh.installOrdinary!(session, retry));
        if (!result.ok) throw new Error(result.message);
      } finally { await request(session, { action: 'poll' }).catch(() => {}); }
    });
  }
  function changeOperation(action: NativeRequestAction) {
    const target = progress?.requestTarget;
    if (!session || !target) return;
    void run(async () => {
      setRequestNotice('');
      setProgress(status => status && { ...status, requestTarget: undefined });
      try {
        const reply = await request(session, { action: 'request', request: action, target });
        setRequestNotice(reply.requested === true ? '主机已记录请求；处理结果以操作进度为准。' : '主机未接受请求；请查看最新进度。');
      } finally {
        try { await request(session, { action: 'poll' }); }
        catch { setAuto(false); }
      }
    });
  }
  const allowed = check && !check.checks.some(row => row.status === 'fail') && !auto && !pending && !progress?.retryOperation;
  const hostKey = fingerprint?.hostKey;
  return <Dialog title="远程 Linux 原生主机" onClose={onClose} size="large">
    {!session ? <>
      <p>使用客户端 SSH 公钥登录。请先将下方显示的公钥授权给服务器上的{chooseAccount ? '安装' : ' root '}账户。关闭窗口不会停止已启动的主机操作；重新连接可查询进度。</p>
      {chooseAccount && <Field label="SSH 账户"><input value={user} disabled={pending}
        onChange={event => { setUser(event.target.value); setFingerprint(undefined); setVerified(false); }} /></Field>}
      <Field label="SSH 地址"><input value={host} disabled={pending} onChange={event => { setHost(event.target.value); setFingerprint(undefined); setVerified(false); }} /></Field>
      <Field label="SSH 端口"><input inputMode="numeric" value={port} disabled={pending} onChange={event => { setPort(event.target.value); setFingerprint(undefined); setVerified(false); }} /></Field>
      {target.ok && fingerprint && hostKey && <>
        <HostKeyCard failure={{ ...fingerprint, hostKey }} target={target} verified={verified} onVerified={setVerified} />
        <label className="workstation-dialog-check">
          <input type="checkbox" checked={verified} disabled={pending} onChange={event => setVerified(event.target.checked)} />我已在服务器上核对指纹
        </label>
      </>}
      <Button disabled={pending || Boolean(fingerprint && !verified)} onClick={() => void login(verified ? hostKey?.fingerprint : undefined)}>{fingerprint ? '信任指纹并连接' : '通过 SSH 连接'}</Button>{' '}
      <Button disabled={pending} onClick={() => void run(async () => { if (ssh) setPublicKey((await ssh.identity()).publicKey); })}>显示客户端公钥</Button>
      {publicKey && <p><code>{publicKey}</code></p>}
    </> : <>
      <Button disabled={pending || auto} onClick={() => action({ action: 'check' })}>{ordinary ? '预检' : '预检并列出开发版'}</Button>{' '}
      <Button disabled={pending} onClick={() => action({ action: 'poll' })}>查询操作进度</Button>
      {ordinary && installOnly && <p>请先把受信任的原始归档放在安装账户的 <code>~/.polyforge/dev-builds/host/</code> 下，再从本机选择同一个归档。</p>}
      {ordinary && installOnly && (!progress || progress.retrySetup) && <Button disabled={pending || auto} onClick={() => installOrdinary(!!progress?.retrySetup)}>
        {progress?.retrySetup ? '选择同一开发包重试' : '选择本机开发包并安装'}</Button>}
      {check && <>
        <ul>{check.checks.map(row => <li key={row.id}>{row.status === 'pass' ? '通过' : row.status === 'warn' ? '警告' : '失败'}：{row.message}</li>)}</ul>
        {(!ordinary || !installOnly) && <>{check.versions.length ? <Field label="开发版"><select value={candidate} onChange={event => setCandidate(event.target.value)}>
          {check.versions.map(version => <option key={version}>{version}</option>)}
        </select></Field> : <p>未发现适用于此机器的原生开发包。</p>}
        {!ordinary && <Button disabled={!allowed || !candidate} onClick={() => start({ action: 'start', start: { kind: 'install', version: candidate } })}>安装或修复</Button>}{' '}
        {!installOnly && <>
          <Button disabled={!allowed || !candidate} onClick={() => start({ action: 'start', start: { kind: 'upgrade', version: candidate } })}>升级</Button>{' '}
          {check.previous && <Button disabled={pending || auto || !!progress?.retryOperation || (ordinary && !allowed)} onClick={() => start({ action: 'start', start: { kind: 'rollback', previous: check.previous! } })}>回到 {check.previous.version}</Button>}
        </>}</>}
      </>}
      {!installOnly && <p><Button disabled={pending || auto || (ordinary && !!progress?.retryOperation)} onClick={() => action({ action: 'check-uninstall' })}>检查是否可卸载</Button>{' '}
        {uninstallVersion && <Button kind="danger" disabled={pending || auto || (ordinary && !!progress?.retryOperation)}
          onClick={() => start({ action: 'uninstall', version: uninstallVersion })}>卸载并保留数据（{uninstallVersion}）</Button>}
        {uninstallVersion === null && <span>{ordinary ? '未发现支持卸载的当前普通账户安装。' : '未发现支持卸载的当前 root 原生安装，或固定留档位置已占用。'}</span>}
      </p>}
      {progress && <><p role="status">{progress.reason ?? statusText[progress.status]}</p><ol>{progress.events.map((event, i) =>
        <li key={i}>{event.step} · {event.ev}{event.code ? ` · ${event.code}` : ''}{event.detail ? `：${event.detail}` : ''}</li>)}</ol></>}
      {ordinary && progress?.retryOperation && <Button disabled={pending} onClick={() => start({ action: 'retry' })}>重试原操作</Button>}
      {!installOnly && progress?.requestTarget && <p>
        <Button disabled={pending} onClick={() => changeOperation('force')}>强制继续</Button>{' '}
        <Button disabled={pending} onClick={() => changeOperation('cancel')}>取消主机操作</Button>
      </p>}
      {requestNotice && <p role="status">{requestNotice}</p>}
      {(!ordinary || installOnly) && <>
        <Field label="保存为主机名称"><input value={name} onChange={event => setName(event.target.value)} /></Field>
        <Button disabled={pending || auto || !name.trim() || (ordinary && progress?.status !== 'committed')} onClick={() => action({ action: 'open', name })}>通过 HTTPS 保存并打开</Button>
      </>}
    </>}
    {error && <p role="alert">{error}</p>}
  </Dialog>;
}
