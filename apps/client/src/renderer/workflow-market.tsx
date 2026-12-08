import { useEffect, useState } from 'react';
import { errorText } from '../shared/contract.ts';
import { useAfterOutage } from './after-outage.ts';
import { connectionLost, writeRefused } from './host-login.ts';
import { Button, ConfirmActionDialog, Dialog, EmptyState, ErrorDetail, Field, toast, useClosed, useConfirmAction } from './ui/index.ts';
import { copyFromMarket, hubName, marketCopyPreviewOf, readMarket, readMarketCopy, setHubMarket, stalePreview } from './workflow-client.ts';
import type { Market, MarketCopyPreview, MarketHub, MarketPublicRow } from './workflow-client.ts';
import { looserText } from './workflow-install.tsx';
import { reviewChecklist } from './workflow-model.ts';
import { DiffView } from './workflow-parts.tsx';

/** The lane name rule of the host and the authoring skill (WFS §0). */
const laneName = /^[a-z][a-z0-9-]{0,39}$/;
/** The public market's tab key: no profile name holds a colon. */
const publicTab = ':market';

/**
 * 工作流市场: every lane of the AIHubs the workspace maps — viewed in the page's detail, installed for every project —
 * and of the public AIHub's market (the host's setting, 设置 › AIHub), viewed and copied into a mapped AIHub after its
 * review. An http market is marked 未加密连接. Each mapped AIHub's own market says whether it is open; its admin switches
 * it. A phone reads only.
 */
export function WorkflowMarket({ workspace, readOnly, onClose, onView, onInstall, onChanged }: {
  workspace: string; readOnly: boolean; onClose: () => void;
  /** a mapped AIHub's lane opened in the page's detail */
  onView: (profile: string, name: string) => void;
  /** a mapped AIHub's lane installed (the page's install dialog) */
  onInstall: (profile: string, name: string, version: number) => void;
  onChanged: () => void;
}) {
  const [read, setRead] = useState<{ value?: Market; error?: string }>({});
  const [revision, setRevision] = useState(0);
  const [tab, setTab] = useState<string>();
  const [copying, setCopying] = useState<MarketPublicRow>();
  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const outage = useAfterOutage();
  useEffect(() => {
    const controller = new AbortController();
    readMarket(workspace, controller.signal).then(value => { if (!controller.signal.aborted) setRead({ value }); }, error => {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) outage.lost();
      else setRead({ error: errorText(error) });
    });
    return () => controller.abort();
  }, [workspace, revision, outage.again]);
  const market = read.value;
  const pub = market?.public;
  const tabs = [...(market?.hubs ?? []).map(hub => ({ key: hub.profile, label: hubName(hub) })),
    ...pub?.url && !pub.sameAs ? [{ key: publicTab, label: '公开 AIHub' }] : []];
  const active = tabs.find(item => item.key === tab)?.key ?? tabs[0]?.key;
  const hub = market?.hubs.find(row => row.profile === active);
  const installTargets = market?.hubs.filter(row => row.registry === 'ok') ?? [];
  return <Dialog title="工作流市场" size="large" className="wf-market" onClose={onClose} footer={<Button onClick={onClose}>关闭</Button>}>
    {read.error ? <EmptyState tone="alert" actions={<Button onClick={() => setRevision(value => value + 1)}>重试</Button>}>无法读取工作流市场：{read.error}</EmptyState>
      : !market ? <p className="wf-muted" role="status">正在读取工作流市场…</p> : <>
        <div className="wf-market-tabs" role="tablist" aria-label="来源">
          {tabs.map(item => <button key={item.key} type="button" role="tab" aria-selected={item.key === active} className="wf-market-tab"
            onClick={() => setTab(item.key)}>{item.label}</button>)}
        </div>
        {pub?.url && pub.sameAs && <p className="wf-muted" role="note">公开的 AIHub 就是这个工作空间映射的 AIHub {pub.sameAs}，它的工作流都在那一页。</p>}
        {!pub?.url && <p className="wf-muted" role="note">公开的 AIHub 已在设置里关闭。</p>}
        {hub ? <HubPane hub={hub} readOnly={readOnly} workspace={workspace} onSwitched={() => setRevision(value => value + 1)} onView={name => onView(hub.profile, name)} onInstall={(name, version) => onInstall(hub.profile, name, version)} />
          : active === publicTab && pub?.url ? <section aria-label="公开 AIHub" className="wf-market-pane">
            <p className="wf-muted"><code>{pub.url}</code>{!pub.encrypted && <small className="wf-badge" data-tone="red">未加密连接</small>}</p>
            {!pub.encrypted && <p className="wf-error" role="note">这个地址用 http，市场的内容在网络上不加密，可能被中途篡改：安装前请逐项核对内容哈希和每个脚本。</p>}
            {pub.state !== 'ok' ? <p className="wf-muted" role="note">{pub.issue}</p>
              : pub.rows.length ? <ul className="wf-market-rows">{pub.rows.map(row => <li key={row.name} data-market={row.name}>
                <span className="wf-row-text"><strong>{row.name}</strong><small>v{row.version || row.latest} · {row.publisher || '-'}</small>
                  {row.unavailable && <small className="wf-error">{row.unavailable}</small>}</span>
                <span className="wf-row-meta">
                  {row.official && <small className="wf-badge" data-tone="blue">官方</small>}
                  {row.newer > 0 && <small className="wf-badge" data-tone="amber">有新版本 v{row.newer}</small>}
                  {row.copies.map(copy => <small key={copy.profile} className="wf-badge" data-tone="green">
                  {copy.installed ? `已安装到 ${hubOf(market, copy.profile)}${copy.name !== row.name ? `（${copy.name}）` : ''}` : `已复制到 ${hubOf(market, copy.profile)}`}</small>)}</span>
                <Button size="small" disabled={!installTargets.length || row.version === 0}
                  title={row.unavailable ?? (installTargets.length ? undefined : '这个工作空间没有能装工作流的 AIHub。')}
                  onClick={() => setCopying(row)}>{readOnly ? '查看' : '查看并安装…'}</Button>
              </li>)}</ul> : <p className="wf-muted">这个市场还没有工作流</p>}
          </section> : !tabs.length ? <p className="wf-muted">这个工作空间没有映射 AIHub。</p> : null}
      </>}
    {copying && pub?.url && <MarketCopy workspace={workspace} url={pub.url} row={copying} hubs={installTargets} readOnly={readOnly}
      onClose={() => setCopying(undefined)} onDone={() => { setCopying(undefined); setRevision(value => value + 1); onChanged(); }} />}
  </Dialog>;
}

