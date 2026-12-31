import { useState } from 'react';
import type { ShareHubStatus, ShareKind, ShareRow } from '@polyforge/contract';
import { Button, Dialog, ErrorDetail, Field, toast, useAction } from '../ui/index.ts';
import { shareKindLabels } from './shares.ts';
import './shares.css';

const skillSlugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function publishScopeText(kind: ShareKind) {
  if (kind === 'skill') {
    return <p><strong>会带上：</strong>名字、什么时候用和正文。</p>;
  }
  if (kind === 'agent') {
    return <>
      <p><strong>会带上：</strong>名字、一句说明、默认开场消息和提示词。</p>
      <p><strong>不会带上：</strong>模型、权限和按项目写的话。</p>
    </>;
  }
  return <p><strong>会带上：</strong>这个版本的全部文件（LANE.md、步骤说明、启动智能体和脚本），不带试跑数据 trial.yaml。</p>;
}

export function PublishShareDialog({ kind, id, name, version, versionLabel, hubs, rows, onPublish, onClose }: {
  kind: ShareKind;
  id: string;
  name: string;
  version: string;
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
      </Field> : <p>公开到 <strong>{chosen}</strong>，同一个 AIHub 的人都能看到并安装。</p>}
      {existing && <p className="share-dialog-replace">会换掉现在公开的 {existing.version}。</p>}
      <div className="share-dialog-list">{publishScopeText(kind)}</div>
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
  if (kind === 'agent') {
    const withAuthor = `${base}（${row.user_name}）`;
    if (!taken.has(withAuthor)) return withAuthor;
  }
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
    if (taken.has(value)) return `本机已经有调用名「${value}」的技能，换一个。`;
    return '';
  }
  if (kind === 'workflow' && (/[\\/]/.test(value) || value.startsWith('.') || value.startsWith('_'))) {
    return '名字不能包含斜杠，也不能以点或下划线开头。';
  }
  if (taken.has(value)) return `本机已经有叫「${value}」的${shareKindLabels[kind]}，换一个。`;
  return '';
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
