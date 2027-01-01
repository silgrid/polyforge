import type { ReactNode } from 'react';
import { BackIcon } from '../ui/icons.tsx';
import { Button } from '../ui/index.ts';
import type { LibraryTag } from './library.ts';
import { LibraryTags } from './LibraryTags.tsx';
import './library.css';

export type LibraryHeadProps = {
  title: string;
  tags: readonly LibraryTag[];
  version?: string;
  face?: ReactNode;
  note?: ReactNode;
  onBack?: () => void;
  showBack?: boolean;
  backText?: string;
  use?: ReactNode;
  onEdit?: () => void;
  editBusy?: boolean;
  onClone?: () => void;
  extra?: ReactNode;
  onDelete?: () => void;
  className?: string;
};

export function LibraryHead({
  title,
  tags,
  version,
  face,
  note,
  onBack,
  showBack,
  backText,
  use,
  onEdit,
  editBusy,
  onClone,
  extra,
  onDelete,
  className,
}: LibraryHeadProps) {
  const hasActions = Boolean(use || onEdit || onClone || extra || onDelete);
  const backButton = onBack && showBack !== false && (
    showBack === true
      ? <Button kind={backText ? 'plain' : 'icon'} className="library-back" data-back-action="" aria-label="返回列表"
          title={backText ? undefined : '返回列表'} icon={<BackIcon />} onClick={onBack}>{backText}</Button>
      : <Button kind="icon" className="agents-back" data-back-action="" aria-label="返回列表" icon={<BackIcon />} onClick={onBack} />
  );
  return <header className={className ? `agents-detail-head ${className}` : 'agents-detail-head'}>
    {backButton}
    {face}
    <div className="agents-who">
      <div className="agents-row-name">
        <h1>{title}</h1>
        <LibraryTags tags={tags} />
        {version && <span className="pf-tag">{version}</span>}
      </div>
      {note && <p className="agents-note">{note}</p>}
    </div>
    {hasActions && <div className="agents-actions">
      {use}
      {onEdit && <Button busy={editBusy} onClick={onEdit}>编辑</Button>}
      {onClone && <Button onClick={onClone}>复制一份</Button>}
      {extra}
      {onDelete && <Button kind="danger-outline" onClick={onDelete}>删除</Button>}
    </div>}
  </header>;
}