const hubOf = (market: Market, profile: string) => {
  const hub = market.hubs.find(row => row.profile === profile);
  return hub ? hubName(hub) : `AIHub ${profile}`;
};

/** One mapped AIHub's lanes: installed or not, each viewed in the page or installed for every project. */
function HubPane({ hub, readOnly, workspace, onSwitched, onView, onInstall }: {
  hub: MarketHub; readOnly: boolean; workspace: string; onSwitched: () => void; onView: (name: string) => void; onInstall: (name: string, version: number) => void;
}) {
  if (hub.registry !== 'ok') return <p className="wf-muted" role="note">{hub.issue}</p>;
  return <section aria-label={hubName(hub)} className="wf-market-pane">
    {hub.market !== null && <MarketSwitch hub={hub} open={hub.market} readOnly={readOnly} workspace={workspace} onSwitched={onSwitched} />}
    {hub.rows.length ? <ul className="wf-market-rows">{hub.rows.map(row => <li key={row.name} data-market={row.name}>
      <span className="wf-row-text"><strong>{row.name}</strong><small>v{row.latest} · {row.publisher || row.publisherId}</small></span>
      <span className="wf-row-meta">
        {row.installed !== null && <small className="wf-badge" data-tone="green">已安装 v{row.installed}</small>}
        {row.installed !== null && row.latest > row.installed && <small className="wf-badge" data-tone="amber">有新版本 v{row.latest}</small>}
      </span>
      <Button size="small" onClick={() => onView(row.name)}>查看</Button>
      {!readOnly && <Button size="small" kind="primary" disabled={!hub.canInstall || row.installed === row.latest}
        title={!hub.canInstall ? '安装工作流要 AIHub 管理员或项目维护者。' : undefined}
        onClick={() => onInstall(row.name, row.latest)}>{row.installed === row.latest ? '已安装' : row.installed !== null ? '升级…' : '安装…'}</Button>}
    </li>)}</ul> : <p className="wf-muted">这个 AIHub 还没有工作流</p>}
  </section>;
}

/**
 * A mapped AIHub's own market: open, anyone who reaches that AIHub reads its active lanes without a key, so opening asks
 * first; closing does not. Only its admin gets the switch, and not on a phone; AIHub checks the key again.
 */
