import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText, hasNews, installedAs, onlineMark } from '@polyforge/contract';
import type { ShareContentByKind, ShareHubStatus, ShareKind, ShareMark, ShareOrigin, ShareRow } from '@polyforge/contract';
import { dateMinute } from '../format.ts';
import { usePhone } from '../mobile-shell.ts';
import { useScopedRead } from '../after-outage.ts';
import { ListSearch } from '../CheckboxSelect.tsx';
import { BackIcon } from '../ui/icons.tsx';
import { Button, EmptyState, ErrorDetail, toast, useAction } from '../ui/index.ts';
import { InstallConfirmDialog, RenameInstallDialog, shareSearchIcon, WithdrawShareDialog } from './ShareDialogs.tsx';
import { isTakenError, readShareContent, shareKindLabels, shareRowKey, shareUsesSlug } from './shares.ts';
import type { SharesState } from './shares.ts';
import '../library/library.css';
import './shares.css';

export type ShareLocalItem = {
  id: string;
  name: string;
  origin?: ShareOrigin;
  shared?: ShareMark[];
};

function HubIssues({ hubs }: { hubs: readonly ShareHubStatus[] }) {
  return <div className="share-hub-issues" role="status">
    {hubs.map(hub => <p key={hub.hub}>
      {hub.old ? `AIHub ${hub.hub} 版本过低，暂不支持公开。` : `无法读取 AIHub ${hub.hub}：${hub.error}`}
    </p>)}
  </div>;
}

function shareInstallNotes(
  kind: ShareKind,
  shown: ShareRow | undefined,
  installedShown: ShareLocalItem | undefined,
  localTarget: ShareLocalItem | undefined,
  taken: boolean,
): { renamedText?: string; conflictText?: string } {
  const bySlug = shareUsesSlug(kind);
  const renamedText = installedShown && (bySlug ? installedShown.id !== shown!.item : installedShown.name !== shown!.name)
    ? bySlug
      ? `此主机已安装，调用名为 ${installedShown.id}。`
      : `此主机已安装为「${installedShown.name}」。`
    : undefined;
  const conflictText = shown && !localTarget && taken
    ? bySlug
      ? `此主机已有调用名「${shown.item}」，点击「安装」时需更换调用名。`
      : `此主机已有同名的「${shown.name}」，点击「安装」时需更换名称。`
    : undefined;
  return { renamedText, conflictText };
}

function ShareActionDialogs({
  kind,
  confirming,
  renaming,
  withdrawing,
  takenKeys,
  onInstall,
  onNeedRename,
  onWithdraw,
  onCloseConfirm,
  onCloseRename,
  onCloseWithdraw,
}: {
  kind: ShareKind;
  confirming?: { row: ShareRow; notice: string };
  renaming?: { row: ShareRow; notice?: string; error?: string };
  withdrawing?: ShareRow;
  takenKeys: ReadonlySet<string>;
  onInstall: (row: ShareRow, as?: string) => Promise<void>;
  onNeedRename: (next: { row: ShareRow; notice?: string; error?: string }) => void;
  onWithdraw: (row: ShareRow) => Promise<void>;
  onCloseConfirm: () => void;
  onCloseRename: () => void;
  onCloseWithdraw: () => void;
}) {
  return <>
    {confirming && <InstallConfirmDialog kind={kind} row={confirming.row} notice={confirming.notice}
      onInstall={async () => {
        try {
          await onInstall(confirming.row);
          return true;
        } catch (caught) {
          if (isTakenError(caught)) {
            onNeedRename({ row: confirming.row, notice: confirming.notice, error: errorText(caught) });
            return false;
          }
          throw caught;
        }
      }}
      onClose={onCloseConfirm} />}
    {renaming && <RenameInstallDialog kind={kind} row={renaming.row} taken={takenKeys}
      notice={renaming.notice} initialError={renaming.error}
      onInstall={as => onInstall(renaming.row, as)} onClose={onCloseRename} />}
    {withdrawing && <WithdrawShareDialog name={withdrawing.name} rows={[withdrawing]}
      onWithdraw={onWithdraw} onClose={onCloseWithdraw} />}
  </>;
}

