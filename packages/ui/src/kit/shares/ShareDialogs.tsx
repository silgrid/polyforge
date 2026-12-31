import { useState } from 'react';
import type { ReactNode } from 'react';
import { hasNews, onlineMark, skillSlugPattern } from '@polyforge/contract';
import type { ShareHubStatus, ShareKind, ShareMark, ShareOrigin, ShareRow } from '@polyforge/contract';
import { PageTabs } from '../settings/ui.tsx';
import { Button, Dialog, ErrorDetail, Field, toast, useAction } from '../ui/index.ts';
import { shareKindLabels } from './shares.ts';
import type { SharesState } from './shares.ts';
import './shares.css';

export const shareSearchIcon = <svg className="shell-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3"
  strokeLinecap="round"><path d="M11 11l3 3M12 7.4a4.6 4.6 0 1 1-9.2 0 4.6 4.6 0 0 1 9.2 0Z" /></svg>;

const publishScopes: Record<ShareKind, ReactNode> = {
  skill: <p><strong>会带上：</strong>名字、什么时候用和正文。</p>,
  agent: <>
    <p><strong>会带上：</strong>名字、一句说明、默认开场消息和提示词。</p>
    <p><strong>不会带上：</strong>模型、权限和按项目写的话。</p>
  </>,
  workflow: <p><strong>会带上：</strong>这个版本的全部文件（LANE.md、步骤说明、启动智能体和脚本），不带试跑数据 trial.yaml。</p>,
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
      toast(`已公开到「${chosen}」，别人现在能看到并安装。`);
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
      <p>同一个 AIHub 的人都能看到并安装。</p>
      {existing && <p className="share-dialog-replace">会换掉现在公开的 {existing.version}。</p>}
      <div className="share-dialog-list">{publishScopes[kind]}</div>
      <p className="share-dialog-muted">公开后这个版本不能覆盖保存，随时可以撤下。</p>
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
      toast(`已从「${target.hub}」撤下，已经装过的主机不受影响。`);
      onClose();
    });
  }

  return <Dialog size="small" title={`撤下「${name}」？`} onClose={() => { if (!action.busy) onClose(); }}
    footer={<>
      <Button disabled={action.busy} onClick={onClose}>取消</Button>
      <Button kind="danger" busy={action.busy} disabled={!target} onClick={submit}>撤下</Button>
    </>}>
    <div className="share-dialog-stack">
      {rows.length > 1 ? <Field label="从哪个 AIHub 撤下">
        <select aria-label="从哪个 AIHub 撤下" className="pf-inline-select" value={target?.hub ?? ''} disabled={action.busy}
          onChange={event => setHub(event.target.value)}>
          {rows.map(row => <option key={row.hub} value={row.hub}>{row.hub}（{row.version}）</option>)}
        </select>
      </Field> : target && <p>将从「{target.hub}」撤下版本 {target.version}，其他人不能再新装。</p>}
      <p>已经装过的主机不受影响。</p>
      {action.error && <ErrorDetail className="desktop-form-error" detail={action.detail}>{action.error}</ErrorDetail>}
    </div>
  </Dialog>;
}

