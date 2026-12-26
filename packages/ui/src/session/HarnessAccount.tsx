import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { usePoll } from '@polyforge/ui/kit/browser';
import { errorText, harnessFacts } from '@polyforge/contract';
import type { AccountEntry, Harness, SignInAction, SignInStatus } from '@polyforge/contract';
import { readAccounts, readSignIn, updateSignIn } from './account-client.ts';
import { HarnessQuotaPanel, QuotaAge, useHarnessQuota } from './HarnessQuota.tsx';
import { Button, Empty, Icon, StatusBadge } from '@polyforge/ui/kit/components';
import { connectionLost } from '@polyforge/ui/kit/browser';
import { useReadAgain } from '@polyforge/ui/kit/browser';

const stateLabels = { running: '等待你完成授权', done: '登录流程已结束', failed: '登录未完成', cancelled: '登录已取消' };
const accountLabels = { 'signed-in': '已登录', 'signed-out': '未登录', unavailable: '不可用', unknown: '状态未知' };

/**
 * A harness's account on the host, a block of the Harness page's 授权 section: its state, its sign-in and, where
 * harnessFacts says so, its sign-out; signed in, its quota (HarnessQuota.tsx) under a line of its own. The host says
 * what to do next: the page to open, a code to type there, a code to paste back. `hidden`: the page shows another
 * harness; the block stays mounted, so a sign-in in progress goes on (unmounting cancels it). `active`: the account is
 * read while it is shown, and again at each new `revision` (the page's 「刷新」). 「开始登录」 is the block's one primary while
 * signed out; signed in, 「重新登录」 is secondary, and in a sign-in under way 「提交」 leads.
 */