function sharePageGuard(
  label: string,
  shares: SharesState,
  onOpenSettings: () => void,
): ReactNode | undefined {
  if (shares.loading && !shares.reply) {
    return <p className="agents-empty" role="status">正在读取 AIHub 公开的{label}…</p>;
  }
  if (shares.error && !shares.reply) {
    return <div className="agents-error">
      <ErrorDetail className="desktop-form-error">{shares.error}</ErrorDetail>
      <Button onClick={shares.reload}>重试</Button>
    </div>;
  }
  if (!shares.hubs.length) {
    return <EmptyState actions={<Button kind="primary" onClick={onOpenSettings}>去设置</Button>}>
      请先连接一个与队友共用的 AIHub。
    </EmptyState>;
  }
  return undefined;
}

function SharedList({
  kind,
  label,
  hubs,
  rows,
  inHub,
  filtered,
  localItems,
  shown,
  query,
  activeFilter,
  allRead,
  onQuery,
  onHubFilter,
  onSelect,
}: {
  kind: ShareKind;
  label: string;
  hubs: readonly ShareHubStatus[];
  rows: readonly ShareRow[];
  inHub: readonly ShareRow[];
  filtered: readonly ShareRow[];
  localItems: readonly ShareLocalItem[];
  shown?: ShareRow;
  query: string;
  activeFilter: string;
  allRead: boolean;
  onQuery: (value: string) => void;
  onHubFilter: (value: string) => void;
  onSelect: (key: string) => void;
}) {
  return <nav className="agents-list" aria-label={`AIHub 公开的${label}`}>
    <div className="list-toolbar">
      <ListSearch label={`搜索公开的${label}`} value={query} onChange={onQuery} icon={shareSearchIcon} />
      {hubs.length > 1 && <select className="pf-inline-select share-hub-filter" aria-label="按 AIHub 筛选"
        value={activeFilter} onChange={event => onHubFilter(event.target.value)}>
        <option value="all">全部 AIHub</option>
        {hubs.map(hub => <option key={hub.hub} value={hub.hub}>{hub.hub}</option>)}
      </select>}
    </div>
    {filtered.length > 0 ? <section aria-label="AIHub 公开列表">
      <h2>公开的{label}</h2>
      {filtered.map(row => {
        const key = shareRowKey(row);
        const installed = installedAs(kind, row, localItems);
        const news = installed && hasNews(kind, installed.origin, rows, installed.shared);
        const meta = `${row.user_name} · ${dateMinute(row.shared_at)} · ${row.version}${hubs.length > 1 ? ` · ${row.hub}` : ''}`;
        return <button key={key} type="button" className="pf-list-row" aria-pressed={row === shown}
          onClick={() => onSelect(key)}>
          <span className="agents-face" data-face={(row.name || '?')[0]} aria-hidden="true" />
          <span className="agents-row-name">
            <strong>{row.name}</strong>
            {row.mine && <span className="pf-tag" data-tone="green">我公开的</span>}
            {installed && <span className="pf-tag" data-tone="green">已安装</span>}
            {news && <span className="pf-tag" data-tone="blue">有更新</span>}
          </span>
          <small>{row.note}<span className="share-list-meta">{meta}</span></small>
        </button>;
      })}
    </section> : (inHub.length > 0 || allRead) && <p className="agents-empty">
      {inHub.length ? `没有匹配的公开${label}。` : `此 AIHub 暂无公开的${label}。`}
    </p>}
  </nav>;
}

