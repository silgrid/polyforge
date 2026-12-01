import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { errorText } from '../../shared/contract.ts';
import * as nativeClaude from '../claude-account-client.ts';
import type { ClaudeAccountStatus, ClaudeLoginStatus } from '../claude-account-client.ts';
import type { SettingsClaudeLoginTransport } from './types.ts';
import { Button, Empty, Icon } from './ui.tsx';

const officialEndpoints = new Set([
  'https://claude.com/cai/oauth/authorize',
  'https://claude.ai/oauth/authorize',
  'https://console.anthropic.com/oauth/authorize',
  'https://platform.claude.com/oauth/authorize',
]);
const stateLabels = { running: '等待你完成授权', done: '登录流程已结束', failed: '登录未完成', cancelled: '登录已取消' };

function terminalText(output: string) {
  // Strip ANSI terminal sequences and retain only a bounded tail as plain text.
  return output.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').slice(-16000);
}

function officialApproval(part: string) {
  try {
    const url = new URL(part.replace(/[.,;:)\]]+$/, ''));
    if (officialEndpoints.has(`${url.origin}${url.pathname}`) && !url.username && !url.password && !url.hash) return url.href;
  } catch { /* Non-URL output stays plain text. */ }
}

function terminalLinks(text: string) {
  return text.split(/(https:\/\/[^\s<>"'`]+)/g).map((part, index) => {
    const href = index % 2 === 0 ? undefined : officialApproval(part);
    return href ? <a key={index} href={href} target="_blank" rel="noreferrer noopener">{part}</a> : part;
  });
}

export function ClaudeLogin({ enabled, active, transport = nativeClaude, onAuthenticated }: {
  enabled: boolean;
  active: boolean;
  transport?: SettingsClaudeLoginTransport;
  onAuthenticated?: () => void;
}) {
  const [account, setAccount] = useState<ClaudeAccountStatus>();
  const [revision, refresh] = useState(0);
  const [session, setSession] = useState<Pick<ClaudeLoginStatus, 'id' | 'state'>>();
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

  function accept(status: ClaudeLoginStatus) {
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
        void transport.updateClaudeLogin({ action: 'cancel', id: running.id }).catch(() => {});
      }
    };
  }, [transport]);

  useEffect(() => {
    if (!enabled || !active) return;
    const controller = new AbortController();
    setAccountError('');
    void transport.readClaudeAccount(controller.signal).then(status => {
      if (!controller.signal.aborted) setAccount(status);
    }).catch(error => {
      if (!controller.signal.aborted) {
        setAccount(undefined);
        setAccountError(errorText(error));
      }
    });
    return () => controller.abort();
  }, [enabled, active, revision, transport]);

  useEffect(() => {
    if (session?.state !== 'done' || reportedLogin.current === session.id || !onAuthenticated) return;
    reportedLogin.current = session.id;
    onAuthenticated();
  }, [session, onAuthenticated]);

  const runningId = session?.state === 'running' ? session.id : undefined;
  useEffect(() => {
    if (!enabled || !runningId || pending) return;
    const controller = new AbortController();
    let timeout: number;
    async function poll(id: string) {
      try {
        const status = await transport.readClaudeLogin(id, controller.signal);
        if (controller.signal.aborted || busy.current) return;
        setPollError(false);
        accept(status);
        if (status.state !== 'running') return;
      } catch {
        if (controller.signal.aborted || busy.current) return;
        setPollError(true);
      }
      timeout = window.setTimeout(() => void poll(id), 900);
    }
    timeout = window.setTimeout(() => void poll(runningId), 400);
    return () => { controller.abort(); window.clearTimeout(timeout); };
  }, [enabled, runningId, pending, transport]);

  async function command(action: Parameters<SettingsClaudeLoginTransport['updateClaudeLogin']>[0]) {
    if (!enabled || busy.current) return;
    busy.current = true;
    setPending(true);
    setCommandError('');
    setPollError(false);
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
      const status = await transport.updateClaudeLogin(action);
      if (alive.current) accept(status);
      else if (status.state === 'running') void transport.updateClaudeLogin({ action: 'cancel', id: status.id }).catch(() => {});
    } catch (error) {
      if (alive.current) setCommandError(action.action === 'input' ? '无法确认输入是否已送达。请查看登录状态。' : errorText(error));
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

  const status = !enabled ? '尚未接入' : accountError ? '无法读取' : !account ? '正在读取…' :
    !account.available ? '不可用' : account.loggedIn === true ? '已登录' : account.loggedIn === false ? '未登录' : '状态未知';

  const canInput = !submitted && output.split(/\s+/).some(part => officialApproval(part));
  const progress = pending && !session ? '正在启动原生登录…' : runningId && submitted ? '已提交输入，正在等待 CLI 确认。' :
    runningId && !canInput ? '正在等待官方授权链接…' : session ? stateLabels[session.state] : '';

  return <section className="pf-settings-claude" aria-label="Claude Code 本机登录">
    <div className="pf-settings-harness-line">
      <div className="pf-settings-grow">
        <div className="pf-settings-harness-connection-name">Claude Code 本机登录
          <span className="pf-settings-badge" data-tone={account?.loggedIn === true ? 'green' : undefined} role="status">{status}</span>
        </div>
        <p className="pf-settings-muted">官方 Claude Code CLI{account?.authMethod && ` · ${account.authMethod}`}</p>
      </div>
      <div className="pf-settings-actions">
        <Button icon={<Icon name="refresh" />} disabled={!enabled || pending} onClick={() => refresh(current => current + 1)}>刷新状态</Button>
        <Button icon={<Icon name="key" />} kind="primary" disabled={!enabled || !account?.available || pending || Boolean(runningId)}
          onClick={() => void command({ action: 'start' })}>{account?.loggedIn ? '重新登录' : '开始登录'}</Button>
      </div>
    </div>
    {!enabled && <Empty>当前客户端入口未接入工作站的 Claude 登录服务。</Empty>}
    {account?.reason && <Empty>{account.reason}</Empty>}
    {progress && <p className="pf-settings-muted" role="status">{progress}</p>}
    {accountError && <p className="pf-settings-error" role="alert">{accountError}</p>}
    {commandError && <p className="pf-settings-error" role="alert">{commandError}</p>}
    {pollError && <p className="pf-settings-error" role="status">暂时无法读取登录进度，正在重试。</p>}
    {output && <pre className="pf-settings-terminal" aria-label="Claude CLI 输出">{terminalLinks(output)}</pre>}
    {runningId && <form className="pf-settings-claude-form" onSubmit={submit}>
      {canInput && <>
        <label htmlFor={inputId}>一次性授权输入</label>
        <p className="pf-settings-muted">打开官方授权链接后，按 CLI 提示操作。仅当 CLI 要求输入时提交。</p>
      </>}
      <div className="pf-settings-actions">
        {canInput && <>
          <input id={inputId} ref={input} type="password" autoComplete="off" spellCheck={false} autoCapitalize="none"
            placeholder="粘贴授权码" maxLength={2048} required disabled={pending} />
          <Button type="submit" disabled={pending}>提交</Button>
        </>}
        <Button disabled={pending} onClick={() => {
          if (input.current) input.current.value = '';
          void command({ action: 'cancel', id: runningId });
        }}>取消登录</Button>
      </div>
    </form>}
  </section>;
}
