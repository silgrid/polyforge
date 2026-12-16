import { useEffect, useRef, useState } from 'react';
import type { SshFailure } from '../../shared/client-app-bridge.ts';
import type { NativeManage, NativePreflight, NativeProgress, NativeRequestAction, NativeStart } from '../../shared/native-remote.ts';
import type { NativeRemoteAction, NativeRemoteBridge, NativeSetupSsh } from '../../shared/native-remote-bridge.ts';
import { parsePort, parseSshTarget } from '../../shared/workstation-install.ts';
import { settleRemote } from '../client-workstations.ts';
import { Button, Dialog, Field } from '@polyforge/ui/kit/components';
import { BusyCard, HostKeyCard, InstallStepBar, InstallStepList, InterruptedCard } from './RemoteInstallSteps.tsx';
import { installStageOf } from './install-progress.ts';
import './settings-remote.css';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';

const busyCopy = WORKSTATION_COPY.busy;
const installCopy = WORKSTATION_COPY.install;
const terminal = (progress: NativeProgress | null) => progress && (progress.needsSudo ||
  ['committed', 'failed', 'rolled-back', 'stuck'].includes(progress.status) || progress.status === 'blocked' && !progress.busy);
const statusText: Record<NativeProgress['status'], string> = {
  waiting: '等待主机写入操作记录', running: '主机操作进行中', committed: '操作已完成',
  'rolled-back': '操作已回退', failed: '操作失败', stuck: '操作停住，需检查日志', blocked: '暂不能继续查询操作',
};
// The address shape the hostop CLI accepts: a DNS name or an IPv4 literal; an install's port rides separately.
const hostOnly = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const hostWithPort = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::\d{1,5})?$/i;
/** The host:port of a recorded origin: what the management area prefills as the host's current address. */
const addressOfOrigin = (origin: string): string => {
  try {
    const url = new URL(origin);
    return url.port ? `${url.hostname}:${url.port}` : url.hostname;
  } catch { return ''; }
};

