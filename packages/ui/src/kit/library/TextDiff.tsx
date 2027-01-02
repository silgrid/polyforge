import { Fragment } from 'react';
import type { ReactNode } from 'react';
import type { AgentTextChange } from '@polyforge/contract';
import './library.css';

export type DiffSideCell = { text: string; change?: 'add' | 'remove'; empty?: true };
export type DiffRow =
  | { kind: 'pair'; before: DiffSideCell; after: DiffSideCell }
  | { kind: 'context'; text: string }
  | { kind: 'fold'; count: number };
export type DiffSection = { part: string; rows: DiffRow[] };
export type TextDiffProps = {
  before: string;
  after: string;
  changes: readonly AgentTextChange[];
  title?: (part: string) => ReactNode;
};

const signs = { add: '＋', remove: '−' };
const defaultTitle = (part: string) => part;

export function diffRows(lines: readonly AgentTextChange['lines'][number][]): DiffRow[] {
  const kept = lines.filter(({ change, text }) => change || text.trim());
  const visible = kept
    .map((line, index) => ({ line, index }))
    .filter(({ index }) => kept.slice(Math.max(0, index - 1), index + 2).some(item => item.change));
  if (visible.length === 0) return [];
  const rows: DiffRow[] = [];
  let prevIndex = -1;
  let cursor = 0;
  while (cursor < visible.length) {
    const entry = visible[cursor]!;
    if (entry.index > prevIndex + 1) rows.push({ kind: 'fold', count: entry.index - prevIndex - 1 });
    if (!entry.line.change) {
      rows.push({ kind: 'context', text: entry.line.text });
      prevIndex = entry.index;
      cursor++;
      continue;
    }
    const removes: string[] = [];
    const adds: string[] = [];
    while (cursor < visible.length && visible[cursor]!.line.change) {
      const item = visible[cursor]!;
      if (item.line.change === 'remove') removes.push(item.line.text);
      else adds.push(item.line.text);
      prevIndex = item.index;
      cursor++;
    }
    const count = Math.max(removes.length, adds.length);
    for (let i = 0; i < count; i++) {
      rows.push({
        kind: 'pair',
        before: i < removes.length ? { text: removes[i]!, change: 'remove' } : { text: '', empty: true },
        after: i < adds.length ? { text: adds[i]!, change: 'add' } : { text: '', empty: true },
      });
    }
  }
  if (kept.length - 1 > prevIndex) rows.push({ kind: 'fold', count: kept.length - 1 - prevIndex });
  return rows;
}

export function visibleDiffSections(changes: readonly AgentTextChange[]): DiffSection[] {
  const sections: DiffSection[] = [];
  for (const { part, lines } of changes) {
    const rows = diffRows(lines);
    if (rows.length > 0) sections.push({ part, rows });
  }
  return sections;
}

function SideCell({ side, cell }: { side: 'before' | 'after'; cell: DiffSideCell }) {
  return <div
    className="agents-diff-cell"
    data-side={side}
    data-change={cell.change}
    data-empty={cell.empty ? '' : undefined}
  >
    <b>{cell.change && signs[cell.change]}</b>
    <span>{cell.text}</span>
  </div>;
}

export function TextDiff({ before, after, changes, title = defaultTitle }: TextDiffProps) {
  const sections = visibleDiffSections(changes);
  if (sections.length === 0) return <p className="agents-note">内容相同。</p>;
  return <div className="agents-changes">
    <div className="agents-changes-key">
      <span data-side="before" data-change="remove">− {before}</span>
      <span data-side="after" data-change="add">＋ {after}</span>
    </div>
    {sections.map(({ part, rows }) => <Fragment key={part}>
      <h3>{title(part)}</h3>
      <div className="agents-diff-table">
        {rows.map((row, index) => {
          if (row.kind === 'fold') {
            return <div key={index} className="agents-diff-fold">其余 {row.count} 行相同。</div>;
          }
          if (row.kind === 'context') {
            return <div key={index} className="agents-diff-row">
              <div className="agents-diff-cell" data-side="before"><b /><span>{row.text}</span></div>
              <div className="agents-diff-cell" data-side="after" data-context-dup=""><b /><span>{row.text}</span></div>
            </div>;
          }
          return <div key={index} className="agents-diff-row">
            <SideCell side="before" cell={row.before} />
            <SideCell side="after" cell={row.after} />
          </div>;
        })}
      </div>
    </Fragment>)}
  </div>;
}
