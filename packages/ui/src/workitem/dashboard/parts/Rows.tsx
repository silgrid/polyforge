import type { ReactNode } from 'react';
import { Pager } from '@polyforge/ui/kit/components';

export const PAGE_SIZE = 10;

export type PageSlice<T> = { page: number; rows: T[]; more: boolean; total: number; perPage: number };

export function slicePage<T>(items: readonly T[], page: number, perPage = PAGE_SIZE): PageSlice<T> {
  const safePage = Math.min(page, Math.max(0, Math.ceil(items.length / perPage) - 1));
  const start = safePage * perPage;
  return { page: safePage, rows: items.slice(start, start + perPage), more: start + perPage < items.length, total: items.length, perPage };
}

export function TablePager<T>({ slice, onTurn }: { slice: PageSlice<T>; onTurn: (next: number) => void }) {
  if (slice.total <= slice.perPage) return null;
  return <Pager
    page={slice.page}
    shown={slice.rows.length}
    perPage={slice.perPage}
    total={String(slice.total)}
    more={slice.more}
    onTurn={onTurn}
  />;
}

export type StepTrackItem = { name?: string; state: 'next' | 'done' | 'now' | 'wait' | 'failed' | 'idle' };

export function StepTrack({ steps, idle = false }: { steps?: readonly StepTrackItem[]; idle?: boolean }) {
  if (!steps?.length) return null;
  return <span className="track" aria-hidden="true">
    {steps.map((step, index) => <i key={step.name ?? index} data-s={step.state === 'now' && idle ? 'idle' : step.state} />)}
  </span>;
}

type AgentFaceProps = {
  name: string;
  live?: boolean;
  titled?: boolean;
  large?: boolean;
};

export function AgentFace({ name, live = false, titled = false, large = false }: AgentFaceProps) {
  return <span
    className="dash-face"
    data-face={[...name][0] ?? '?'}
    data-live={live ? '' : undefined}
    data-size={large ? 'lg' : undefined}
    title={titled ? (live ? `${name}，运行中` : name) : undefined}
    aria-label={titled ? name : undefined}
    aria-hidden={titled ? undefined : true}
  />;
}

export function AgentFaces({ agents, emptyText }: { agents: readonly { name: string; live: boolean }[]; emptyText: string }) {
  return <span className="dash-faces">
    {agents.length > 0
      ? agents.map(agent => <AgentFace key={agent.name} name={agent.name} live={agent.live} titled />)
      : <small>{emptyText}</small>}
  </span>;
}

export function GridTable({ cols, columns, className, children }: {
  cols: string;
  columns: readonly string[];
  className?: string;
  children: ReactNode;
}) {
  return <div className={className ? `grid-table ${className}` : 'grid-table'} data-cols={cols}>
    <div className="gt-head">{columns.map(column => <span key={column}>{column}</span>)}</div>
    {children}
  </div>;
}

export type DoingItem = {
  key: string;
  title: string;
  meta: string;
  steps?: readonly StepTrackItem[];
  idle?: boolean;
  stepText: string;
  stepTone?: 'wait' | 'idle';
  agents: readonly { name: string; live: boolean }[];
  emptyAgents: string;
  spanText: string;
  onOpen: () => void;
};

export function DoingList({ items, className }: { items: readonly DoingItem[]; className?: string }) {
  return <ul className={className ? `doing-list ${className}` : 'doing-list'}>
    {items.map(item => <li key={item.key}>
      <button type="button" onClick={item.onOpen}>
        <span className="doing-name"><strong>{item.title}</strong><small>{item.meta}</small></span>
        <span className="doing-step">
          <StepTrack steps={item.steps} idle={item.idle} />
          <small data-wait={item.stepTone === 'wait' ? '' : undefined} data-idle={item.stepTone === 'idle' ? '' : undefined}>
            {item.stepText}
          </small>
        </span>
        <AgentFaces agents={item.agents} emptyText={item.emptyAgents} />
        <span className="doing-time">{item.spanText}</span>
      </button>
    </li>)}
  </ul>;
}
