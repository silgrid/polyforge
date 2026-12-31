import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText, hasNews, installedAs, onlineMark } from '@polyforge/contract';
import type { ShareContentByKind, ShareKind, ShareMark, ShareOrigin, ShareRow } from '@polyforge/contract';
import { dateMinute } from '../format.ts';
import { usePhone } from '../mobile-shell.ts';
import { useScopedRead } from '../after-outage.ts';
import { ListSearch } from '../CheckboxSelect.tsx';
import { BackIcon } from '../ui/icons.tsx';
import { Button, EmptyState, ErrorDetail, toast, useAction } from '../ui/index.ts';
import { RenameInstallDialog, WithdrawShareDialog } from './ShareDialogs.tsx';
import { isTakenError, readShareContent, shareKindLabels, shareRowKey } from './shares.ts';
import type { SharesState } from './shares.ts';
import './shares.css';

export type ShareLocalItem = {
  id: string;
  name: string;
  origin?: ShareOrigin;
  shared?: ShareMark[];
};

const searchIcon = <svg className="shell-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3"
  strokeLinecap="round"><path d="M11 11l3 3M12 7.4a4.6 4.6 0 1 1-9.2 0 4.6 4.6 0 0 1 9.2 0Z" /></svg>;

function openHostSettings(onOpenSettings?: () => void) {
  if (onOpenSettings) return onOpenSettings();
  document.querySelector<HTMLButtonElement>('#session-navigation button[aria-label="设置"]')?.click();
}

