import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { usePoll } from '@polyforge/ui/kit/browser';
import { errorText } from '@polyforge/contract';
import { readClaudeAccount, readClaudeLogin, updateClaudeLogin } from './claude-account-client.ts';
import { logoutAgy, readAgyAccount, readAgyLogin, updateAgyLogin } from './agy-account-client.ts';
import type { AccountLoginStatus, AccountStatus, LoginAction } from './account-client.ts';
import { Button, Empty, Icon, StatusBadge } from '@polyforge/ui/kit/components';
import { connectionLost } from '@polyforge/ui/kit/browser';
import { useReadAgain } from '@polyforge/ui/kit/browser';

const officialEndpoints = new Set([
  'https://claude.com/cai/oauth/authorize',
  'https://claude.ai/oauth/authorize',
  'https://console.anthropic.com/oauth/authorize',
  'https://platform.claude.com/oauth/authorize',
]);
const officialHosts = /(?:^|\.)(?:antigravity\.google|google\.com)$/;
const stateLabels = { running: '等待你完成授权', done: '登录流程已结束', failed: '登录未完成', cancelled: '登录已取消' };

function terminalText(output: string) {
  // Strip ANSI terminal sequences and retain only a bounded tail as plain text.
  return output.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').slice(-16000);
}

function officialApproval(part: string, agy: boolean) {
  try {
    const url = new URL(part.replace(/[.,;:)\]]+$/, ''));
    if ((agy ? url.protocol === 'https:' && officialHosts.test(url.hostname) : officialEndpoints.has(`${url.origin}${url.pathname}`)) &&
        !url.username && !url.password && !url.hash) return url.href;
  } catch { /* Non-URL output stays plain text. */ }
}

