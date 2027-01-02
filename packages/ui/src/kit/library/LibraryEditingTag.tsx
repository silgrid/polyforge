import type { ReactNode } from 'react';
import './library.css';

export type LibraryEditingState = 'running' | 'awaiting';

export const libraryEditingLabels: Record<LibraryEditingState, string> = {
  running: 'AI 正在编辑',
  awaiting: '等你回答',
};

export type LibraryEditingTagProps = {
  editing?: LibraryEditingState;
  onOpen: () => void;
  label?: string;
};

export function LibraryEditingTag({ editing, onOpen, label }: LibraryEditingTagProps) {
  if (!editing) return null;
  return <button
    type="button"
    className="pf-tag library-editing-tag"
    data-tone={editing === 'awaiting' ? 'amber' : 'blue'}
    data-editing={editing}
    data-tap=""
    aria-label={label}
    onClick={onOpen}
  >
    {libraryEditingLabels[editing]}
  </button>;
}

export type LibraryEditingRowProps = {
  editing?: LibraryEditingState;
  onOpen?: () => void;
  label?: string;
  children: ReactNode;
};

export function LibraryEditingRow({ editing, onOpen, label, children }: LibraryEditingRowProps) {
  return <div className="library-row-wrap">
    {children}
    {onOpen && <LibraryEditingTag editing={editing} onOpen={onOpen} label={label} />}
  </div>;
}