export function SharedPage<K extends ShareKind>({
  kind,
  shares,
  localItems,
  renderContent,
  onInstalled,
  onGoLocal,
  onOpenSettings,
}: {
  kind: K;
  shares: SharesState;
  localItems: readonly ShareLocalItem[];
  renderContent: (content: ShareContentByKind[K], row: ShareRow) => ReactNode;
  onInstalled: (id: string) => void;
  onGoLocal: (id: string) => void;
  onOpenSettings?: () => void;
}) {
  const phone = usePhone();
  const label = shareKindLabels[kind];
  const [query, setQuery] = useState('');
  const [hubFilter, setHubFilter] = useState('all');
  const [selectedKey, setSelectedKey] = useState<string>();
  const [renaming, setRenaming] = useState<{ row: ShareRow; error?: string }>();
  const [withdrawing, setWithdrawing] = useState<ShareRow>();
  const installing = useAction();

  const { hubs, rows, loading, error, reload, act } = shares;
  const activeFilter = hubs.length > 1 && hubs.some(h => h.hub === hubFilter) ? hubFilter : 'all';
  const words = query.trim().toLowerCase();
  const filtered = rows.filter(row => {
    if (activeFilter !== 'all' && row.hub !== activeFilter) return false;
    if (!words) return true;
    return `${row.name}\n${row.note}\n${row.user_name}\n${row.item}`.toLowerCase().includes(words);
  });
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

  const takenKeys = new Set(localItems.map(item => kind === 'skill' ? item.id : item.name));
  const isTaken = (row: ShareRow) => takenKeys.has(kind === 'skill' ? row.item : row.name);
  const publishedLocal = (row: ShareRow) =>
    localItems.find(item => item.id === row.item && onlineMark(kind, item.shared, item.id, [row]).length > 0);

  async function doInstall(row: ShareRow, as?: string) {
    const reply = await act({ action: 'install', kind, hub: row.hub, user: row.user_id, item: row.item, ...(as ? { as } : {}) });
    const id = 'id' in reply ? reply.id : as ?? row.item;
    onInstalled(id);
  }

  function startInstall(row: ShareRow) {
    if (isTaken(row)) {
      setRenaming({ row });
      return;
    }
    void installing.run(async () => {
      try {
        await doInstall(row);
        toast(`已安装「${row.name}」，可点「去本机查看」。`);
      } catch (caught) {
        if (isTakenError(caught)) {
          setRenaming({ row, error: errorText(caught) });
          return;
        }
        throw caught;
      }
    });
  }

  if (loading && !shares.reply) {
    return <p className="agents-empty" role="status">正在读取 AIHub 公开的{label}…</p>;
  }
  if (error && !shares.reply) {
    return <div className="agents-error">
      <ErrorDetail className="desktop-form-error">{error}</ErrorDetail>
      <Button onClick={reload}>重试</Button>
    </div>;
  }
  if (!hubs.length) {
    return <EmptyState actions={<Button kind="primary" onClick={() => openHostSettings(onOpenSettings)}>去设置</Button>}>
      要先连接一个和队友共用的 AIHub。
    </EmptyState>;
  }

  const hubIssues = hubs.filter(hub => hub.old || hub.error);
  const installedShown = shown ? installedAs(kind, shown, localItems) : undefined;
  const publishedShown = shown ? publishedLocal(shown) : undefined;
  const localTarget = installedShown ?? publishedShown;
  const renamedText = installedShown && (kind === 'skill' ? installedShown.id !== shown!.item : installedShown.name !== shown!.name)
    ? kind === 'skill'
      ? `本机已安装，调用名为 ${installedShown.id}。`
      : `本机已安装为「${installedShown.name}」。`
    : undefined;
  const conflictText = shown && !localTarget && isTaken(shown)
    ? kind === 'skill'
      ? `本机已有调用名「${shown.item}」，点「安装」时会先让你换个调用名。`
      : `本机已有同名的「${shown.name}」，点「安装」时会先让你换个名字。`
    : undefined;

  return <>
    {hubIssues.length > 0 && <div className="share-hub-issues" role="status">
      {hubIssues.map(hub => <p key={hub.hub}>
        {hub.old ? `AIHub ${hub.hub} 还没升级到能公开的版本。` : `读不到 AIHub ${hub.hub}：${hub.error}`}
      </p>)}
    </div>}
    {error && <div className="agents-error">
      <ErrorDetail className="desktop-form-error">{error}</ErrorDetail>
      <Button size="small" onClick={reload}>重试</Button>
    </div>}
    <div className="agents-layout share-layout" data-detail={shown && selectedKey === shownKey ? '' : undefined}>
      <nav className="agents-list" aria-label={`AIHub 公开的${label}`}>
        <div className="list-toolbar">
          <ListSearch label={`搜索公开的${label}`} value={query} onChange={setQuery} icon={searchIcon} />
          {hubs.length > 1 && <select className="pf-inline-select share-hub-filter" aria-label="按 AIHub 筛选"
            value={activeFilter} onChange={event => setHubFilter(event.target.value)}>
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
              onClick={() => setSelectedKey(key)}>
              <span className="agents-face" data-face={(row.name || '?')[0]} aria-hidden="true" />
              <span className="agents-row-name">
                <strong>{row.name}</strong>
                {row.mine && <span className="pf-tag" data-tone="green">我公开的</span>}
                {installed && <span className="pf-tag" data-tone="green">已安装</span>}
                {news && <span className="pf-tag" data-tone="blue">有新版本</span>}
              </span>
              <small>{row.note}<span className="share-list-meta">{meta}</span></small>
            </button>;
          })}
        </section> : <p className="agents-empty">{rows.length ? `没有匹配的公开${label}。` : `这个 AIHub 还没有公开的${label}。`}</p>}
      </nav>
      {shown && <section className="agents-detail pf-inline-scope" aria-label="AIHub 内容预览">
        <header className="agents-detail-head">
          <Button kind="icon" className="agents-back" data-back-action="" aria-label="返回列表" icon={<BackIcon />}
            onClick={() => setSelectedKey(undefined)} />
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
            {localTarget ? <Button onClick={() => onGoLocal(localTarget.id)}>去本机查看</Button>
              : <Button kind="primary" busy={installing.busy} onClick={() => startInstall(shown)}>安装</Button>}
            {installedShown && <Button disabled>已安装</Button>}
            {shown.removable && <Button kind="danger-outline" onClick={() => setWithdrawing(shown)}>撤下</Button>}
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
      </section>}
    </div>
    {renaming && <RenameInstallDialog kind={kind} row={renaming.row} taken={takenKeys} initialError={renaming.error}
      onInstall={as => doInstall(renaming.row, as)} onClose={() => setRenaming(undefined)} />}
    {withdrawing && <WithdrawShareDialog name={withdrawing.name} rows={[withdrawing]}
      onWithdraw={async row => { await act({ action: 'withdraw', kind, hub: row.hub, user: row.user_id, item: row.item }); }}
      onClose={() => setWithdrawing(undefined)} />}
  </>;
}
