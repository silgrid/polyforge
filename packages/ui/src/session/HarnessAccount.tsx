import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { usePoll } from '@polyforge/ui/kit/browser';
import { errorText, firstAccount, gatewayAccount, harnessFacts } from '@polyforge/contract';
import type { AccountAction, AccountEntry, Harness, HarnessAccounts, SignInAction, SignInStatus } from '@polyforge/contract';
import { readAccounts, readSignIn, updateSignIn } from './account-client.ts';
import { QuotaAge, QuotaIntervalRow, QuotaMeters, useHarnessQuota } from './HarnessQuota.tsx';
import { AddRow, Button, ConfirmActionDialog, Empty, GroupField, Icon, InlineAdd, RailMenu, RowForm, SettingBlock, StatusBadge, useConfirmAction } from '@polyforge/ui/kit/components';
import type { RailMenuItem } from '@polyforge/ui/kit/components';
import { usePhone } from '../kit/mobile-shell.ts';
import type { ConnectionUse } from '../kit/settings/connection-types.ts';
import { connectionLost } from '@polyforge/ui/kit/browser';
import { useReadAgain } from '@polyforge/ui/kit/browser';

const stateLabels = { running: '等待你完成授权', done: '登录流程已结束', failed: '登录未完成', cancelled: '登录已取消' };
const accountLabels = { 'signed-in': '已登录', 'signed-out': '未登录', unavailable: '不可用', unknown: '状态未知' };

const switched = '正在跑的这一轮用原来的账号跑完，各会话从下一条消息起用新账号。';
// Antigravity does not say what a session still runs: the switch does not wait for it.
const agySwitched = `${switched}换的时候，会话开着的开发服务器会停掉。`;
const nameCheck = (value: string) => value ? undefined : '请输入名字。';
const MoreIcon = () => <Icon name="more" />;

// Each said once on this device: what a switch to the gateway, or between Antigravity's accounts, may send there.
const gatewayWarned = 'polyforge.gateway-warned';
const agyWarned = 'polyforge.agy-account-warned';
function warned(key: string) {
  try { return globalThis.localStorage?.getItem(key) === '1'; } catch { return false; }
}
function setWarned(key: string) {
  try { globalThis.localStorage?.setItem(key, '1'); } catch { /* storage denied: said again next time */ }
}

/** Stands for the account until the host answered. */
const unread: { id: string } & Partial<AccountEntry> = { id: firstAccount };

/**
 * A harness's accounts on the host, the blocks that open the Harness page's 授权 section: each one's state, its sign-in
 * and its quota (HarnessQuota.tsx). The host says what to do next in a sign-in: the page to open, a code to type there,
 * a code to paste back. The panel stays mounted while the page shows another harness, so a sign-in in progress goes on
 * (unmounting cancels it). `active`: the accounts are read while it is shown, and again at each new `revision` (the
 * page's 「刷新」). 「开始登录」 is the block's one primary while signed out; signed in, 「重新登录」 is secondary, and in a sign-in
 * under way 「提交」 leads.
 *
 * Where the harness keeps several (`several` of harnessFacts), the account alone reads as any other harness's; with a
 * second one or a gateway each is a row by its name, the one in use marked, 「启用」 on the others, the rest in its 「⋯」;
 * the interval of them all is then a card of its own under theirs.
 * `connections` renders the harness's gateway and what adds one, with how the gateway stands among the accounts;
 * Antigravity has none, and what adds an account stands here.
 */
