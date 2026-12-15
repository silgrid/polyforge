import { useEffect, useRef, useState } from 'react';
import type { SshFailure } from '../../shared/client-app-bridge.ts';
import type { NativeManage, NativePreflight, NativeProgress, NativeRequestAction, NativeStart } from '../../shared/native-remote.ts';
import { authUrlOf, nodeHostnamePattern, suggestHostname, tailscaleDnsCodes } from '../../shared/native-remote.ts';
import type { NativeRemoteAction, NativeRemoteBridge, NativeSetupSsh } from '../../shared/native-remote-bridge.ts';
import { parsePort, parseSshTarget } from '../../shared/workstation-install.ts';
import { settleRemote } from '../client-workstations.ts';
import { Button, Dialog, Field } from '@polyforge/ui/kit/components';
import { HostKeyCard } from './RemoteInstallSteps.tsx';

const terminal = (progress: NativeProgress | null) => progress && (progress.needsSudo || ['committed', 'failed', 'rolled-back', 'stuck', 'blocked'].includes(progress.status));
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
  const chooseAccount = !!ssh;
  const ordinary = chooseAccount && user.trim() !== 'root';
  const [name, setName] = useState('');
  const [nodeName, setNodeName] = useState('');
  const [authKey, setAuthKey] = useState('');
  const [session, setSession] = useState<string>();
  const [fingerprint, setFingerprint] = useState<SshFailure>();
  const [verified, setVerified] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [requestNotice, setRequestNotice] = useState('');
  const [check, setCheck] = useState<NativePreflight>();
  const [manage, setManage] = useState<NativeManage>();
  const [deleteData, setDeleteData] = useState(false);
  const [typedHost, setTypedHost] = useState('');
  const [snapshot, setSnapshot] = useState('');
  const [candidate, setCandidate] = useState('');
  const [progress, setProgress] = useState<NativeProgress | null>(null);
  const [auto, setAuto] = useState(false);
  const [publicKey, setPublicKey] = useState('');
  const [password, setPassword] = useState('');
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
      setNodeName(current => current !== '' ? current : suggestHostname(result.check!.hostname ?? ''));
    }
    if (result.progress !== undefined) {
      setProgress(result.progress);
      setAuto(result.progress !== null && !terminal(result.progress));
    }
    if (result.manage) {
      setManage(result.manage);
      setSnapshot(result.manage.snapshots[0] ?? '');
      setDeleteData(false);
      setTypedHost('');
    }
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
  function start(input: Extract<NativeRemoteAction, { action: 'start' | 'uninstall' | 'aihub' | 'continue' }>) {
    if (!session) return;
    // The password is sent once with the action that needs sudo and is not kept in the dialog afterwards.
    const sudo = ordinary && (input.action === 'start' || input.action === 'continue') && password ? { password } : {};
    setPassword('');
    void run(async () => {
      setRequestNotice('');
      setManage(undefined);
      try { await request(session, { ...input, ...sudo }); }
      finally { setAuto(true); }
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
  const allowed = check && !check.checks.some(row => row.status === 'fail') && !auto && !pending;
  const hostKey = fingerprint?.hostKey;
  // The host node's name and the optional auth key travel with the install alone; the node name is the host's own
  // hostname until the user changes it.
  const nodeIssue = nodeName === '' ? '请输入主机节点名。' :
    nodeHostnamePattern.test(nodeName) ? undefined : '节点名需小写字母开头，只能含小写字母、数字和 -，且不超过 63 个字符。';
  const installInput: NativeStart = { kind: 'install', version: candidate, hostname: nodeName, ...(authKey.trim() !== '' && { authKey: authKey.trim() }) };
  // The host node's login link (a wait event carries it) and the hints that name the tailnet's admin DNS page.
  const authUrl = progress ? authUrlOf(progress.events) : undefined;
  const lastEvent = progress?.events.at(-1);
  const waitingLogin = progress !== null && !terminal(progress) && lastEvent?.step === 'tailscale-login';
  const failedCode = progress?.status === 'failed' ? [...progress.events].reverse().find(event => event.code)?.code : undefined;
  const dnsHint = failedCode !== undefined && (tailscaleDnsCodes as readonly string[]).includes(failedCode);
  return <Dialog title="远程 Linux 原生主机" onClose={onClose} size="large">
    {!session ? <>
      <p>使用应用公钥通过 SSH 登录。请先将下方显示的公钥授权给服务器上的{chooseAccount ? '安装' : ' root '}账户。关闭窗口不会停止已启动的主机操作；重新连接可查询进度。</p>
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
      <Button disabled={pending} onClick={() => void run(async () => { if (ssh) setPublicKey((await ssh.identity()).publicKey); })}>显示应用公钥</Button>
      {publicKey && <p><code>{publicKey}</code></p>}
    </> : <>
      <Button disabled={pending || auto} onClick={() => action({ action: 'check' })}>预检并列出版本</Button>{' '}
      <Button disabled={pending} onClick={() => action({ action: 'poll' })}>查询操作进度</Button>
      {ordinary && <Field label="sudo 密码（安装和卸载时用一次；免密 sudo 可留空）">
        <input type="password" autoComplete="off" value={password} disabled={pending} onChange={event => setPassword(event.target.value)} />
      </Field>}
      {check && <>
        <ul>{check.checks.map(row => <li key={row.id}>{row.status === 'pass' ? '通过' : row.status === 'warn' ? '警告' : '失败'}：{row.message}</li>)}</ul>
        {check.versions.length ? <>
          <Field label="版本"><select value={candidate} onChange={event => setCandidate(event.target.value)}>
            {check.versions.map(version => <option key={version}>{version}</option>)}
          </select></Field>
          <Field label="主机节点名"><input value={nodeName} autoComplete="off" disabled={pending}
            onChange={event => setNodeName(event.target.value)} /></Field>
          {nodeIssue && <p role="alert">{nodeIssue}</p>}
          <Field label="auth key（可选；留空则安装时用浏览器登录链接）"><input value={authKey} autoComplete="off" disabled={pending}
            onChange={event => setAuthKey(event.target.value)} /></Field>
        </> : <p>未发现适用于此机器的原生版本（频道或开发版）。</p>}
        <Button disabled={!allowed || !candidate || Boolean(nodeIssue)}
          onClick={() => start({ action: 'start', start: installInput })}>安装或修复</Button>{' '}
        {!installOnly && <>
          <Button disabled={!allowed || !candidate} onClick={() => start({ action: 'start', start: { kind: 'upgrade', version: candidate } })}>升级</Button>{' '}
          {check.previous && <Button disabled={pending || auto || (ordinary && !allowed)} onClick={() => start({ action: 'start', start: { kind: 'rollback', previous: check.previous! } })}>回到 {check.previous.version}</Button>}
        </>}
      </>}
      {!installOnly && <p><Button disabled={pending || auto} onClick={() => action({ action: 'check-uninstall' })}>检查卸载与 AIHub 数据</Button></p>}
      {!installOnly && manage && (manage.version === null ? <p>未发现可卸载的当前原生安装。</p> : <>
        <Field label={`输入主机名 ${manage.hostname} 以启用删除操作`}>
          <input value={typedHost} autoComplete="off" disabled={pending} onChange={event => setTypedHost(event.target.value)} />
        </Field>
        <p>
          <label className="workstation-dialog-check">
            <input type="checkbox" checked={deleteData} disabled={pending} onChange={event => setDeleteData(event.target.checked)} />同时删除数据（主机状态与 AIHub；工作空间保留）
          </label>{' '}
          <Button kind="danger" disabled={pending || auto || (deleteData && typedHost !== manage.hostname)}
            onClick={() => start({ action: 'uninstall', version: manage.version!, ...(deleteData && { deleteData }) })}>
            {deleteData ? '卸载并删除数据' : '卸载并保留数据'}（{manage.version}）</Button>
        </p>
        <p>
          {manage.snapshots.length ? <><Field label="AIHub 快照"><select value={snapshot} onChange={event => setSnapshot(event.target.value)}>
            {manage.snapshots.map(name => <option key={name}>{name}</option>)}
          </select></Field>
          <Button disabled={pending || auto || !snapshot} onClick={() => start({ action: 'aihub', kind: 'aihub-restore', snapshot })}>从快照恢复</Button>{' '}</>
            : <span>没有 AIHub 快照。</span>}
          <Button kind="danger" disabled={pending || auto || typedHost !== manage.hostname}
            onClick={() => start({ action: 'aihub', kind: 'aihub-delete' })}>删除 AIHub 数据</Button>{' '}
          <Button kind="danger" disabled={pending || auto || typedHost !== manage.hostname}
            onClick={() => start({ action: 'aihub', kind: 'aihub-clear' })}>清空隔离区</Button>
        </p>
      </>)}
      {progress && <><p role="status">{progress.reason ?? statusText[progress.status]}</p>
        {authUrl && <p>主机节点的登录链接（浏览器里批准后安装自动继续）：<a href={authUrl} target="_blank" rel="noreferrer noopener">{authUrl}</a></p>}
        {!authUrl && waitingLogin && <p role="status">等待主机节点登录。</p>}
        {dnsHint && <p>请在后台 DNS 页开启（开启后重新点击「安装或修复」重试）：<a href="https://login.tailscale.com/admin/dns" target="_blank" rel="noreferrer noopener">https://login.tailscale.com/admin/dns</a></p>}
        <ol>{progress.events.map((event, i) =>
        <li key={i}>{event.step} · {event.ev}{event.code ? ` · ${event.code}` : ''}{event.detail ? `：${event.detail}` : ''}</li>)}</ol></>}
      {progress?.needsSudo && <Button disabled={pending} onClick={() => start({ action: 'continue' })}>用 sudo 密码继续卸载</Button>}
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