function SharedDetail<K extends ShareKind>({
  shown,
  installedShown,
  localTarget,
  installing,
  waitingNotice,
  renamedText,
  conflictText,
  contentRead,
  renderContent,
  onBack,
  onGoLocal,
  onStartInstall,
  onWithdraw,
}: {
  shown: ShareRow;
  installedShown?: ShareLocalItem;
  localTarget?: ShareLocalItem;
  installing: ReturnType<typeof useAction>;
  waitingNotice: boolean;
  renamedText?: string;
  conflictText?: string;
  contentRead: { current?: { data?: { content: unknown }; failure?: string }; refresh: () => void };
  renderContent: (content: ShareContentByKind[K], row: ShareRow) => ReactNode;
  onBack: () => void;
  onGoLocal: (id: string) => void;
  onStartInstall: (row: ShareRow) => void;
  onWithdraw: (row: ShareRow) => void;
}) {
  return <section className="agents-detail pf-inline-scope" aria-label="AIHub 内容预览">
    <header className="agents-detail-head">
      <Button kind="icon" className="agents-back" data-back-action="" aria-label="返回列表" icon={<BackIcon />}
        onClick={onBack} />
      <span className="agents-face" data-face={(shown.name || '?')[0]} aria-hidden="true" />
      <div className="agents-who">
        <div className="agents-row-name">
          <h1>{shown.name}</h1>
          <span className="pf-tag">{shown.hub}</span>
          <span className="pf-tag">版本 {shown.version}</span>
          {shown.mine && <span className="pf-tag" data-tone="green">我公开的</span>}
          {installedShown && <span className="pf-tag" data-tone="green">已安装</span>}
        </div>
        <p className="agents-note">{shown.user_name}公开于 {dateMinute(shown.shared_at)}{shown.note ? ` · ${shown.note}` : ''}</p>
      </div>
      <div className="agents-actions">
        {localTarget ? <Button onClick={() => onGoLocal(localTarget.id)}>去此主机查看</Button>
          : <Button kind="primary" busy={installing.busy} disabled={waitingNotice} onClick={() => onStartInstall(shown)}>安装</Button>}
        {installedShown && <Button disabled>已安装</Button>}
        {shown.removable && <Button kind="danger-outline" onClick={() => onWithdraw(shown)}>取消公开</Button>}
      </div>
    </header>
    {installing.error && <ErrorDetail className="desktop-form-error" detail={installing.detail}>{installing.error}</ErrorDetail>}
    {renamedText && <p className="share-info-note">{renamedText}</p>}
    {conflictText && <p className="share-info-note">{conflictText}</p>}
    {contentRead.current?.failure ? <div className="agents-error">
      <ErrorDetail className="desktop-form-error">{contentRead.current.failure}</ErrorDetail>
      <Button size="small" onClick={contentRead.refresh}>重试</Button>
    </div> : !contentRead.current?.data ? <p className="agents-empty" role="status">正在读取内容…</p>
      : renderContent(contentRead.current.data.content as ShareContentByKind[K], shown)}
  </section>;
}