function terminalLinks(text: string, agy: boolean) {
  return text.split(/(https:\/\/[^\s<>"'`]+)/g).map((part, index) => {
    const href = index % 2 === 0 ? undefined : officialApproval(part, agy);
    return href ? <a key={index} href={href} target="_blank" rel="noreferrer noopener">{part}</a> : part;
  });
}

/**
 * Claude Code's and Antigravity's login on the host, a block of the Harness page's 授权 section. `hidden`: the page shows Pi; the
 * login stays mounted, so one in progress goes on (unmounting cancels it). `active`: the account is read while it is
 * shown, and again at each new `revision` (the page's 「刷新」). 「开始登录」 is the block's one primary while signed
 * out; signed in, 「重新登录」 is secondary, and in a login under way 「提交」 leads.
 */
export function ClaudeLogin({ enabled, active, hidden, onAuthenticated, revision: pageRevision = 0, kind = 'claude' }: {
  enabled: boolean;
  active: boolean;
  hidden?: boolean;
  onAuthenticated?: () => void;
  revision?: number;
  kind?: 'claude' | 'agy';
}) {
  const agy = kind === 'agy';
  const name = agy ? 'Antigravity' : 'Claude Code';
  const client = agy ? { readAccount: readAgyAccount, readLogin: readAgyLogin, updateLogin: updateAgyLogin, logout: logoutAgy }
    : { readAccount: readClaudeAccount, readLogin: readClaudeLogin, updateLogin: updateClaudeLogin, logout: undefined };
  const [account, setAccount] = useState<AccountStatus & { authMethod?: string }>();
  const [revision, refresh] = useState(0);
  const [session, setSession] = useState<Pick<AccountLoginStatus, 'id' | 'state'>>();
  const [output, setOutput] = useState('');
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [accountError, setAccountError] = useState('');
  const [commandError, setCommandError] = useState('');
  const [pollError, setPollError] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const sessionRef = useRef<typeof session>(undefined);
  const reportedLogin = useRef<string>(undefined);
  const discardOutput = useRef(false);
  const busy = useRef(false);
  const alive = useRef(false);

  function accept(status: AccountLoginStatus) {
    const next = { id: status.id, state: status.state };
    sessionRef.current = next;
    setSession(next);
    if (!discardOutput.current) setOutput(terminalText(status.output));
    if (next.state !== 'running') refresh(current => current + 1);
  }

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      const running = sessionRef.current;
      if (running?.state === 'running') {
        void client.updateLogin({ action: 'cancel', id: running.id }).catch(() => {});
      }
    };
  }, []);

  // No answer is the connection bar's to say: the page reads again once the connection is back.
  const lost = useReadAgain(() => refresh(value => value + 1));
  useEffect(() => {
    if (!enabled || !active) return;
    const controller = new AbortController();
    setAccountError('');
    void client.readAccount(controller.signal).then(status => {
      if (!controller.signal.aborted) setAccount(status);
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
      const status = await client.readLogin(runningId, signal);
      if (signal.aborted || busy.current) return;
      setPollError(false);
      accept(status);
    } catch {
      if (!signal.aborted && !busy.current) setPollError(true);
    }
  }, enabled && runningId && !pending ? 900 : undefined, [enabled, runningId, pending], false);

  async function command(action: LoginAction | { action: 'logout' }) {
    if (!enabled || busy.current) return;
    busy.current = true;
    setPending(true);
    setCommandError('');
    if (action.action !== 'logout') setPollError(false);
    if (action.action === 'start') {
      discardOutput.current = false;
      sessionRef.current = undefined;
      setSession(undefined);
      setSubmitted(false);
      setOutput('');
    }
    if (action.action === 'input') {
      discardOutput.current = true;
      setSubmitted(true);
      setOutput('');
    }
    try {
      const status = action.action === 'logout' ? await client.logout!() : await client.updateLogin(action);
      if (!alive.current) {
        if ('id' in status && status.state === 'running') void client.updateLogin({ action: 'cancel', id: status.id }).catch(() => {});
      } else if ('id' in status) accept(status);
      else { setAccount(status); refresh(current => current + 1); onAuthenticated?.(); }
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

  const status = !enabled ? '暂未接入' : accountError ? '无法读取' : !account ? '正在读取…' :
    !account.available ? '不可用' : account.loggedIn === true ? '已登录' : account.loggedIn === false ? '未登录' : '状态未知';

  const canInput = !submitted && output.split(/\s+/).some(part => officialApproval(part, agy));
  const progress = pending && !session ? '正在启动原生登录…' : runningId && submitted ? '已提交输入，正在等待 CLI 确认。' :
    runningId && !canInput ? '正在等待官方授权链接…' : session ? stateLabels[session.state] : '';

  return <section className="pf-settings-claude" aria-label={`${name} 登录`} hidden={hidden}>
    <div className="pf-settings-harness-line">
      <div className="pf-settings-grow">
        <div className="pf-settings-harness-connection-name"><strong>{name} 登录</strong>
          <span role="status"><StatusBadge label={status} tone={account?.loggedIn === true ? 'green' : undefined} /></span>
        </div>
        <p className="pf-settings-muted">{agy ? '官方 Antigravity CLI · 仅本机可操作' : `官方 Claude Code CLI${account?.authMethod ? ` · ${account.authMethod}` : ''}`}</p>
      </div>
      <div className="pf-settings-actions">
        {agy && account?.loggedIn && !runningId && <Button icon={<Icon name="key" />} disabled={!enabled || !account?.available || pending}
          onClick={() => void command({ action: 'logout' })}>退出登录</Button>}
        <Button icon={<Icon name="key" />} kind={account?.loggedIn || runningId ? undefined : 'primary'}
          disabled={!enabled || !account?.available || pending || Boolean(runningId)}
          onClick={() => void command({ action: 'start' })}>{account?.loggedIn ? '重新登录' : '开始登录'}</Button>
      </div>
    </div>
    {!enabled && <Empty>{agy ? '请在主机电脑上操作 Antigravity 登录' : '当前入口暂未接入 Claude 登录'}</Empty>}
    {account?.reason && <Empty>{account.reason}</Empty>}
    {progress && <p className="pf-settings-muted" role="status">{progress}</p>}
    {accountError && <p className="pf-settings-error" role="alert">{accountError}</p>}
    {commandError && <p className="pf-settings-error" role="alert">{commandError}</p>}
    {pollError && <p className="pf-settings-error" role="status">无法读取登录进度，正在重试。</p>}
    {output && <pre className="pf-settings-panel pf-settings-terminal" aria-label={agy ? 'Antigravity CLI 输出' : 'Claude CLI 输出'}>{terminalLinks(output, agy)}</pre>}
    {runningId && <form className="pf-settings-claude-form" onSubmit={submit}>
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