export function NativeRemoteDialog({ bridge, ssh, installOnly = false, initial, onClose }: {
  bridge: Pick<NativeRemoteBridge, 'action'>; ssh?: NativeSetupSsh; installOnly?: boolean; onClose(): void;
  /** The saved SSH target to start from (an offline row's 「管理（SSH）」): absent, the fields start empty. */
  initial?: { host: string; port: number; user: string };
}) {
  const [host, setHost] = useState(initial?.host ?? '');
  const [port, setPort] = useState(initial ? String(initial.port) : '22');
  const [user, setUser] = useState(initial?.user ?? 'root');
  const chooseAccount = !!ssh;
  const ordinary = chooseAccount && user.trim() !== 'root';
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [manageAddress, setManageAddress] = useState('');
  const [pagePort, setPagePort] = useState('');
  const [checkedPort, setCheckedPort] = useState<number | undefined>();
  const [rotate, setRotate] = useState(false);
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
  const [stationLog, setStationLog] = useState<string>();
  const [showLog, setShowLog] = useState(false);
  const [auto, setAuto] = useState(false);
  const [publicKey, setPublicKey] = useState('');
  const [password, setPassword] = useState('');
  const attempt = useRef<string>(undefined);
  const active = useRef<string>(undefined);
  const locked = useRef(false);
  const target = parseSshTarget({ host, port: parsePort(port), user });
  // The busy and interrupted cards' commands name this file: the root layout's literal path, or the ordinary
  // account's own — double-quoted so the shell expands $HOME (a quoted ~ would not expand).
  const hostJson = ordinary ? '"$HOME/.local/state/polyforge/station/host/host-op.json"' : '/var/lib/polyforge/station/host/host-op.json';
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
      // The host's external address defaults to the server this SSH login reached; the port to what the preflight picks.
      setAddress(current => current.trim() ? current : target.host);
      await request(result.session, { action: 'poll' });
    });
  }

  async function request(id: string, input: NativeRemoteAction) {
    const result = await settleRemote(() => bridge.action(id, input));
    if (!result.ok) throw new Error(result.message);
    if (result.check) {
      setCheck(result.check);
      setCandidate(result.check.versions[0] ?? '');
      if (result.check.port !== undefined) {
        setPagePort(String(result.check.port));
        setCheckedPort(result.check.port);
      }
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
      // The readdress area starts at the host's current origin (host:port), not the bare SSH name: a port-less default
      // would move the origin to port 443 while the station still serves its own port.
      const current = result.manage.origin !== undefined ? addressOfOrigin(result.manage.origin) : '';
      setManageAddress(typed => typed.trim() ? typed : current);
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
  // A failure or a rollback pulls the station service's own log once per outcome (read-only); the next outcome
  // refetches. A failed pull is not retried — the host's answer would not change on its own.
  const logPulled = useRef(false);
  useEffect(() => {
    if (!session || pending) return;
    if (!progress || !['failed', 'rolled-back'].includes(progress.status)) {
      if (logPulled.current) { logPulled.current = false; setStationLog(undefined); }
      return;
    }
    if (logPulled.current) return;
    logPulled.current = true;
    void run(async () => { setStationLog((await request(session, { action: 'station-log' })).stationLog ?? ''); });
  }, [session, pending, progress]); // eslint-disable-line react-hooks/exhaustive-deps -- One read per outcome.
  // The interruption card's 「续跑」 keys on the release this session knows: a preflight lists the versions and the
  // one installed. One preflight per card — a failed fetch is not retried until another record appears.
  const checkedFor = useRef<string>(undefined);
  useEffect(() => {
    const busy = progress?.busy;
    if (!session || pending || check || !progress?.interrupted || !busy || checkedFor.current === busy.id) return;
    checkedFor.current = busy.id;
    void run(async () => { await request(session, { action: 'check' }); });
  }, [session, pending, check, progress?.interrupted, progress?.busy]); // eslint-disable-line react-hooks/exhaustive-deps -- One check per interruption card.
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
  function changeOperation(action: NativeRequestAction, target = progress?.requestTarget) {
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
  // The busy card's 「结束这个操作」: the operation being ended is another client's.
  function endBusyOperation() {
    const busy = progress?.busy;
    if (!session || !busy) return;
    void run(async () => {
      setRequestNotice('');
      try {
        const reply = await request(session, { action: 'request', request: 'cancel', target: { id: busy.id, attempt: busy.attempt },
          other: { kind: busy.kind, client: busy.client } });
        setRequestNotice(reply.requested === true ? '主机已记录请求；处理结果以操作进度为准。' : '主机未接受请求；请查看最新进度。');
      } finally {
        try { await request(session, { action: 'poll' }); }
        catch { setAuto(false); }
      }
    });
  }
  function resumeInterrupted() {
    if (!session) return;
    void run(async () => {
      try { await request(session, { action: 'resume-interrupted' }); }
      finally { setAuto(true); }
    });
  }
  const allowed = check && !check.checks.some(row => row.status === 'fail') && !auto && !pending;
  const hostKey = fingerprint?.hostKey;
  // The port the user named: absent means the host picks a free pair itself; out of range only says so here.
  const namedPort = pagePort.trim() === '' ? undefined : Number(pagePort);
  // The readdress area's hint needs the host's current address to tell a change from a retype of the same one.
  const originAddress = addressOfOrigin(manage?.origin ?? '');
  const portOk = namedPort === undefined || (Number.isInteger(namedPort) && namedPort >= 1024 && namedPort <= 65534);
  const addressOk = hostOnly.test(address.trim());
  const installInput: NativeStart = { kind: 'install', version: candidate, address: address.trim(),
    ...(namedPort !== undefined && portOk && { port: namedPort }) };
  // A port typed or changed re-runs the preflight with it: a taken pair fails the check instead of being swapped.
  useEffect(() => {
    if (!session || pending || namedPort === checkedPort || !portOk) return;
    setCheckedPort(namedPort);
    void run(async () => { await request(session, { action: 'check', ...(namedPort !== undefined && { port: namedPort }) }); });
  }, [session, pending, namedPort, checkedPort, portOk]); // eslint-disable-line react-hooks/exhaustive-deps -- One check per port change.
  // Aihub/readdress/uninstall operations draw the step list only; an install/upgrade/rollback gets the StepBar,
  // from the dialog's own opening so ① 连接 ② 预检 are visible before any progress exists.
  const barHidden = progress !== null && (progress.busy !== undefined || progress.events.some(event => event.step.startsWith('aihub-') ||
    event.step.startsWith('uninstall-') || event.step.startsWith('readdress-')));
  const barDone = progress && ['committed', 'rolled-back', 'failed'].includes(progress.status)
    ? progress.status as 'committed' | 'rolled-back' | 'failed' : undefined;
  return <Dialog title="远程 Linux 原生主机" onClose={onClose} size="large">
    {!barHidden && <InstallStepBar at={installStageOf({ connected: session !== undefined, checked: check !== undefined,
      events: progress?.events ?? [], ...(barDone && { done: barDone }) })} />}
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
        <Field label="对外地址（IP 或域名）"><input value={address} disabled={pending} onChange={event => setAddress(event.target.value)} /></Field>
        <Field label="对外端口"><input inputMode="numeric" value={pagePort} disabled={pending}
          onChange={event => setPagePort(event.target.value)} /></Field>
        {namedPort !== undefined && (portOk
          ? <p>请在防火墙放行 {namedPort} 和 {namedPort + 1}（{namedPort + 1} 是预览端口）。</p>
          : <p role="alert">端口需为 1024–65534 之间的整数。</p>)}
        {check.versions.length ? <>
          <Field label="版本"><select value={candidate} onChange={event => setCandidate(event.target.value)}>
            {check.versions.map(version => <option key={version}>{version}</option>)}
          </select></Field>
        </> : <p>未发现适用于此机器的原生版本（频道或开发版）。</p>}
        <Button disabled={!allowed || !candidate || !addressOk || !portOk}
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
        <p>
          <Field label="对外地址（可含端口）"><input value={manageAddress} disabled={pending || auto}
            onChange={event => setManageAddress(event.target.value)} /></Field>
          <label className="workstation-dialog-check">
            <input type="checkbox" checked={rotate} disabled={pending || auto} onChange={event => setRotate(event.target.checked)} />同时轮换证书（旧证书作废，保存的记录会更新）
          </label>{' '}
          <Button disabled={pending || auto || !hostWithPort.test(manageAddress.trim())}
            onClick={() => void run(async () => {
              setRequestNotice('');
              setManage(undefined);
              try { await request(session, { action: 'readdress', address: manageAddress.trim(), ...(rotate && { rotateCert: true as const }) }); }
              finally { setAuto(true); }
            })}>修改对外地址 / 轮换证书</Button>
          {originAddress !== '' && manageAddress.trim() !== originAddress && !rotate &&
            <p role="alert">不轮换证书时证书仍只含旧地址：iPhone 需要勾选轮换并重新安装证书。</p>}
        </p>
      </>)}
      {progress && <>
        <p role="status">{progress.reason ?? statusText[progress.status]}</p>
        {!progress.busy && <InstallStepList events={progress.events}
          done={['committed', 'rolled-back', 'failed'].includes(progress.status) ? progress.status as 'committed' | 'rolled-back' | 'failed' : undefined} />}
        {progress.busy && (progress.interrupted
          ? <InterruptedCard busy={progress.busy} hostJson={hostJson}
            resumable={progress.busy.release !== undefined &&
              ((check?.versions ?? []).includes(progress.busy.release) || check?.installed === progress.busy.release)}
            onResume={resumeInterrupted} />
          : <BusyCard busy={progress.busy} hostJson={hostJson} onCancel={endBusyOperation} />)}
        {!progress.busy && progress.interrupted && <p className="workstation-dialog-note" role="status">{busyCopy.resumed}</p>}
        <p><Button size="small" disabled={pending} onClick={() => setShowLog(shown => !shown)}>{installCopy.logToggle}</Button></p>
        {showLog && <ol>{progress.events.map((event, i) =>
        <li key={i}>{event.step} · {event.ev}{event.code ? ` · ${event.code}` : ''}{event.detail ? `：${event.detail}` : ''}</li>)}</ol>}
        {showLog && stationLog !== undefined && <>
          <h4>{installCopy.stationLogTitle}</h4>
          <pre className="workstation-dialog-command" tabIndex={0}><code>{stationLog || installCopy.stationLogEmpty}</code></pre>
        </>}
      </>}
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
