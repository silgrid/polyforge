import type { LaneCopySummary, LaneEntry } from '@polyforge/contract';
import { isInstalledVersion, isLaneBuiltin, isLaneModified, libraryTags, shareAuthor, type SharesState } from '@polyforge/ui/kit/browser';
import { Button, Dialog, ErrorDetail, Field, LibraryEditingTag, LibraryTags } from '@polyforge/ui/kit/components';
import { laneVersionName, shortHash } from '../index.ts';

function entryVersion(entry: Pick<LaneEntry, 'builtin' | 'customized' | 'origin' | 'pending' | 'versionLabel' | 'hash'>) {
  if (entry.builtin) return '官方';
  if (entry.pending) return '';
  const label = entry.versionLabel || (entry.hash ? `sha256:${shortHash(entry.hash)}` : '');
  if (isInstalledVersion(entry.origin, label)) return label;
  return laneVersionName(entry.customized || Boolean(entry.origin), label);
}

const copyKindText: Record<LaneCopySummary['kind'], string> = { new: '新建', edit: '编辑副本', clone: '复制一份' };

export type EntryDialog = { kind: 'new' | 'clone'; source?: string; name: string; summary: string; error?: string; busy?: boolean };

export const copyName = (copy: LaneCopySummary) => copy.name || copy.lastSavedName || '未命名工作流';

export function copyDiscardInfo(copy: Pick<LaneCopySummary, 'lastSavedName' | 'builtin' | 'dropsOnDiscard'>) {
  if (!copy.lastSavedName) {
    return { label: '删除草稿', point: '草稿副本会删除，编辑会话会归档。' };
  }
  if (copy.dropsOnDiscard) {
    return {
      label: '放弃修改',
      point: copy.builtin ? '编辑副本会删除，编辑会话会归档，官方版本不受影响。' : '编辑副本会删除，编辑会话会归档。',
    };
  }
  return { label: '放弃修改', point: '放弃后将恢复为已保存的内容，编辑会话保留。' };
}

