import { useEffect, useRef, useState } from 'react';
import type { SshFailure } from '../../shared/client-app-bridge.ts';
import type { NativePreflight, NativeProgress, NativeStart } from '../../shared/native-remote.ts';
import type { NativeRemoteAction, NativeRemoteBridge } from '../../shared/native-remote-bridge.ts';
import { parsePort, parseSshTarget } from '../../shared/workstation-install.ts';
import { remoteInstallBridge, settleRemote } from '../client-workstations.ts';
import { Button, Dialog, Field } from '../ui/index.ts';
import { HostKeyCard } from './RemoteInstallSteps.tsx';

const terminal = (progress: NativeProgress | null) => progress && ['committed', 'failed', 'rolled-back', 'stuck', 'blocked'].includes(progress.status);
const statusText: Record<NativeProgress['status'], string> = {
  waiting: '等待主机写入操作记录', running: '主机操作进行中', committed: '操作已完成',
  'rolled-back': '操作已回退', failed: '操作失败', stuck: '操作停住，需检查日志', blocked: '暂不能继续查询操作',
};

export function NativeRemoteDialog({ bridge, onClose }: { bridge: NativeRemoteBridge; onClose(): void }) {
  const ssh = remoteInstallBridge();
  const [host, setHost] = useState('');
  const [port, setPort] = useState('22');
  const [name, setName] = useState('');
  const [session, setSession] = useState<string>();
  const [fingerprint, setFingerprint] = useState<SshFailure>();
  const [verified, setVerified] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [check, setCheck] = useState<NativePreflight>();
  const [candidate, setCandidate] = useState('');
  const [progress, setProgress] = useState<NativeProgress | null>(null);
  const [auto, setAuto] = useState(false);
  const [publicKey, setPublicKey] = useState('');
  const attempt = useRef<string>(undefined);
  const active = useRef<string>(undefined);
  const locked = useRef(false);
  const target = parseSshTarget({ host, port: parsePort(port), user: 'root' });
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
      const result = await settleRemote(() => ssh.connect({ host: target.host, port: target.port, user: 'root', auth: { method: 'key' }, attempt: id, trust }));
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
    if (result.opened) onClose();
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
    if (session) void run(() => request(session, input));
  };
  function start(input: NativeStart) {
    if (!session) return;
    void run(async () => {
      try { await request(session, { action: 'start', start: input }); }
      finally { setAuto(true); }
    });
  }
  const allowed = check && !check.checks.some(row => row.status === 'fail') && !auto && !pending;
  const hostKey = fingerprint?.hostKey;
  return <Dialog title="远程 Linux 原生主机" onClose={onClose} size="large">
    {!session ? <>
      <p>使用客户端 SSH 公钥以 root 登录。关闭窗口不会停止已启动的主机操作；重新连接同一地址可查询进度。</p>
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
      <Button disabled={pending || auto} onClick={() => action({ action: 'check' })}>预检并列出开发版</Button>{' '}
      <Button disabled={pending} onClick={() => action({ action: 'poll' })}>查询操作进度</Button>
      {check && <>
        <ul>{check.checks.map(row => <li key={row.id}>{row.status === 'pass' ? '通过' : row.status === 'warn' ? '警告' : '失败'}：{row.message}</li>)}</ul>
        {check.versions.length ? <Field label="开发版"><select value={candidate} onChange={event => setCandidate(event.target.value)}>
          {check.versions.map(version => <option key={version}>{version}</option>)}
        </select></Field> : <p>未发现适用于此机器的原生开发包。</p>}
        <Button disabled={!allowed || !candidate} onClick={() => start({ kind: 'install', version: candidate })}>安装或修复</Button>{' '}
        <Button disabled={!allowed || !candidate} onClick={() => start({ kind: 'upgrade', version: candidate })}>升级</Button>{' '}
        {check.previous && <Button disabled={pending || auto} onClick={() => start({ kind: 'rollback', previous: check.previous! })}>回到 {check.previous.version}</Button>}
      </>}
      {progress && <><p role="status">{progress.reason ?? statusText[progress.status]}</p><ol>{progress.events.map((event, i) => <li key={i}>{event.step} · {event.ev}{event.detail ? `：${event.detail}` : ''}</li>)}</ol></>}
      <Field label="保存为主机名称"><input value={name} onChange={event => setName(event.target.value)} /></Field>
      <Button disabled={pending || auto || !name.trim()} onClick={() => action({ action: 'open', name })}>通过 HTTPS 保存并打开</Button>
    </>}
    {error && <p role="alert">{error}</p>}
  </Dialog>;
}