function suggestAlias(kind: ShareKind, row: ShareRow, taken: ReadonlySet<string>): string {
  const base = kind === 'skill' ? row.item : row.name;
  const withAuthor = kind === 'agent' ? `${base}（${row.user_name}）` : '';
  if (withAuthor && !taken.has(withAuthor)) return withAuthor;
  for (let index = 2; ; index += 1) {
    const candidate = `${base}-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function aliasProblem(kind: ShareKind, raw: string, taken: ReadonlySet<string>): string {
  const value = raw.trim();
  if (!value) return kind === 'skill' ? '写个调用名再安装。' : '写个名字再安装。';
  if (kind === 'skill') {
    if (value.length > 64 || !skillSlugPattern.test(value)) {
      return '调用名只能用小写字母、数字和连字符，不能以连字符开头或结尾。';
    }
    return taken.has(value) ? `本机已经有调用名「${value}」的技能，换一个。` : '';
  }
  if (kind === 'workflow' && (/[\\/]/.test(value) || value.startsWith('.') || value.startsWith('_'))) {
    return '名字不能包含斜杠，也不能以点或下划线开头。';
  }
  return taken.has(value) ? `本机已经有叫「${value}」的${shareKindLabels[kind]}，换一个。` : '';
}

export function RenameInstallDialog({ kind, row, taken, initialError, onInstall, onClose }: {
  kind: ShareKind;
  row: ShareRow;
  taken: ReadonlySet<string>;
  initialError?: string;
  onInstall: (as: string) => Promise<void>;
  onClose: () => void;
}) {
  const [value, setValue] = useState(() => suggestAlias(kind, row, taken));
  const action = useAction();
  const problem = aliasProblem(kind, value, taken);
  const inputLabel = kind === 'skill' ? '安装后的调用名' : '安装后的名字';
  const conflictTarget = kind === 'skill' ? `调用名「${row.item}」` : `叫「${row.name}」`;

  function submit() {
    if (problem) return;
    const finalName = value.trim();
    void action.run(async () => {
      await onInstall(finalName);
      toast(`已安装为「${finalName}」，原本那份不受影响。`);
      onClose();
    });
  }

  return <Dialog size="small" title={kind === 'skill' ? '改个调用名再安装' : '改个名字再安装'}
    onClose={() => { if (!action.busy) onClose(); }}
    onSubmit={submit}
    footer={<>
      <Button disabled={action.busy} onClick={onClose}>取消</Button>
      <Button type="submit" kind="primary" busy={action.busy} disabled={Boolean(problem)}>安装</Button>
    </>}>
    <div className="share-dialog-stack">
      <p>本机已经有{conflictTarget}的{shareKindLabels[kind]}。给装来的换一个，原本那份不受影响。</p>
      {kind === 'skill' && <p className="share-dialog-muted">名字保持为「{row.name}」。两个的「什么时候用」一样时，AI 可能用其中任一个。</p>}
      <Field label={inputLabel} error={problem || undefined}>
        <input aria-label={inputLabel} className="pf-inline-input" autoComplete="off" data-autofocus=""
          value={value} disabled={action.busy} aria-invalid={Boolean(problem) || undefined}
          onChange={event => {
            action.clearError();
            setValue(event.target.value);
          }} />
      </Field>
      {(action.error || initialError) && <ErrorDetail className="desktop-form-error" detail={action.detail}>{action.error || initialError}</ErrorDetail>}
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
    <span role="status">{news.user_name}公开了新版本（{news.version}），你现在用的没有动。</span>
    <div>
      <Button kind="plain" size="small" disabled={busy} onClick={onCompare}>看改了什么</Button>
      <Button size="small" disabled={busy} busy={activeAction === 'adopt'} onClick={onAdopt}>改用新的</Button>
      <Button size="small" disabled={busy} busy={activeAction === 'keep'} onClick={onKeep}>继续用我的</Button>
    </div>
  </section>;
}

export function useShareNewsActions(
  shares: SharesState | undefined,
  id: string,
  news: ShareRow | undefined,
  onDone: () => void,
) {
  const action = useAction();
  const adopt = () => {
    if (!shares || !news) return;
    void action.run(async () => {
      await shares.act({ action: 'adopt', kind: shares.kind, id });
      onDone();
      toast(`已改用新版本（AIHub ${news.version}）。你自己存过的版本都在「历史版本」里。`);
    }, { key: 'adopt' });
  };
  const keep = () => {
    if (!shares || !news) return;
    void action.run(async () => {
      await shares.act({ action: 'keep', kind: shares.kind, id, hash: news.hash });
      onDone();
      toast('继续用你的。对方下次再公开新版本，还会提醒。');
    }, { key: 'keep' });
  };
  const footer = <>
    <Button disabled={action.busy} busy={action.isBusy('keep')} onClick={keep}>继续用我的</Button>
    <Button kind="primary" disabled={action.busy} busy={action.isBusy('adopt')} onClick={adopt}>改用新的</Button>
  </>;
  const error = action.error && <ErrorDetail className="desktop-form-error" detail={action.detail}>{action.error}</ErrorDetail>;
  return { action, adopt, keep, footer, error };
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
  return <Dialog size="large" title={title} onClose={() => { if (!busy) onClose(); }} footer={footer}>
    {mine !== undefined && <div className="pf-inline-segments share-news-side" role="group" aria-label="看哪份差别">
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
    { id: 'local', label: '本机', count: localCount },
    { id: 'hub', label: 'AIHub 公开', count: shares.hubs.length ? shares.rows.length : undefined },
  ]} />;
}

export function ShareStatusTags({ kind, id, origin, shared, shareRows, officialNews, modified }: {
  kind: ShareKind;
  id: string;
  origin?: ShareOrigin;
  shared?: readonly ShareMark[];
  shareRows: readonly ShareRow[];
  officialNews?: boolean;
  modified?: boolean;
}) {
  const news = hasNews(kind, origin, shareRows, shared);
  const published = onlineMark(kind, shared, id, shareRows).length > 0;
  return <>
    {origin && <span className="pf-tag">来自 AIHub</span>}
    {news ? <span className="pf-tag" data-tone="blue">有新版本</span>
      : officialNews ? <span className="pf-tag" data-tone="blue">官方有更新</span>
      : modified ? <span className="pf-tag">改过</span> : null}
    {published && <span className="pf-tag" data-tone="green">已公开</span>}
  </>;
}