export function freshCopyName(base: string, entries: readonly LaneEntry[], copies: readonly LaneCopySummary[]) {
  const taken = new Set([
    ...entries.map(entry => entry.name),
    ...copies.map(copy => copy.name ?? copy.lastSavedName ?? ''),
  ]);
  if (!taken.has(base)) return base;
  for (let index = 2; ; index += 1) {
    const candidate = `${base}-${index}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function WorkflowEntryRow({ entry, selected, readOnly, shares, resaveBusy, editingCopy, onEditCopy, onSelect, onResave }: {
  entry: LaneEntry;
  selected: boolean;
  readOnly: boolean;
  shares: SharesState;
  resaveBusy: string;
  editingCopy?: LaneCopySummary;
  onEditCopy?: (copy: LaneCopySummary) => void;
  onSelect: (name: string) => void;
  onResave: (id: string) => void;
}) {
  const author = entry.origin ? shareAuthor(entry.origin, shares) : undefined;
  const tags = libraryTags({
    builtin: isLaneBuiltin(entry),
    origin: entry.origin,
    author,
    modified: isLaneModified(entry),
    officialNews: Boolean(entry.news),
    shareKind: 'workflow',
    shareId: entry.name,
    shared: entry.shared,
    shareRows: shares.rows,
    statusTags: entry.pending ? [{ label: '待完成保存', tone: 'amber' }] : undefined,
  });
  const version = entryVersion(entry);
  const stepText = entry.error ? '不可读' : `${entry.header?.steps.length ?? 0} 步`;
  const meta = [
    author ? `${author}公开` : '',
    version,
    stepText,
    entry.header?.summary ?? '',
  ].filter(Boolean).join(' · ');
  return <div className="wf-item-row">
    <button type="button" className="pf-list-row wf-item" aria-pressed={selected} onClick={() => onSelect(entry.name)}>
      <span className="wf-item-top">
        <strong>{entry.name}</strong>
        <LibraryTags tags={tags} />
      </span>
      <span className="wf-item-meta">{meta}</span>
      {entry.error && <small className="wf-error">{entry.error}</small>}
    </button>
    {!readOnly && editingCopy && onEditCopy && (
      <LibraryEditingTag editing={editingCopy.editing} onOpen={() => onEditCopy(editingCopy)} />
    )}
    {!readOnly && entry.pending && entry.id && <div className="wf-item-side">
      <Button size="small" busy={resaveBusy === entry.id} disabled={!!resaveBusy} onClick={() => onResave(entry.id!)}>重新保存</Button>
    </div>}
  </div>;
}

export function WorkflowDraftRows({ copiesError, unsaved, pendingIds, resaveBusy, discardBusy, onReload, onResave, onEdit, onDiscard }: {
  copiesError?: string;
  unsaved: readonly LaneCopySummary[];
  pendingIds: ReadonlySet<string>;
  resaveBusy: string;
  discardBusy: boolean;
  onReload: () => void;
  onResave: (id: string) => void;
  onEdit: (copy: LaneCopySummary) => void;
  onDiscard: (copy: LaneCopySummary) => void;
}) {
  return <>
    {copiesError && <div className="wf-list-error" role="alert">
      <ErrorDetail>{`未保存的工作流读取失败：${copiesError}`}</ErrorDetail>
      <Button size="small" onClick={onReload}>重试</Button>
    </div>}
    {unsaved.map(copy => {
      const pending = pendingIds.has(copy.id);
      return <div key={copy.id} className="wf-draft-row" data-copy={copy.id}>
        <div className="wf-copy-main">
          <span className="wf-item-top">
            <strong>{copyName(copy)}</strong>
            <span className="pf-tag">{copyKindText[copy.kind]}</span>
            {pending && <span className="pf-tag" data-tone="amber">待完成保存</span>}
            {(copy.errors?.length ?? 0) > 0 && <span className="pf-tag">不可读</span>}
            <LibraryEditingTag editing={copy.editing} onOpen={() => onEdit(copy)} />
          </span>
          <span className="wf-item-meta">{copy.summary || '（无简介）'} · {copy.createdAt.slice(0, 10)}</span>
          {copy.errors?.map((message, index) => <small key={index} className="wf-error">{message}</small>)}
        </div>
        <div className="wf-version-actions">
          {pending && <Button size="small" busy={resaveBusy === copy.id} disabled={!!resaveBusy}
            onClick={() => onResave(copy.id)}>重新保存</Button>}
          <Button size="small" onClick={() => onEdit(copy)}>继续编辑</Button>
          <Button size="small" kind="danger-outline" disabled={discardBusy} onClick={() => onDiscard(copy)}>
            {copyDiscardInfo(copy).label}
          </Button>
        </div>
      </div>;
    })}
  </>;
}

export function WorkflowEntryDialog({ dialog, onChange, onClose, onSubmit }: {
  dialog: EntryDialog;
  onChange: (next: EntryDialog) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  return <Dialog title={dialog.kind === 'new' ? '新建工作流' : `复制一份 ${dialog.source ?? ''}`}
    size="small" onClose={onClose} onSubmit={onSubmit}
    footer={<>
      <Button disabled={dialog.busy} onClick={onClose}>取消</Button>
      <Button type="submit" kind="primary" busy={dialog.busy}>创建副本</Button>
    </>}>
    <Field label="名称">
      <input aria-label="名称" disabled={dialog.busy} value={dialog.name}
        onChange={event => onChange({ ...dialog, name: event.target.value })} />
    </Field>
    <Field label="说明（可选）">
      <input aria-label="说明（可选）" disabled={dialog.busy} value={dialog.summary}
        onChange={event => onChange({ ...dialog, summary: event.target.value })} />
    </Field>
    {dialog.error && <p className="wf-error" role="alert">{dialog.error}</p>}
  </Dialog>;
}