function MarketSwitch({ hub, open, readOnly, workspace, onSwitched }: {
  hub: MarketHub; open: boolean; readOnly: boolean; workspace: string; onSwitched: () => void;
}) {
  const name = hubName(hub);
  const opening = useConfirmAction();
  const [closing, setClosing] = useState(false);
  async function close() {
    setClosing(true);
    try {
      await setHubMarket(workspace, hub.profile, false);
      toast(`已关闭 ${name} 的工作流市场`);
      onSwitched();
    } catch (error) {
      toast(`没有关闭 ${name} 的工作流市场：${errorText(error)}`, { tone: 'error', durationMs: 8000 });
    } finally {
      setClosing(false);
    }
  }
  const switchable = hub.admin && !readOnly;
  return <div className="wf-market-switch" role="group" aria-label={`${name} 的工作流市场`}>
    <span>工作流市场：{open ? '已开放' : '已关闭'}</span>
    {switchable ? <input type="checkbox" role="switch" aria-label={`开放 ${name} 的工作流市场`} checked={open} disabled={closing || opening.busy}
      onChange={event => { if (event.target.checked) opening.ask(true); else void close(); }} />
      : !hub.admin && <small className="wf-muted">开关需 admin</small>}
    <ConfirmActionDialog action={opening} title={`开放 ${name} 的工作流市场？`} confirmLabel="开放"
      points={['任何能访问这个 AIHub 的人都能匿名读取它所有在用的工作流。', '之后随时可以关闭。']}
      onConfirm={async () => { await setHubMarket(workspace, hub.profile, true); onSwitched(); }} result={`已开放 ${name} 的工作流市场`} />
  </div>;
}

/**
 * 从公开 AIHub 安装: the market lane copied into a mapped AIHub as a new lane (its name, or another the person gives),
 * installed for every project of it. The host reads the version, checks its archive against its content hash and
 * judges it here; the content hash, every script and every high-risk key are confirmed one by one before anything is
 * written — unless the copy's content hash is in this host's official set (its release reviewed it): then a summary.
 */