export function HarnessAccount({ harness, connected, device, active, hidden, onAuthenticated, revision: pageRevision = 0 }: {
  harness: Harness;
  connected: boolean;
  /** The page is a paired phone's: an account only the owner may touch is neither read nor changed. */
  device: boolean;
  active: boolean;
  hidden?: boolean;
  onAuthenticated?: () => void;
  revision?: number;
}) {
  const { displayName: name, account: facts } = harnessFacts[harness];
  const { signOut, ownerOnly, several } = facts || { signOut: false, ownerOnly: false, several: false };
  const enabled = connected && !(ownerOnly && device);
  const [account, setAccount] = useState<AccountEntry>();
  const [revision, refresh] = useState(0);
  const [session, setSession] = useState<SignInStatus>();
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [accountError, setAccountError] = useState('');
  const [commandError, setCommandError] = useState('');
  const [pollError, setPollError] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const sessionRef = useRef<typeof session>(undefined);
  const reportedLogin = useRef<string>(undefined);
  const busy = useRef(false);
  const alive = useRef(false);
  const signedIn = account?.state === 'signed-in';
  const keyed = signedIn && account.credential !== undefined && account.credential !== 'login';
  const quota = useHarnessQuota(harness, enabled && active && signedIn, `${revision}/${pageRevision}`);

  function accept(status: SignInStatus) {
    sessionRef.current = status;
    setSession(status);
    if (status.state === 'done') quota.forget();
    if (status.state !== 'running') refresh(current => current + 1);
  }

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      const running = sessionRef.current;
      if (running?.state === 'running') {
        void updateSignIn(harness, { action: 'cancel', id: running.id }).catch(() => {});
      }
    };
  }, []);

  // No answer is the connection bar's to say: the page reads again once the connection is back.
  const lost = useReadAgain(() => refresh(value => value + 1));
  useEffect(() => {
    if (!enabled || !active) return;
    const controller = new AbortController();
    setAccountError('');
    void readAccounts(harness, controller.signal).then(({ accounts }) => {
      if (!controller.signal.aborted) setAccount(accounts[0]);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) return lost();
      setAccount(undefined);
      setAccountError(errorText(error));
    });
    return () => controller.abort();
  }, [enabled, active, revision, pageRevision]);

  useEffect(() => {
    if (session?.state !== 'done' || reportedLogin.current === session.id || !onAuthenticated) return;
    reportedLogin.current = session.id;
    onAuthenticated();
  }, [session, onAuthenticated]);

  const runningId = session?.state === 'running' ? session.id : undefined;
  usePoll(async signal => {
    if (!runningId) return;
    try {
      const status = await readSignIn(harness, runningId, signal);
      if (signal.aborted || busy.current) return;
      setPollError(false);
      accept(status);
    } catch {
      if (!signal.aborted && !busy.current) setPollError(true);
    }
  }, enabled && runningId && !pending ? 900 : undefined, [enabled, runningId, pending], false);

  async function command(action: SignInAction) {
    if (!enabled || busy.current) return;
    busy.current = true;
    setPending(true);
    setCommandError('');
    if (action.action !== 'sign-out') setPollError(false);
    if (action.action === 'start') {
      sessionRef.current = undefined;
      setSession(undefined);
      setSubmitted(false);
    }
    if (action.action === 'input') setSubmitted(true);
    try {
      const status = await updateSignIn(harness, action);
      if (!alive.current) {
        if ('id' in status && status.state === 'running') void updateSignIn(harness, { action: 'cancel', id: status.id }).catch(() => {});
      } else if ('id' in status) accept(status);
      else { setAccount(status.accounts[0]); quota.forget(); refresh(current => current + 1); onAuthenticated?.(); }
    } catch (error) {
      // The host's refusal says why; a request that never got an answer leaves the input's fate unknown.
      if (alive.current) setCommandError(action.action === 'input' && error instanceof TypeError ? '无法确认输入是否送达，请刷新。' : errorText(error));
    } finally {
      busy.current = false;
      if (alive.current) setPending(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const field = input.current;
    if (!field || !runningId || busy.current) return;
    const value = field.value.trim();
    field.value = '';
    if (value) void command({ action: 'input', id: runningId, input: value });
  }

  const status = !enabled ? '暂未接入' : accountError ? '无法读取' : !account ? '正在读取…' : keyed ? '使用密钥' : accountLabels[account.state];
  const usable = enabled && account !== undefined && account.state !== 'unavailable';
  const canInput = !submitted && Boolean(session?.input);
  const progress = pending && !session ? '正在启动原生登录…' : runningId && submitted ? '已提交输入，正在等待 CLI 确认。' :
    runningId && !session?.link ? '正在等待官方授权链接…' : session ? stateLabels[session.state] : '';

  const about = `官方 ${name} CLI${ownerOnly ? ' · 仅本机可操作' : ''}${account?.detail ? ` · ${account.detail}` : ''}`;
  // A key has a balance or nothing: windows kept from a subscription used before are not its own.
  const bare = keyed && !quota.quota?.accounts.default?.meters.some(({ type }) => type === 'balance');
  const compact = enabled && signedIn && !bare;

  return <section className="pf-settings-account" data-quota={compact || undefined} aria-label={`${name} 登录`} hidden={hidden}>
    <div className="pf-settings-harness-line">
      <div className="pf-settings-grow">
        <div className="pf-settings-harness-connection-name"><strong title={compact && !quota.without ? about : undefined}>{name} 登录</strong>
          <span role="status"><StatusBadge label={status} tone={signedIn && !keyed ? 'green' : undefined} /></span>
          {compact && <QuotaAge quota={quota.quota} />}
          {bare && <small>没有订阅额度</small>}
        </div>
        {(!compact || quota.without) && <p className="pf-settings-muted">{about}</p>}
      </div>
      <div className="pf-settings-actions">
        {compact && quota.quota?.supported && <Button kind="icon" icon={<Icon name="refresh" />} aria-label={`刷新 ${name} 额度`} title="刷新额度"
          busy={quota.pending} onClick={() => void quota.refresh()} />}
        {signOut && signedIn && (!several || account.can?.includes('sign-out')) && !runningId && <Button icon={<Icon name="key" />} disabled={!usable || pending}
          onClick={() => void command({ action: 'sign-out' })}>退出登录</Button>}
        <Button icon={<Icon name="key" />} kind={signedIn || runningId ? undefined : 'primary'}
          disabled={!usable || pending || Boolean(runningId)} {...(compact && { 'aria-label': '重新登录', title: '重新登录', className: 'pf-quota-login' })}
          onClick={() => void command({ action: 'start' })}>{compact ? <span>重新登录</span> : signedIn && !keyed ? '重新登录' : '开始登录'}</Button>
      </div>
    </div>
    {compact && quota.error && <p className="pf-settings-error" role="alert">{quota.error}</p>}
    {compact && quota.quota && <HarnessQuotaPanel quota={quota.quota} onInterval={quota.choose} />}
    {!enabled && <Empty>{ownerOnly ? `请在主机电脑上操作 ${name} 登录` : `当前入口暂未接入 ${name} 登录`}</Empty>}
    {account?.reason && <Empty>{account.reason}</Empty>}
    {progress && <p className="pf-settings-muted" role="status">{progress}</p>}
    {accountError && <p className="pf-settings-error" role="alert">{accountError}</p>}
    {commandError && <p className="pf-settings-error" role="alert">{commandError}</p>}
    {pollError && <p className="pf-settings-error" role="status">无法读取登录进度，正在重试。</p>}
    {!submitted && session?.message && <pre className="pf-settings-panel pf-settings-terminal" aria-label={`${name} 登录步骤`}>
      {session.message}
      {session.link && <>{'\n'}<a href={session.link} target="_blank" rel="noreferrer noopener">{session.link}</a></>}
      {session.code && <>{'\n设备码：'}<output className="pf-settings-account-code" aria-label="设备码">{session.code}</output></>}
    </pre>}
    {runningId && <form className="pf-settings-account-form" onSubmit={submit}>
      {canInput && <>
        <label htmlFor={inputId}>一次性授权输入</label>
        <p className="pf-settings-muted">按 CLI 提示完成授权，仅在要求输入时提交。</p>
      </>}
      <div className="pf-settings-actions">
        {canInput && <>
          <input id={inputId} ref={input} type="password" autoComplete="off" spellCheck={false} autoCapitalize="none"
            placeholder="粘贴授权码" maxLength={2048} required disabled={pending} />
          <Button type="submit" kind="primary" disabled={pending}>提交</Button>
        </>}
        <Button disabled={pending} onClick={() => {
          if (input.current) input.current.value = '';
          void command({ action: 'cancel', id: runningId });
        }}>取消登录</Button>
      </div>
    </form>}
  </section>;
}
