import type { ReactNode } from 'react';
import { ListSearch } from '../CheckboxSelect.tsx';
import { usePageState } from '../client-state.ts';
import type { LibraryFoldKey } from '../client-state.ts';
import { libraryGroupLabels } from './library.ts';
import './library.css';

export function useInstalledFold(key: LibraryFoldKey) {
  const { state, store } = usePageState();
  const folded = Boolean(state[key]);
  const setFolded = (next: boolean) => store.update({ [key]: next });
  return [folded, setFolded] as const;
}

export type LibraryListProps<T> = {
  ariaLabel: string;
  className?: string;
  intro?: ReactNode;
  searchLabel: string;
  query: string;
  onQuery: (value: string) => void;
  searchIcon: ReactNode;
  beforeGroups?: ReactNode;
  drafts?: ReactNode;
  installed: readonly T[];
  custom: readonly T[];
  folded: boolean;
  onToggleFold: () => void;
  renderRow: (item: T) => ReactNode;
  emptyCustom: string;
  emptySearch: string;
};

export function LibraryList<T>({
  ariaLabel,
  className = 'agents-list',
  intro,
  searchLabel,
  query,
  onQuery,
  searchIcon,
  beforeGroups,
  drafts,
  installed,
  custom,
  folded,
  onToggleFold,
  renderRow,
  emptyCustom,
  emptySearch,
}: LibraryListProps<T>) {
  const searching = query.trim().length > 0;
  const noMatches = searching && installed.length === 0 && custom.length === 0;

  return <nav className={className ? `library-list ${className}` : 'library-list'} aria-label={ariaLabel}>
    {intro}
    <div className="list-toolbar">
      <ListSearch label={searchLabel} value={query} onChange={onQuery} icon={searchIcon} />
    </div>
    {beforeGroups}
    {drafts && <section className="library-drafts" aria-label="未保存">
      <h2>未保存</h2>
      {drafts}
    </section>}
    {installed.length > 0 && <section aria-label={libraryGroupLabels.installed}>
      {searching ? <h2>{libraryGroupLabels.installed}</h2> : <h2 className="library-group-head">
        <button type="button" className="pf-disclosure library-fold" aria-expanded={!folded} onClick={onToggleFold}>
          <span>{libraryGroupLabels.installed}</span>
          {folded && <small className="library-fold-count">{installed.length}</small>}
        </button>
      </h2>}
      {(searching || !folded) && installed.map(renderRow)}
    </section>}
    {(!searching || custom.length > 0) && <section aria-label={libraryGroupLabels.custom}>
      <h2>{libraryGroupLabels.custom}</h2>
      {custom.length > 0 ? custom.map(renderRow) : <p className="agents-empty">{emptyCustom}</p>}
    </section>}
    {noMatches && <p className="agents-empty">{emptySearch}</p>}
  </nav>;
}