function MarketCopy({ workspace, url, row, hubs, readOnly, onClose, onDone }: {
  workspace: string; url: string; row: MarketPublicRow; hubs: readonly MarketHub[]; readOnly: boolean; onClose: () => void; onDone: () => void;
}) {
  const closed = useClosed();
  const [profile, setProfile] = useState(hubs.find(hub => hub.canInstall)?.profile ?? hubs[0]?.profile ?? '');
  const [typed, setTyped] = useState(row.name);
  const [as, setAs] = useState(row.name);
  const [preview, setPreview] = useState<{ key: string; value?: MarketCopyPreview; error?: string }>();
  const [confirmed, setConfirmed] = useState<ReadonlySet<string>>(new Set());
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string; stale?: true }>({});
  const key = `${profile}\0${as}`;
  const outage = useAfterOutage();
  useEffect(() => {
    if (!profile) return;
    const controller = new AbortController();
    setPreview({ key });
    setConfirmed(new Set());
    readMarketCopy({ workspace, profile, url, name: row.name, version: row.version, as }, controller.signal)
      .then(value => { if (!controller.signal.aborted) setPreview({ key, value }); }, error => {
        if (controller.signal.aborted) return;
        if (connectionLost(error)) outage.lost();
        else setPreview({ key, error: errorText(error) });
      });
    return () => controller.abort();
  }, [key, outage.again]); // eslint-disable-line react-hooks/exhaustive-deps
  const current = preview?.key === key ? preview.value : undefined;
  const hub = hubs.find(item => item.profile === profile);
  const items = current && !current.official ? [{ id: `hash:${current.contentHash}`, kind: 'hash' as const, title: current.contentHash,
    detail: `${current.source.name}@v${current.source.version} 的内容哈希，复制后记为来源 ${current.source.derivedFrom}` }, ...reviewChecklist(current.review)] : [];
  const ready = Boolean(current?.ok) && !readOnly && Boolean(hub?.canInstall) && items.every(item => confirmed.has(item.id)) && !state.sending;
  async function copy() {
    if (!current) return;
    setState({ sending: true });
    try {
      const done = await copyFromMarket(workspace, current);
      toast(`已安装 ${done.name} v${done.version}，${hub ? hubName(hub) : profile} 的所有项目都可以选它`);
      if (!closed.current) onDone();
    } catch (error) {
      const fresh = stalePreview(error);
      if (!closed.current && fresh) {
        setPreview({ key, value: marketCopyPreviewOf(fresh) });
        setConfirmed(new Set());
        setState({ stale: true });
        return;
      }
      const words = writeRefused(error) ? `没有安装 ${row.name}：${error.message}` : `无法确认 ${row.name} 是否已安装，请刷新核对：${errorText(error)}`;
      if (closed.current) toast(words, { tone: 'error' });
      else setState({ error: words });
    }
  }
  return <Dialog title={`从公开 AIHub 安装 ${row.name}`} size="large" className="wf-publish wf-market-copy" onClose={onClose} footer={<>
    <Button onClick={onClose}>取消</Button>
    {!readOnly && <Button kind="primary" disabled={!ready} onClick={() => void copy()}>{state.sending ? '正在安装…' : '复制并安装'}</Button>}
  </>}>
    <p className="wf-muted">把公开 AIHub 上的 <code>{row.name}</code> v{row.version} 复制到你的 AIHub，作为一个新的工作流安装给所有项目；之后跑工单不再依赖公开 AIHub。</p>
    {hubs.length > 1 && <Field label="安装到"><select aria-label="安装到" value={profile} disabled={Boolean(state.sending)}
      onChange={event => setProfile(event.target.value)}>{hubs.map(item => <option key={item.profile} value={item.profile}>{hubName(item)}</option>)}</select></Field>}
    {hub && !hub.canInstall && !readOnly && <p className="wf-error" role="note">安装工作流要 {hubName(hub)} 的管理员或项目维护者。</p>}
    <Field label="名字"><input aria-label="名字" value={typed} spellCheck={false} autoComplete="off" disabled={Boolean(state.sending) || readOnly}
      onChange={event => setTyped(event.target.value.trim())} onBlur={() => { if (laneName.test(typed)) setAs(typed); }}
      onKeyDown={event => { if (event.key === 'Enter' && laneName.test(typed)) setAs(typed); }} /></Field>
    {preview?.key === key && preview.error ? <ErrorDetail>{`无法读取市场里的 ${row.name}：${preview.error}`}</ErrorDetail>
      : !current ? <p className="wf-muted" role="status">正在读取并校验 {row.name}…</p> : <>
        {!current.encrypted && !current.official && <p className="wf-error" role="note"><small className="wf-badge" data-tone="red">未加密连接</small> 内容经 http 传来，请逐项核对内容哈希和每个脚本。</p>}
        {state.stale && <p className="wf-error" role="alert">市场里的版本在审阅期间变了，下面是新的预览，请重新审阅。</p>}
        {current.blockers.map(item => <p key={item} className="wf-error" role="alert">不能安装：{item}</p>)}
        {current.looser.length > 0 && <section className="wf-publish-section" aria-label="放宽项">
          <p className="wf-error">它有比默认宽松的步骤权限：</p>
          <ul>{current.looser.map(item => <li key={`${item.step}:${item.key}`}>{looserText(item)}</li>)}</ul>
        </section>}
        {current.official ? <section aria-label="官方工作流" className="wf-publish-section">
          <h3><small className="wf-badge" data-tone="blue">官方</small> 不必逐项确认</h3>
          <p className="wf-muted">内容哈希 <code>{current.contentHash}</code> 在本主机发布 {current.official.release || ''} 随附的官方工作流清单里，它的脚本和高风险项已随发布审阅。</p>
          {current.review.length > 0 && <p className="wf-muted">含 {current.review.length} 个脚本或高风险项，可在下面的全部文件里查看。</p>}
        </section> : <section aria-label="需要逐项确认" className="wf-publish-section">
          <h3>需要逐项确认（{items.length}）</h3>
          <ul className="wf-review-items">{items.map(item => <li key={item.id} data-kind={item.kind}>
            <label><input type="checkbox" checked={confirmed.has(item.id)} disabled={Boolean(state.sending) || readOnly} aria-label={`已审阅 ${item.title}`}
              onChange={event => setConfirmed(previous => {
                const next = new Set(previous);
                if (event.target.checked) next.add(item.id); else next.delete(item.id);
                return next;
              })} />
              <span><strong>{item.kind === 'hash' ? '内容哈希 ' : item.kind === 'script' ? '脚本 ' : '高风险 '}{item.title}</strong><small>{item.detail}</small></span></label>
            {'content' in item && item.content !== undefined && <pre className="wf-script">{item.content}</pre>}
          </li>)}</ul>
        </section>}
        <section aria-label="全部文件" className="wf-publish-section"><h3>全部文件</h3><DiffView files={current.diff} label="市场工作流内容" /></section>
      </>}
    {state.error && <ErrorDetail detail={state.detail}>{state.error}</ErrorDetail>}
  </Dialog>;
}