export function SharedPage<K extends ShareKind>({
  kind,
  shares,
  localItems,
  renderContent,
  installNotice,
  onInstalled,
  onGoLocal,
  onOpenSettings,
}: {
  kind: K;
  shares: SharesState;
  localItems: readonly ShareLocalItem[];
  renderContent: (content: ShareContentByKind[K], row: ShareRow) => ReactNode;
  installNotice?: (content: ShareContentByKind[K], row: ShareRow) => string | undefined;
  onInstalled: (id: string) => void;
  onGoLocal: (id: string) => void;
  onOpenSettings: () => void;
}) {
  const phone = usePhone();
  const label = shareKindLabels[kind];
  const [query, setQuery] = useState('');
  const [hubFilter, setHubFilter] = useState('all');
  const [selectedKey, setSelectedKey] = useState<string>();
  const [confirming, setConfirming] = useState<{ row: ShareRow; notice: string }>();
  const [renaming, setRenaming] = useState<{ row: ShareRow; notice?: string; error?: string }>();
  const [withdrawing, setWithdrawing] = useState<ShareRow>();
  const installing = useAction();

  const { hubs, rows, error, reload, act } = shares;
  const activeFilter = hubs.length > 1 && hubs.some(h => h.hub === hubFilter) ? hubFilter : 'all';
  const words = query.trim().toLowerCase();
  const inHub = rows.filter(row => activeFilter === 'all' || row.hub === activeFilter);
  const filtered = inHub.filter(row =>
    `${row.name}\n${row.note}\n${row.user_name}\n${row.item}`.toLowerCase().includes(words));
  const shown = filtered.find(row => shareRowKey(row) === selectedKey) ?? (phone ? undefined : filtered[0]);
  const shownKey = shown ? shareRowKey(shown) : undefined;

  useEffect(() => {
    if (selectedKey && !filtered.some(row => shareRowKey(row) === selectedKey)) {
      setSelectedKey(undefined);
    }
  }, [selectedKey, filtered]);

  const readContent = useCallback(
    (signal: AbortSignal) => {
      const target = shown!;
      return readShareContent({ kind, hub: target.hub, user: target.user_id, item: target.item }, signal);
    },
    [kind, shown?.hub, shown?.user_id, shown?.item, shown?.hash],
  );
  const contentRead = useScopedRead(shownKey ? `${shownKey}:${shown?.hash}` : undefined, Boolean(shown), readContent, errorText);

  const bySlug = shareUsesSlug(kind);
  const takenKeys = new Set(localItems.map(item => bySlug ? item.id : item.name));
  const isTaken = (row: ShareRow) => takenKeys.has(bySlug ? row.item : row.name);
  const publishedLocal = (row: ShareRow) =>
    localItems.find(item => item.id === row.item && onlineMark(kind, item.shared, item.id, [row]).length > 0);

  const contentData = contentRead.current?.data?.content as ShareContentByKind[K] | undefined;
  const shownNotice = shown && contentData ? installNotice?.(contentData, shown) : undefined;
  const waitingNotice = Boolean(installNotice && !contentData);

  async function doInstall(row: ShareRow, as?: string) {
    const { id } = await act({ action: 'install', kind, hub: row.hub, user: row.user_id, item: row.item, ...(as ? { as } : {}) });
    onInstalled(id);
  }

  function startInstall(row: ShareRow) {
    if (isTaken(row)) {
      setRenaming({ row, notice: shownNotice });
      return;
    }
    if (shownNotice) {
      setConfirming({ row, notice: shownNotice });
      return;
    }
    void installing.run(async () => {
      try {
        await doInstall(row);
        toast(`已安装「${row.name}」，可点击「去此主机查看」。`);
      } catch (caught) {
        if (isTakenError(caught)) {
          setRenaming({ row, notice: shownNotice, error: errorText(caught) });
          return;
        }
        throw caught;
      }
    });
  }

  const guarded = sharePageGuard(label, shares, onOpenSettings);
  if (guarded) return guarded;

  const hubIssues = hubs.filter(hub => hub.old || hub.error);
  const allRead = !hubIssues.some(hub => activeFilter === 'all' || hub.hub === activeFilter);
  const installedShown = shown ? installedAs(kind, shown, localItems) : undefined;
  const localTarget = installedShown ?? (shown ? publishedLocal(shown) : undefined);
  const { renamedText, conflictText } = shareInstallNotes(
    kind, shown, installedShown, localTarget, Boolean(shown && isTaken(shown)),
  );

  return <>
    {hubIssues.length > 0 && <HubIssues hubs={hubIssues} />}
    {error && <div className="agents-error">
      <ErrorDetail className="desktop-form-error">{error}</ErrorDetail>
      <Button size="small" onClick={reload}>重试</Button>
    </div>}
    <div className="agents-layout share-layout" data-detail={shown && selectedKey === shownKey ? '' : undefined}>
      <SharedList kind={kind} label={label} hubs={hubs} rows={rows} inHub={inHub} filtered={filtered}
        localItems={localItems} shown={shown} query={query} activeFilter={activeFilter} allRead={allRead}
        onQuery={setQuery} onHubFilter={setHubFilter} onSelect={setSelectedKey} />
      {shown && <SharedDetail shown={shown} installedShown={installedShown} localTarget={localTarget}
        installing={installing} waitingNotice={waitingNotice} renamedText={renamedText} conflictText={conflictText}
        contentRead={contentRead} renderContent={renderContent} onBack={() => setSelectedKey(undefined)}
        onGoLocal={onGoLocal} onStartInstall={startInstall} onWithdraw={setWithdrawing} />}
    </div>
    <ShareActionDialogs kind={kind} confirming={confirming} renaming={renaming} withdrawing={withdrawing}
      takenKeys={takenKeys} onInstall={doInstall} onNeedRename={setRenaming}
      onWithdraw={async row => { await act({ action: 'withdraw', kind, hub: row.hub, user: row.user_id, item: row.item }); }}
      onCloseConfirm={() => setConfirming(undefined)} onCloseRename={() => setRenaming(undefined)}
      onCloseWithdraw={() => setWithdrawing(undefined)} />
  </>;
}
