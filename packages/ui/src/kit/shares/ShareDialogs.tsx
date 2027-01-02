import { useCallback, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import type { ShareHubStatus, ShareKind, ShareRow } from '@polyforge/contract';
import { useScopedRead } from '../after-outage.ts';
import { PageTabs } from '../settings/ui.tsx';
import { Button, Dialog, ErrorDetail, Field, toast, useAction } from '../ui/index.ts';
import {
  adoptAutomationWithHash,
  readShareContent,
  shareAliasProblem,
  shareKindLabels,
  shareUsesSlug,
  suggestShareAlias,
} from './shares.ts';
import type { SharesState } from './shares.ts';
import './shares.css';

export const shareSearchIcon = <svg
  className="shell-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor"
  strokeWidth="1.3" strokeLinecap="round"
><path d="M11 11l3 3M12 7.4a4.6 4.6 0 1 1-9.2 0 4.6 4.6 0 0 1 9.2 0Z" /></svg>;

const publishScopes: Record<ShareKind, ReactNode> = {
  skill: <p><strong>会带上：</strong>名称、使用场景和正文。</p>,
  agent: <>
    <p><strong>会带上：</strong>名称、说明、默认开场消息和提示词。</p>
    <p><strong>不会带上：</strong>模型、权限和各项目的开场消息。</p>
  </>,
  workflow: <p><strong>会带上：</strong>此版本的全部文件（LANE.md、步骤说明、启动智能体和脚本），不含试跑数据 trial.yaml。</p>,
  automation: <>
    <p><strong>会带上：</strong>名称、说明、执行计划、会发出的 topic、单次超时和脚本。</p>
    <p><strong>不会带上：</strong>启停状态、运行记录、事件和 data 目录中的数据。</p>
  </>,
};

export function PublishShareDialog({ kind, id, name, versionLabel, hubs, rows, onPublish, onClose }: {
  kind: ShareKind;
  id: string;
  name: string;
  versionLabel: string;
  hubs: readonly ShareHubStatus[];
  rows: readonly ShareRow[];
  onPublish: (hub: string) => Promise<void>;
  onClose: () => void;
}) {
  const [hub, setHub] = useState(hubs[0]?.hub ?? '');
  const action = useAction();
  const chosen = hubs.some(item => item.hub === hub) ? hub : hubs[0]?.hub ?? '';
  const existing = rows.find(row => row.mine && row.kind === kind && row.hub === chosen && row.item === id);

  function submit() {
    if (!chosen) return;
    void action.run(async () => {
      await onPublish(chosen);
      toast(`已公开到「${chosen}」，其他人现在可以查看并安装。`);
      onClose();
    });
  }

  return <Dialog size="small" title={`公开「${name}」？`} onClose={() => { if (!action.busy) onClose(); }}
    footer={<>
      <Button disabled={action.busy} onClick={onClose}>取消</Button>
      <Button kind="primary" busy={action.busy} disabled={!chosen} onClick={submit}>公开</Button>
    </>}>
    <div className="share-dialog-stack">
      <p>版本：<strong>{versionLabel}</strong></p>
      {hubs.length > 1 ? <Field label="公开到哪个 AIHub">
        <select aria-label="公开到哪个 AIHub" className="pf-inline-select" value={chosen} disabled={action.busy}
          onChange={event => setHub(event.target.value)}>
          {hubs.map(item => <option key={item.hub} value={item.hub}>{item.hub}</option>)}
        </select>
      </Field> : <p>公开到 <strong>{chosen}</strong>。</p>}
      <p>同一个 AIHub 的成员都可以查看并安装。</p>
      {existing && <p className="share-dialog-replace">将替换当前公开的 {existing.version}。</p>}
      <div className="share-dialog-list">{publishScopes[kind]}</div>
      <p className="share-dialog-muted">公开后此版本不能覆盖保存，随时可以取消公开。</p>
      {action.error && <ErrorDetail className="desktop-form-error" detail={action.detail}>{action.error}</ErrorDetail>}
    </div>
  </Dialog>;
}

export function WithdrawShareDialog({ name, rows, onWithdraw, onClose }: {
  name: string;
  rows: readonly ShareRow[];
  onWithdraw: (row: ShareRow) => Promise<void>;
  onClose: () => void;
}) {
  const [hub, setHub] = useState(rows[0]?.hub ?? '');
  const action = useAction();
  const target = rows.find(row => row.hub === hub) ?? rows[0];

  function submit() {
    if (!target) return;
    void action.run(async () => {
      await onWithdraw(target);
      toast(`已从「${target.hub}」取消公开，已安装的主机不受影响。`);
      onClose();
    });
  }

  return <Dialog size="small" title={`取消公开「${name}」？`} onClose={() => { if (!action.busy) onClose(); }}
    footer={<>
      <Button disabled={action.busy} onClick={onClose}>取消</Button>
      <Button kind="danger" busy={action.busy} disabled={!target} onClick={submit}>取消公开</Button>
    </>}>
    <div className="share-dialog-stack">
      {rows.length > 1 ? <Field label="从哪个 AIHub 取消公开">
        <select aria-label="从哪个 AIHub 取消公开" className="pf-inline-select" value={target?.hub ?? ''} disabled={action.busy}
          onChange={event => setHub(event.target.value)}>
          {rows.map(row => <option key={row.hub} value={row.hub}>{row.hub}（{row.version}）</option>)}
        </select>
      </Field> : target && <p>将从「{target.hub}」取消公开版本 {target.version}，其他人将无法再安装。</p>}
      <p>已安装的主机不受影响。</p>
      {action.error && <ErrorDetail className="desktop-form-error" detail={action.detail}>{action.error}</ErrorDetail>}
    </div>
  </Dialog>;
}

export function InstallConfirmDialog({ kind, row, notice, onInstall, onClose }: {
  kind: ShareKind;
  row: ShareRow;
  notice: string;
  onInstall: () => Promise<boolean>;
  onClose: () => void;
}) {
  const action = useAction();

  function submit() {
    void action.run(async () => {
      const done = await onInstall();
      if (done) toast(`已安装「${row.name}」，可点击「去此主机查看」。`);
      onClose();
    });
  }

  return <Dialog size="small" title={`安装「${row.name}」？`}
    onClose={() => { if (!action.busy) onClose(); }}
    footer={<>
      <Button disabled={action.busy} onClick={onClose}>取消</Button>
      <Button kind="primary" busy={action.busy} onClick={submit}>安装</Button>
    </>}>
    <div className="share-dialog-stack">
      <p>将从 <strong>{row.hub}</strong> 安装 {row.user_name} 公开的{shareKindLabels[kind]}（版本 {row.version}）。</p>
      <p className="share-dialog-warning">{notice}</p>
      {action.error && <ErrorDetail className="desktop-form-error" detail={action.detail}>{action.error}</ErrorDetail>}
    </div>
  </Dialog>;
}

export function RenameInstallDialog({ kind, row, taken, notice, initialError, onInstall, onClose }: {
  kind: ShareKind;
  row: ShareRow;
  taken: ReadonlySet<string>;
  notice?: string;
  initialError?: string;
  onInstall: (as: string) => Promise<void>;
  onClose: () => void;
}) {
  const [value, setValue] = useState(() => suggestShareAlias(kind, row, taken));
  const action = useAction();
  const bySlug = shareUsesSlug(kind);
  const problem = shareAliasProblem(kind, value, taken);
  const inputLabel = bySlug ? '安装后的调用名' : '安装后的名称';
  const conflictTarget = bySlug ? `调用名「${row.item}」` : `同名「${row.name}」`;

  function submit() {
    if (problem) return;
    const finalName = value.trim();
    void action.run(async () => {
      await onInstall(finalName);
      toast(`已安装为「${finalName}」，原有的不受影响。`);
      onClose();
    });
  }

  return <Dialog size="small" title={bySlug ? '更换调用名再安装' : '更换名称再安装'}
    onClose={() => { if (!action.busy) onClose(); }}
    onSubmit={submit}
    footer={<>
      <Button disabled={action.busy} onClick={onClose}>取消</Button>
      <Button type="submit" kind="primary" busy={action.busy} disabled={Boolean(problem)}>安装</Button>
    </>}>
    <div className="share-dialog-stack">
      <p>此主机已有{conflictTarget}的{shareKindLabels[kind]}。请为安装项更换一个，原有的不受影响。</p>
      {kind === 'skill' && <p className="share-dialog-muted">名称保持为「{row.name}」。两个的「使用场景」相同时，AI 可能使用其中任一个。</p>}
      {kind === 'automation' && <p className="share-dialog-muted">名称保持为「{row.name}」，安装后默认停用。</p>}
      {notice && <p className="share-dialog-warning">{notice}</p>}
      <Field label={inputLabel} error={problem || undefined}>
        <input aria-label={inputLabel} className="pf-inline-input" autoComplete="off" data-autofocus=""
          value={value} disabled={action.busy} aria-invalid={Boolean(problem) || undefined}
          onChange={event => {
            action.clearError();
            setValue(event.target.value);
          }} />
      </Field>
      {(action.error || initialError) && <ErrorDetail className="desktop-form-error" detail={action.detail}>
        {action.error || initialError}
      </ErrorDetail>}
    </div>
  </Dialog>;
}

export function ShareNewsNotice({ news, busy, activeAction, onCompare, onAdopt, onKeep }: {
  news: ShareRow;
  busy: boolean;
  activeAction?: string;
  onCompare: () => void;
  onAdopt: () => void;
  onKeep: () => void;
}) {
  return <section className="pf-notice" aria-label="AIHub 有新版本">
    <span role="status">{news.user_name}公开了新版本（{news.version}），当前使用的版本不受影响。</span>
    <div>
      <Button kind="plain" size="small" disabled={busy} onClick={onCompare}>查看改动</Button>
      <Button size="small" disabled={busy} busy={activeAction === 'adopt'} onClick={onAdopt}>改用新的</Button>
      <Button size="small" disabled={busy} busy={activeAction === 'keep'} onClick={onKeep}>继续用我的</Button>
    </div>
  </section>;
}

export function AdoptAutomationDialog({
  id,
  name,
  news,
  shares,
  onAdopted,
  onClose,
}: {
  id: string;
  name?: string;
  news: ShareRow;
  shares: SharesState;
  onAdopted: () => void;
  onClose: () => void;
}) {
  const [changedNotice, setChangedNotice] = useState('');
  const action = useAction();
  const read = useCallback(
    (signal: AbortSignal) => readShareContent({
      kind: 'automation',
      hub: news.hub,
      user: news.user_id,
      item: news.item,
    }, signal),
    [news.hub, news.user_id, news.item],
  );
  const { current, loading, refresh } = useScopedRead(
    `adopt-automation:${news.hub}:${news.user_id}:${news.item}`,
    true,
    read,
    errorText,
  );
  const loaded = current?.data;

  function confirm() {
    if (!loaded || loading) return;
    const { hash, version } = loaded.row;
    setChangedNotice('');
    void action.run(async () => {
      const done = await adoptAutomationWithHash(shares, id, hash, message => {
        setChangedNotice(message);
        refresh();
      });
      if (!done) return;
      onAdopted();
      onClose();
      toast(`已改用新版本（AIHub ${version}）。你保存过的版本都在「历史版本」里。`);
    });
  }

  return <Dialog size="large" title={`确认改用「${name || news.name}」的新脚本？`}
    onClose={() => { if (!action.busy) onClose(); }}
    footer={<>
      <Button disabled={action.busy} onClick={onClose}>取消</Button>
      <Button kind="primary" busy={action.busy} disabled={loading || !loaded} onClick={confirm}>确认改用</Button>
    </>}>
    <div className="share-dialog-stack">
      <p>请先查看新版本（{loaded?.row.version ?? news.version}）的脚本内容。如果当前任务已启用，改用后会直接按新脚本运行。</p>
      {changedNotice && <ErrorDetail className="desktop-form-error">{changedNotice}</ErrorDetail>}
      {current?.failure ? <div className="agents-error" role="alert">
        <ErrorDetail className="desktop-form-error">{current.failure}</ErrorDetail>
        <Button size="small" onClick={refresh}>重试</Button>
      </div> : loading || !loaded ? <p className="agents-empty" role="status">正在读取新脚本…</p>
        : <pre className="share-script-preview"><code>{loaded.content.script}</code></pre>}
      {action.error && <ErrorDetail className="desktop-form-error" detail={action.detail}>{action.error}</ErrorDetail>}
    </div>
  </Dialog>;
}

export function useShareNewsActions(
  shares: SharesState | undefined,
  id: string,
  news: ShareRow | undefined,
  onDone: () => void,
  options?: { name?: string },
) {
  const action = useAction();
  const [reviewing, setReviewing] = useState(false);
  const adopt = () => {
    if (!shares || !news) return;
    if (shares.kind === 'automation') {
      setReviewing(true);
      return;
    }
    void action.run(async () => {
      await shares.act({ action: 'adopt', kind: shares.kind, id });
      onDone();
      toast(`已改用新版本（AIHub ${news.version}）。你保存过的版本都在「历史版本」里。`);
    }, { key: 'adopt' });
  };
  const keep = () => {
    if (!shares || !news) return;
    void action.run(async () => {
      await shares.act({ action: 'keep', kind: shares.kind, id, hash: news.hash });
      onDone();
      toast('继续使用当前版本。对方下次公开新版本时仍会提醒。');
    }, { key: 'keep' });
  };
  const footer = <>
    <Button disabled={action.busy} busy={action.isBusy('keep')} onClick={keep}>继续用我的</Button>
    <Button kind="primary" disabled={action.busy} busy={action.isBusy('adopt')} onClick={adopt}>改用新的</Button>
  </>;
  const error = action.error && <ErrorDetail className="desktop-form-error" detail={action.detail}>{action.error}</ErrorDetail>;
  const dialog = reviewing && shares && news && shares.kind === 'automation'
    ? <AdoptAutomationDialog id={id} name={options?.name} news={news} shares={shares}
        onAdopted={onDone} onClose={() => setReviewing(false)} />
    : null;
  return { action, adopt, keep, footer, error, dialog };
}

export function useShareVersionDialogs(
  shares: SharesState | undefined,
  id: string,
  name: string,
  onChanged: () => void,
) {
  const [publishing, setPublishing] = useState<{ version: string; label: string; hubs: ShareHubStatus[] }>();
  const [withdrawing, setWithdrawing] = useState<ShareRow[]>();
  const dialogs = shares ? <>
    {publishing && <PublishShareDialog kind={shares.kind} id={id} name={name}
      versionLabel={publishing.label} hubs={publishing.hubs} rows={shares.rows}
      onPublish={async hub => {
        await shares.act({ action: 'publish', kind: shares.kind, hub, id, version: publishing.version });
        onChanged();
      }}
      onClose={() => setPublishing(undefined)} />}
    {withdrawing && <WithdrawShareDialog name={name} rows={withdrawing}
      onWithdraw={async row => {
        await shares.act({ action: 'withdraw', kind: shares.kind, hub: row.hub, user: row.user_id, item: row.item });
        onChanged();
      }}
      onClose={() => setWithdrawing(undefined)} />}
  </> : null;
  return { openPublish: setPublishing, openWithdraw: setWithdrawing, dialogs };
}

export function NewsCompareDialog({
  title,
  upstreamLabel,
  upstream,
  mine,
  busy,
  loading,
  loadingText,
  loadError,
  onRetry,
  onClose,
  footer,
  error,
}: {
  title: string;
  upstreamLabel: string;
  upstream?: ReactNode;
  mine?: ReactNode;
  busy?: boolean;
  loading?: boolean;
  loadingText?: string;
  loadError?: string;
  onRetry?: () => void;
  onClose: () => void;
  footer: ReactNode;
  error?: ReactNode;
}) {
  const [showingMine, setShowingMine] = useState(false);
  return <Dialog size="large" className="agents-diff-dialog" title={title} onClose={() => { if (!busy) onClose(); }} footer={footer}>
    {mine !== undefined && <div className="pf-inline-segments share-news-side" role="group" aria-label="选择对比内容">
      <button type="button" aria-pressed={!showingMine} onClick={() => setShowingMine(false)}>{upstreamLabel}</button>
      <button type="button" aria-pressed={showingMine} onClick={() => setShowingMine(true)}>和我的对照</button>
    </div>}
    {loading ? <p className="agents-empty" role="status">{loadingText ?? '正在读取对比…'}</p>
      : loadError ? <div className="agents-error" role="alert">
        <ErrorDetail className="desktop-form-error">{loadError}</ErrorDetail>
        {onRetry && <Button size="small" onClick={onRetry}>重试</Button>}
      </div>
      : showingMine && mine !== undefined ? mine : upstream}
    {error}
  </Dialog>;
}

export function useShareTab(shares: SharesState) {
  const [tab, setTab] = useState<'local' | 'hub'>('local');
  const switchTab = (next: 'local' | 'hub') => {
    setTab(next);
    if (next === 'hub') shares.reload();
  };
  return [tab, switchTab] as const;
}

export function ShareScopeTabs({ tab, localCount, shares, className, onChange }: {
  tab: 'local' | 'hub';
  localCount: number;
  shares: SharesState;
  className?: string;
  onChange: (next: 'local' | 'hub') => void;
}) {
  return <PageTabs className={className ? `share-tabs ${className}` : 'share-tabs'} label="查看范围" value={tab} onChange={onChange} tabs={[
    { id: 'local', label: '此主机', count: localCount },
    { id: 'hub', label: 'AIHub 公开', count: shares.hubs.length ? shares.rows.length : undefined },
  ]} />;
}
