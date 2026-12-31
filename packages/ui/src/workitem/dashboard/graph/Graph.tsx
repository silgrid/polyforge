import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { layoutGraph, litIds } from './layout.ts';
import type { GraphLayout, GraphPick, LayoutEdge, LayoutNode, LinksReply } from './types.ts';
import './graph.css';

export type RelationGraphProps = {
  data: LinksReply;
  width?: number;
  compact?: boolean;
  pick?: string | null;
  onPick?: (pick: GraphPick) => void;
  showAll?: boolean;
  onShowAllChange?: (showAll: boolean) => void;
  asTable?: boolean;
  emptyText?: string;
  label?: string;
};

type TipRow = { color: 'c1' | 'c2'; label: string; value: string };
type TipState = { title: string; rows: TipRow[]; x: number; y: number };

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function edgeUnit(edge: LayoutEdge): string {
  return edge.kind === 'letter' ? `${edge.count} 封` : `${edge.count} 次`;
}

function edgeTitle(edge: LayoutEdge, nameOf: Map<string, string>): string {
  const from = nameOf.get(edge.from) ?? edge.from;
  const to = nameOf.get(edge.to) ?? edge.to;
  return edge.kind === 'letter' ? `${from} ↔ ${to}` : `${from} → ${to}`;
}

function nodeUnit(node: LayoutNode): string {
  return `${node.count} 次`;
}

function initialOf(name: string): string {
  return Array.from(name)[0] ?? '?';
}

function activateOnKey(event: KeyboardEvent, run: () => void): void {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    run();
  }
}