export function HarnessAccount({ harness, connected, device, active, onAuthenticated, revision: pageRevision = 0, connections }: {
  harness: Harness;
  connected: boolean;
  /** The page is a paired phone's: an account only the owner may touch is neither read nor changed. */
  device: boolean;
  active: boolean;
  onAuthenticated?: () => void;
  revision?: number;
  connections?: (use?: ConnectionUse, add?: ReactNode) => ReactNode;
}) {
  const { displayName: name, account: facts } = harnessFacts[harness];
  const { signOut, ownerOnly, several } = facts || { signOut: false, ownerOnly: false, several: false };
  const agy = harness === 'antigravity';
  const enabled = connected && !(ownerOnly && device);
  const [listed, setListed] = useState<HarnessAccounts>();
  const [revision, refresh] = useState(0);
  const [session, setSession] = useState<SignInStatus>();
  // Whose sign-in `session` is, whose command failed and whose name is being changed; `switchedTo`: the one just taken into use.
  const [signing, setSigning] = useState(firstAccount);
  const [failed, setFailed] = useState({ on: '', message: '' });
  const [renaming, setRenaming] = useState('');
  const [switchedTo, setSwitchedTo] = useState('');
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [accountError, setAccountError] = useState('');
  const [pollError, setPollError] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const sessionRef = useRef<typeof session>(undefined);
  const reportedLogin = useRef<string>(undefined);
  const busy = useRef(false);
  const alive = useRef(false);
  const phone = usePhone();
  // As 「添加连接」 beside it adds its own.
  const Add = phone ? InlineAdd : AddRow;
  const removing = useConfirmAction<string>();
  /** The account, or the gateway, a first switch would go to. */
  const warning = useConfirmAction<string>();
  const signedInIds = (listed?.accounts ?? []).filter(({ state }) => state === 'signed-in').map(({ id }) => id);
  const quota = useHarnessQuota(harness, enabled && active && signedInIds.length > 0, `${revision}/${pageRevision}`, signedInIds);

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
    void readAccounts(harness, controller.signal).then(next => {
      if (!controller.signal.aborted) setListed(next);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) return lost();
      setListed(undefined);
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

  /** Asks the host and shows its answer; rejects with its refusal. */
  async function send(action: SignInAction | AccountAction) {
    busy.current = true;
    setPending(true);
    setFailed({ on: '', message: '' });
    if (action.action !== 'sign-out') setPollError(false);
    if (action.action === 'start') {
      sessionRef.current = undefined;
      setSession(undefined);
      setSubmitted(false);
      setSigning(action.account ?? firstAccount);
    }
    if (action.action === 'input') setSubmitted(true);
    try {
      const status = await updateSignIn(harness, action);
      if (!alive.current) {
        if ('id' in status && status.state === 'running') void updateSignIn(harness, { action: 'cancel', id: status.id }).catch(() => {});
      } else if ('id' in status) accept(status);
      else {
        setListed(status);
        refresh(current => current + 1);
        if (action.action === 'sign-out') quota.forget();
        if (action.action === 'enable') setSwitchedTo(action.account);
        if (action.action === 'sign-out' || action.action === 'enable') onAuthenticated?.();
      }
      return status;
    } finally {
      busy.current = false;
      if (alive.current) setPending(false);
    }
  }

  /** `on`: the account whose row says why it was refused. */
  async function command(action: SignInAction | AccountAction, on = signing) {
    if (!enabled || busy.current) return;
    try { await send(action); } catch (error) {
      // The host's refusal says why; a request that never got an answer leaves the input's fate unknown.
      if (!alive.current) return;
      setFailed({ on, message: action.action === 'input' && error instanceof TypeError ? '无法确认输入是否送达，请刷新。' : errorText(error) });
      // Refused, the list here can be out of date: another page may have changed it.
      refresh(current => current + 1);
    }
  }
  // A harness with one account takes no account in its actions.
  const of = (id: string) => id === firstAccount ? {} : { account: id };
  const signInTo = (id: string) => command({ action: 'start', ...of(id) }, id);
  const warnedKey = agy ? agyWarned : gatewayWarned;
  const enable = (id: string) => (agy || id === gatewayAccount) && !warned(warnedKey) ? warning.ask(id)
    : void command({ action: 'enable', account: id }, id);

  async function add(accountName: string) {
    const { accounts } = await send({ action: 'add', name: accountName }) as HarnessAccounts;
    if (alive.current) void signInTo(accounts.at(-1)!.id);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const field = input.current;
    if (!field || !runningId || busy.current) return;
    const value = field.value.trim();
    field.value = '';
    if (value) void command({ action: 'input', id: runningId, input: value });
  }

  const { accounts = [], gateway } = listed ?? {};
  const rows = accounts.length ? accounts : [unread];
  /** Each account a row by its name; else the one there is, as a harness with one shows it. */
  const many = rows.length > 1 || gateway !== undefined;
  const locked = pending || Boolean(runningId);
  const progress = pending && !session ? '正在启动原生登录…' : runningId && submitted ? '已提交输入，正在等待 CLI 确认。' :
    runningId && !session?.link ? '正在等待官方授权链接…' : session ? stateLabels[session.state] : '';
  const refreshQuota = quota.quota?.supported && <Button kind="icon" icon={<Icon name="refresh" />} aria-label={`刷新 ${name} 额度`} title="刷新额度"
    busy={quota.pending} onClick={() => void quota.refresh()} />;
  const quotaError = quota.error && <p className="pf-settings-error" role="alert">{quota.error}</p>;
  const interval = (action?: ReactNode) => quota.quota?.supported && <QuotaIntervalRow quota={quota.quota} onInterval={quota.choose} action={action} />;
  const using = <StatusBadge label="使用中" tone="blue" />;
  const nameOf = (id?: string) => id === gatewayAccount ? gateway?.name : rows.find(row => row.id === id)?.name;
  const enableButton = (id: string) => <Button size={id === gatewayAccount ? 'small' : 'regular'} disabled={pending} onClick={() => enable(id)}
    aria-label={`启用 ${nameOf(id)}`}>启用</Button>;
  /** What a row says under itself: that sessions change over with their next message, or why it was refused. */
  const said = (id: string, inUse?: boolean) => <>
    {inUse && switchedTo === id && <p className="pf-settings-muted" role="status">{agy ? agySwitched : switched}</p>}
    {failed.on === id && <p className="pf-settings-error" role="alert">{failed.message}</p>}
  </>;

  function block(account: typeof unread) {
    const { id, state, inUse, can = [] } = account;
    const signedIn = state === 'signed-in';
    const keyed = signedIn && account.credential !== undefined && account.credential !== 'login';
    const status = !enabled ? '暂未接入' : accountError ? '无法读取' : !state ? '正在读取…' : keyed ? '使用密钥' : accountLabels[state];
    const usable = enabled && state !== undefined && state !== 'unavailable';
    const title = many ? account.name! : `${name} 登录`;
    const about = `官方 ${name} CLI${ownerOnly ? ' · 仅本机可操作' : ''}${account.detail ? ` · ${account.detail}` : ''}`;
    const figures = quota.quota?.accounts[id];
    /** The harness has no figures for this account, whose kind of login may be why. */
    const without = quota.quota !== undefined && (!quota.quota.supported || figures?.status === 'unavailable');
    // A key has a balance or nothing: windows kept from a subscription used before are not its own.
    const bare = keyed && !figures?.meters.some(({ type }) => type === 'balance');
    const compact = enabled && signedIn && !bare;
    const own = signing === id;
    const running = own && runningId;
    const items: RailMenuItem[] = [
      { label: '改名', run: () => setRenaming(id) },
      ...(signedIn ? [{ label: '重新登录', disabled: locked, run: () => void signInTo(id) }] : []),
      ...(can.includes('sign-out') ? [{ label: '退出登录', disabled: locked, run: () => void command({ action: 'sign-out', ...of(id) }, id) }] : []),
      ...(can.includes('remove') ? [{ label: '移除', disabled: locked, danger: true, run: () => removing.ask(id) }] : []),
    ];
    return <section key={id} className="pf-set-block pf-settings-account" data-quota={compact && !many || undefined} data-row={many || undefined} data-in-use={many && inUse || undefined} aria-label={title}>
      <div className="pf-settings-harness-line">
        <div className="pf-settings-grow">
          <div className="pf-settings-harness-connection-name"><span className="pf-account-name">
            <strong title={many || (compact && !without) ? about : undefined}>{title}</strong>
            {many && account.organization && <small title={account.organization}>· {account.organization}</small>}</span>
            {many && inUse && using}
            <span role="status"><StatusBadge label={status} tone={signedIn && !keyed ? 'green' : undefined} /></span>
            {compact && <QuotaAge quota={quota.quota} id={id} />}
            {bare && <small>没有订阅额度</small>}
          </div>
          {(many ? compact && without : !compact || without) && <p className="pf-settings-muted">{about}</p>}
        </div>
        <div className="pf-settings-actions">
          {!many && <>
            {compact && refreshQuota}
            {signOut && signedIn && (!several || can.includes('sign-out')) && !running && <Button icon={<Icon name="key" />} disabled={!usable || pending}
              onClick={() => void command({ action: 'sign-out' }, id)}>退出登录</Button>}
          </>}
          {many && can.includes('enable') && enableButton(id)}
          {!(many && signedIn) && <Button icon={<Icon name="key" />} kind={signedIn || running || (many && !inUse) ? undefined : 'primary'}
            disabled={!usable || locked} {...(compact && { 'aria-label': '重新登录', title: '重新登录', className: 'pf-quota-login' })}
            onClick={() => void signInTo(id)}>{compact ? <span>重新登录</span> : signedIn && !keyed ? '重新登录' : '开始登录'}</Button>}
          {many && <RailMenu button icon={MoreIcon} label={`${title} 更多操作`} items={items} />}
        </div>
      </div>
      {renaming === id && <RowForm label={`改名 ${title}`} submit="保存" values={{ name: title }} onClose={() => setRenaming('')}
        onSave={async draft => { await send({ action: 'rename', account: id, name: draft.name }); setRenaming(''); }}>
        <GroupField name="name" label="名字" layout="bare" maxLength={60} validate={nameCheck} />
      </RowForm>}
      {compact && !many && quotaError}
      {compact && !without && <QuotaMeters account={figures} />}
      {compact && !many && interval()}
      {!enabled && <Empty>{ownerOnly ? `请在主机电脑上操作 ${name} 登录` : `当前入口暂未接入 ${name} 登录`}</Empty>}
      {account.reason && <Empty>{account.reason}</Empty>}
      {own && progress && <p className="pf-settings-muted" role="status">{progress}</p>}
      {accountError && <p className="pf-settings-error" role="alert">{accountError}</p>}
      {said(id, inUse)}
      {own && pollError && <p className="pf-settings-error" role="status">无法读取登录进度，正在重试。</p>}
      {own && !submitted && session?.message && <pre className="pf-settings-panel pf-settings-terminal" aria-label={`${name} 登录步骤`}>
        {session.message}
        {session.link && <>{'\n'}<a href={session.link} target="_blank" rel="noreferrer noopener">{session.link}</a></>}
        {session.code && <>{'\n设备码：'}<output className="pf-settings-account-code" aria-label="设备码">{session.code}</output></>}
      </pre>}
      {running && signInForm(running)}
    </section>;
  }

  function signInForm(id: string) {
    const canInput = !submitted && Boolean(session?.input);
    return <form className="pf-settings-account-form" onSubmit={submit}>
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
          void command({ action: 'cancel', id });
        }}>取消登录</Button>
      </div>
    </form>;
  }

  const gatewayUse: ConnectionUse | undefined = gateway && {
    badge: gateway.inUse && using,
    action: gateway.can.includes('enable') && enableButton(gatewayAccount),
    note: <>{!gateway.inUse && !gateway.can.includes('enable') && <p className="pf-settings-muted">密钥还没存好，重新填写后才能启用。</p>}
      {said(gatewayAccount, gateway.inUse)}</>,
  };
  const adding = several && listed && <Add label="添加账号" values={{ name: '' }} disabled={!enabled || locked} onSave={draft => add(draft.name)}>
    <GroupField name="name" label="名字" placeholder="例如 工作账号" layout={phone ? undefined : 'bare'} maxLength={60} validate={nameCheck} />
  </Add>;
  const apart = many && signedInIds.length > 0 && quota.quota?.supported;
  return <>
    <div className={apart ? 'pf-set-group pf-set-card' : undefined}>
    {rows.map(block)}
    {gateway?.manual && <section className="pf-set-block pf-settings-account" data-row data-in-use={gateway.inUse} aria-label={gateway.name}>
      <div className="pf-settings-harness-line">
        <div className="pf-settings-grow">
          <div className="pf-settings-harness-connection-name"><strong>{gateway.name}</strong>{gatewayUse?.badge}</div>
          <p className="pf-settings-muted">手工写在 {name} 设置文件或主机环境变量里的登录</p>
        </div>
        <div className="pf-settings-actions">{gatewayUse?.action}</div>
      </div>
      {gatewayUse?.note}
    </section>}
    {!agy ? connections?.(gatewayUse, adding) : adding && (phone ? <SettingBlock>{adding}</SettingBlock> : <div className="pf-add-bar">{adding}</div>)}
    </div>
    {apart && <div className="pf-set-card pf-set-block pf-settings-account pf-quota-shared">{interval(refreshQuota)}{quotaError}</div>}
    <ConfirmActionDialog action={removing} title={`移除「${nameOf(removing.subject)}」？`} confirmLabel="移除" points={['只从列表里摘掉，不退出登录，也不删数据。', '想再用它，要重新添加并登录。']}
      onConfirm={id => send({ action: 'remove', account: id })} />
    <ConfirmActionDialog action={warning} title={`改用「${nameOf(warning.subject)}」？`} confirmLabel="启用" danger={false}
      points={[agy ? '已有的对话会发给这个账号。' : `以前的对话、代码和项目记忆可能会发给${gateway?.manual ? '它连的服务' : '这个网关'}。`]}
      onConfirm={async id => { await send({ action: 'enable', account: id }); setWarned(warnedKey); }} />
  </>;
}