export function RelationTable({
  layout,
  pick,
  onPick,
  hidden,
}: {
  layout: GraphLayout;
  pick?: string | null;
  onPick?: (pick: GraphPick) => void;
  hidden?: boolean;
}) {
  const edgeById = useMemo(() => new Map(layout.edges.map(edge => [edge.id, edge])), [layout.edges]);
  const tableClass = hidden ? 'graph-sr' : 'graph-table';

  return (
    <table className={tableClass} aria-label="协作关系明细表">
      <thead>
        <tr>
          <th scope="col">来源</th>
          <th scope="col">去向</th>
          <th scope="col">类型</th>
          <th scope="col">次数</th>
          <th scope="col">正在跑</th>
        </tr>
      </thead>
      <tbody>
        {layout.table.map(row => {
          const edge = edgeById.get(row.id);
          const selected = pick === row.id;
          return (
            <tr key={row.id} data-picked={selected ? '' : undefined}>
              <td>{row.fromName}</td>
              <td>{row.toName}</td>
              <td>{row.kind === 'letter' ? '写信' : '派活'}</td>
              <td>{row.kind === 'letter' ? `${row.count} 封` : `${row.count} 次`}</td>
              <td>
                {onPick && edge && !hidden ? (
                  <button
                    type="button"
                    className="graph-table-pick"
                    aria-pressed={selected}
                    onClick={() => onPick(selected ? null : { kind: 'edge', edge })}
                  >
                    {row.live > 0 ? `${row.live} 个` : '查看'}
                  </button>
                ) : (
                  row.live > 0 ? `${row.live} 个` : '—'
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function NodeBody({ node, small }: { node: LayoutNode; small: boolean }) {
  const mid = node.h / 2;
  const beatY = node.kind === 'agent' && !node.grouped ? mid - 8 : mid;
  const signal = node.live > 0 ? (
    <circle className="graph-beat" cx={round1(node.w - 11)} cy={round1(beatY)} r="3.5" />
  ) : null;

  if (node.kind === 'person' && !node.grouped) {
    if (small) {
      const cx = round1(node.w / 2);
      return (
        <>
          <circle className="graph-who" cx={cx} cy="15" r="14" />
          <text className="graph-who-text" x={cx} y="19.5" textAnchor="middle">{initialOf(node.name)}</text>
          <text className="graph-tiny" x={cx} y="43" textAnchor="middle">{node.label}</text>
        </>
      );
    }
    return (
      <>
        <rect className="graph-box" width={node.w} height={node.h} rx={round1(node.h / 2)} />
        <circle className="graph-who" cx="20" cy={round1(mid)} r="15" />
        <text className="graph-who-text" x="20" y={round1(mid + 4.5)} textAnchor="middle">{initialOf(node.name)}</text>
        <text className="graph-node-name" x="42" y={round1(mid - 2)}>{node.label}</text>
        <text className="graph-tiny" x="42" y={round1(mid + 13)}>{nodeUnit(node)}</text>
      </>
    );
  }

  if (node.kind === 'agent' && !node.grouped) {
    return (
      <>
        <rect className="graph-box" width={node.w} height={node.h} rx="8" />
        {small ? (
          <>
            <text className="graph-node-name" x="9" y={round1(mid - 2)}>{node.label}</text>
            <text className="graph-tiny" x="9" y={round1(mid + 12)}>{nodeUnit(node)}</text>
          </>
        ) : (
          <>
            <rect className="graph-tile" x="8" y={round1(mid - 12)} width="24" height="24" rx="6" />
            <text className="graph-tile-text" x="20" y={round1(mid + 4.5)} textAnchor="middle">{initialOf(node.name)}</text>
            <text className="graph-node-name" x="40" y={round1(mid - 2)}>{node.label}</text>
            <text className="graph-tiny" x="40" y={round1(mid + 13)}>{nodeUnit(node)}</text>
          </>
        )}
        {signal}
      </>
    );
  }

  if (node.kind === 'timer' || node.grouped) {
    const rx = round1(Math.min(12, node.h / 2));
    return (
      <>
        <rect className="graph-box" data-soft="" width={node.w} height={node.h} rx={rx} />
        <text className="graph-tiny" x={small ? 9 : 12} y={round1(mid + 4)}>{node.label}</text>
        {!small && node.count > 0 && (
          <text className="graph-tiny" x={round1(node.w - (node.live > 0 ? 22 : 12))} y={round1(mid + 4)} textAnchor="end">
            {node.count}
          </text>
        )}
        {signal}
      </>
    );
  }

  return (
    <>
      <rect className="graph-box" width={node.w} height={node.h} rx="8" />
      <text className="graph-node-name" x={small ? 9 : 12} y={round1(mid + 4.5)}>{node.label}</text>
      {!small && node.count > 0 && (
        <text className="graph-tiny" x={round1(node.w - (node.live > 0 ? 22 : 12))} y={round1(mid + 4.5)} textAnchor="end">
          {node.count}
        </text>
      )}
      {signal}
    </>
  );
}

function EdgeMark({
  edge,
  nameOf,
  lit,
  pick,
  peekId,
  onSelect,
  onPeek,
  onTip,
  onLeave,
}: {
  edge: LayoutEdge;
  nameOf: Map<string, string>;
  lit: ReadonlySet<string> | null;
  pick: string | null;
  peekId: string | null;
  onSelect: (edge: LayoutEdge) => void;
  onPeek: (id: string) => void;
  onTip: (event: PointerEvent, title: string, rows: TipRow[]) => void;
  onLeave: () => void;
}) {
  const isLit = lit ? lit.has(edge.id) : null;
  if (edge.faint && !isLit) {
    return <path className="graph-edge-faint" data-kind={edge.kind} d={edge.path} />;
  }
  const near = peekId !== null && (peekId === edge.id || peekId === edge.from || peekId === edge.to);
  const title = edgeTitle(edge, nameOf);
  const unit = edgeUnit(edge);
  const rows: TipRow[] = [
    { color: edge.kind === 'letter' ? 'c2' : 'c1', label: edge.kind === 'letter' ? '写信' : '派活', value: unit },
  ];
  if (edge.live > 0) {
    rows.push({ color: 'c1', label: '正在跑', value: `${edge.live} 个` });
  }
  return (
    <g
      className="graph-edge"
      data-kind={edge.kind}
      data-lit={isLit === null ? undefined : String(isLit)}
      data-live={edge.live > 0 ? '' : undefined}
      data-near={near ? '' : undefined}
      tabIndex={0}
      role="button"
      aria-label={`${title}，${unit}`}
      aria-pressed={pick === edge.id}
      onClick={() => onSelect(edge)}
      onKeyDown={event => activateOnKey(event, () => onSelect(edge))}
      onPointerEnter={event => {
        onPeek(edge.id);
        onTip(event, title, rows);
      }}
      onPointerMove={event => onTip(event, title, rows)}
      onPointerLeave={onLeave}
    >
      <path className="graph-edge-hit" d={edge.path} strokeWidth={round1(Math.max(12, edge.thick + 4))} />
      <path className="graph-edge-line" d={edge.path} strokeWidth={edge.thick} />
    </g>
  );
}

function NodeMark({
  node,
  small,
  lit,
  pick,
  onSelect,
  onPeek,
  onTip,
  onLeave,
}: {
  node: LayoutNode;
  small: boolean;
  lit: ReadonlySet<string> | null;
  pick: string | null;
  onSelect: (node: LayoutNode) => void;
  onPeek: (id: string) => void;
  onTip: (event: PointerEvent, title: string, rows: TipRow[]) => void;
  onLeave: () => void;
}) {
  const isLit = lit ? lit.has(node.id) : null;
  const unit = nodeUnit(node);
  const verb = node.kind === 'agent' ? '跑了' : '派了';
  const rows: TipRow[] = [{ color: 'c1', label: verb, value: unit }];
  if (node.live > 0) {
    rows.push({ color: 'c1', label: '正在跑', value: `${node.live} 个` });
  }
  return (
    <g
      className="graph-node"
      data-kind={node.kind}
      data-grouped={node.grouped ? '' : undefined}
      data-lit={isLit === null ? undefined : String(isLit)}
      data-picked={pick === node.id ? '' : undefined}
      transform={`translate(${node.x} ${node.y})`}
      tabIndex={0}
      role="button"
      aria-label={`${node.name}，${unit}`}
      aria-pressed={pick === node.id}
      onClick={() => onSelect(node)}
      onKeyDown={event => activateOnKey(event, () => onSelect(node))}
      onPointerEnter={event => {
        onPeek(node.id);
        onTip(event, node.name, rows);
      }}
      onPointerMove={event => onTip(event, node.name, rows)}
      onPointerLeave={onLeave}
    >
      <NodeBody node={node} small={small} />
    </g>
  );
}

function TipBubble({ tip }: { tip: TipState }) {
  const left = Math.max(8, tip.x + 14);
  const top = Math.max(8, tip.y + 14);
  return (
    <div className="graph-bubble" style={{ left: `${left}px`, top: `${top}px` }} role="status">
      <strong>{tip.title}</strong>
      {tip.rows.map((row, index) => (
        <div key={index}>
          <i style={{ background: `var(--${row.color})` }} />
          <b>{row.value}</b>
          <span>{row.label}</span>
        </div>
      ))}
    </div>
  );
}

function orderFaintFirst(list: LayoutEdge[]): LayoutEdge[] {
  return [...list.filter(edge => edge.faint), ...list.filter(edge => !edge.faint)];
}

export function RelationGraph({
  data,
  width: fixedWidth,
  compact = false,
  pick: controlledPick,
  onPick,
  showAll: controlledShowAll,
  onShowAllChange,
  asTable = false,
  emptyText = '这段时间没有派活，也没有写信。',
  label = '谁派了谁，谁给谁写信',
}: RelationGraphProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>(fixedWidth ?? 720);
  const [innerPick, setInnerPick] = useState<string | null>(null);
  const [innerShowAll, setInnerShowAll] = useState<boolean>(false);
  const [peekId, setPeekId] = useState<string | null>(null);
  const [tip, setTip] = useState<TipState | null>(null);

  const pick = controlledPick !== undefined ? controlledPick : innerPick;
  const showAll = controlledShowAll !== undefined ? controlledShowAll : innerShowAll;
  const activeWidth = fixedWidth ?? measuredWidth;

  useEffect(() => {
    if (fixedWidth !== undefined) return;
    const node = hostRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const next = Math.round(node.clientWidth);
      if (next > 0) setMeasuredWidth(next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [fixedWidth]);

  const layout = useMemo(
    () => layoutGraph(data, { width: activeWidth, showAll, compact }),
    [data, activeWidth, showAll, compact],
  );
  const lit = useMemo(() => litIds(layout, pick), [layout, pick]);
  const nameOf = useMemo(() => new Map(layout.nodes.map(node => [node.id, node.name])), [layout.nodes]);

  const applyPick = (next: GraphPick) => {
    if (controlledPick === undefined) {
      setInnerPick(next ? (next.kind === 'edge' ? next.edge.id : next.node.id) : null);
    }
    onPick?.(next);
  };

  const selectNode = (node: LayoutNode) => applyPick(pick === node.id ? null : { kind: 'node', node });
  const selectEdge = (edge: LayoutEdge) => applyPick(pick === edge.id ? null : { kind: 'edge', edge });

  const toggleShowAll = () => {
    const next = !showAll;
    if (controlledShowAll === undefined) setInnerShowAll(next);
    onShowAllChange?.(next);
  };

  const showPointerTip = (event: PointerEvent, title: string, rows: TipRow[]) => {
    if (event.pointerType === 'touch') return;
    setTip({ title, rows, x: event.clientX, y: event.clientY });
  };

  const clearHover = () => {
    setPeekId(null);
    setTip(null);
  };

  if (layout.edges.length === 0) {
    return (
      <div ref={hostRef} className="graph-root">
        <p className="graph-empty">{emptyText}</p>
      </div>
    );
  }

  if (asTable) {
    return (
      <div ref={hostRef} className="graph-root">
        <RelationTable layout={layout} pick={pick} onPick={applyPick} />
      </div>
    );
  }

  const starts = orderFaintFirst(layout.edges.filter(edge => edge.kind === 'start'));
  const letters = orderFaintFirst(layout.edges.filter(edge => edge.kind === 'letter'));
  const liveStarts = starts.filter(edge => edge.live > 0 && (!edge.faint || Boolean(lit?.has(edge.id))));

  return (
    <div ref={hostRef} className="graph-root">
      <svg
        className="graph-plot"
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        width={layout.width}
        height={layout.height}
        role="group"
        aria-label={label}
        data-graph=""
        data-peek={peekId ? '' : undefined}
      >
        <g className="graph-starts">
          {starts.map(edge => (
            <EdgeMark
              key={edge.id}
              edge={edge}
              nameOf={nameOf}
              lit={lit}
              pick={pick}
              peekId={peekId}
              onSelect={selectEdge}
              onPeek={setPeekId}
              onTip={showPointerTip}
              onLeave={clearHover}
            />
          ))}
        </g>
        <g className="graph-letters">
          {letters.map(edge => (
            <EdgeMark
              key={edge.id}
              edge={edge}
              nameOf={nameOf}
              lit={lit}
              pick={pick}
              peekId={peekId}
              onSelect={selectEdge}
              onPeek={setPeekId}
              onTip={showPointerTip}
              onLeave={clearHover}
            />
          ))}
        </g>
        <g className="graph-flows">
          {liveStarts.map((edge, index) => {
            const isLit = lit ? lit.has(edge.id) : null;
            const radius = round1(Math.max(2.2, Math.min(3.4, edge.thick * 0.6)));
            const duration = `${(2.6 + (index % 4) * 0.35).toFixed(2)}s`;
            const begin = `-${((index * 0.7) % 3).toFixed(1)}s`;
            return (
              <circle
                key={edge.id}
                className="graph-flow"
                r={radius}
                data-lit={isLit === null ? undefined : String(isLit)}
              >
                <animateMotion dur={duration} begin={begin} repeatCount="indefinite" path={edge.path} />
              </circle>
            );
          })}
        </g>
        <g className="graph-nodes">
          {layout.nodes.map(node => (
            <NodeMark
              key={node.id}
              node={node}
              small={layout.small}
              lit={lit}
              pick={pick}
              onSelect={selectNode}
              onPeek={setPeekId}
              onTip={showPointerTip}
              onLeave={clearHover}
            />
          ))}
        </g>
      </svg>

      {layout.faintableCount > 0 && (
        <div className="graph-foot">
          <button
            type="button"
            className="graph-more"
            aria-pressed={showAll}
            onClick={toggleShowAll}
          >
            {showAll ? '只看次数多的' : `看全部 ${layout.totalEdges} 条线`}
          </button>
        </div>
      )}

      <RelationTable layout={layout} hidden />
      {tip && <TipBubble tip={tip} />}
    </div>
  );
}
