import { useState } from 'react';
import { clockText, formatDuration } from '../../../kit/format.ts';
import { HourAxis, interactiveProps, PlotSvg, SlotZones, StepArea } from './PlotChrome.tsx';
import { ceilToHour, HOUR_MS, packTimelineLanes, round1 } from './scale.ts';
import { useChartTipBind } from './Tooltip.tsx';
import { usePlotWidth } from './usePlotWidth.ts';
import './charts.css';

const PHONE_LIMIT = 8;

export type TimelineState = 'running' | 'awaiting' | 'done' | 'failed' | 'stopped' | 'broken';

export interface TimelineItem {
  id: string;
  title: string;
  start: number;
  end?: number;
  workedEnd?: number;
  state: TimelineState;
  step?: string;
  waitText?: string;
}

export interface TimelineGroup {
  id: string;
  name: string;
  count?: number;
  items: readonly TimelineItem[];
}

export interface TimelineChartProps {
  groups: readonly TimelineGroup[];
  from: number;
  now: number;
  phone?: boolean;
  onSelectItem?: (item: TimelineItem, group: TimelineGroup) => void;
  onSelectGroup?: (group: TimelineGroup) => void;
  onSelectSlot?: (at: number, active: TimelineItem[]) => void;
}

interface TimelineLayout {
  from: number;
  now: number;
  left: number;
  right: number;
  bar: number;
  phone: boolean;
  x: (ms: number) => number;
}

const workEndOf = (item: TimelineItem, now: number) => item.workedEnd ?? item.end ?? now;

function TimelineRunBar({ item, group, lane, rowY, layout, onSelect }: {
  item: TimelineItem;
  group: TimelineGroup;
  lane: number;
  rowY: number;
  layout: TimelineLayout;
  onSelect?: (item: TimelineItem, group: TimelineGroup) => void;
}) {
  const bind = useChartTipBind();
  const { from, now, bar, x } = layout;
  const stop = item.end ?? now;
  const begin = Math.max(from, item.start);
  const worked = workEndOf(item, now);
  const top = rowY + 9 + lane * (bar + 3);
  const when = `${clockText(item.start)}${item.end === undefined ? ' 起' : `–${clockText(item.end)}`}`;
  const duration = formatDuration(Math.max(0, worked - item.start), true);
  const tip = {
    title: item.title,
    rows: [{
      tone: item.state === 'failed' ? ('bad' as const) : ('c1' as const),
      label: `${group.name}${item.step ? ` · ${item.step}` : ''}`,
      value: duration,
    }],
    foot: item.state === 'awaiting' && item.waitText ? `${when} · ${item.waitText}` : when,
  };
  const onClick = onSelect ? () => onSelect(item, group) : undefined;
  const hitW = round1(Math.max(12, x(stop) - x(begin) + 4));
  const runW = round1(Math.max(3, x(worked) - x(begin) - 1));
  const holdW = round1(Math.max(3, x(now) - x(worked) - 1));

  return (
    <g className="zone dash-run-bar" data-state={item.state} {...bind(tip)}
      {...interactiveProps(`${group.name}：${item.title}`, onClick)}>
      <rect className="hit" x={round1(x(begin) - 2)} y={top - 2} width={hitW} height={bar + 4} />
      <rect className="run" x={round1(x(begin))} y={top} width={runW} height={bar} rx={3} />
      {item.state === 'awaiting' && item.workedEnd !== undefined && (
        <rect className="hold" x={round1(x(worked) + 1)} y={top} width={holdW} height={bar} rx={3} />
      )}
    </g>
  );
}

function TimelineAgentRow({ group, packed, y, high, layout, onSelectGroup, onSelectItem }: {
  group: TimelineGroup;
  packed: { item: { item: TimelineItem }; lane: number }[];
  y: number;
  high: number;
  layout: TimelineLayout;
  onSelectGroup?: (group: TimelineGroup) => void;
  onSelectItem?: (item: TimelineItem, group: TimelineGroup) => void;
}) {
  const bind = useChartTipBind();
  const { left, right, phone } = layout;
  const count = group.count ?? group.items.length;
  const live = group.items.filter(item => item.state === 'running').length;
  const tip = {
    title: group.name,
    rows: [
      { tone: 'c1' as const, label: '今天跑了', value: `${count} 次` },
      { tone: 'c1' as const, label: '正在跑', value: `${live} 个` },
    ],
  };
  const onClick = onSelectGroup ? () => onSelectGroup(group) : undefined;
  const textY = round1(y + high / 2 + 4);

  return (
    <g>
      <g className="zone band" {...bind(tip)} {...interactiveProps(`只看${group.name}`, onClick)}>
        <rect className="hit" x={0} y={y} width={left - 8} height={high} />
        <text className="name" x={0} y={textY}>{group.name}</text>
        {!phone && <text className="ax" x={left - 16} y={textY} textAnchor="end">{count}</text>}
      </g>
      <line className="grid" x1={0} x2={round1(right)} y1={y + high} y2={y + high} />
      {packed.map(({ item: { item }, lane }) => (
        <TimelineRunBar
          key={item.id}
          item={item}
          group={group}
          lane={lane}
          rowY={y}
          layout={layout}
          onSelect={onSelectItem}
        />
      ))}
    </g>
  );
}

export function TimelineChart({
  groups, from, now, phone = false, onSelectItem, onSelectGroup, onSelectSlot,
}: TimelineChartProps) {
  const { ref, width } = usePlotWidth();
  const [expanded, setExpanded] = useState(false);

  const visible = groups
    .map(group => ({ ...group, items: group.items.filter(item => item.end === undefined || item.end > from) }))
    .filter(group => group.items.length > 0);
  const shown = phone && !expanded ? visible.slice(0, PHONE_LIMIT) : visible;
  const hiddenCount = visible.length - shown.length;

  const to = ceilToHour(now);
  const left = phone ? 62 : 128;
  const right = width - 6;
  const bar = phone ? 8 : 9;
  const x = (ms: number) => left + ((ms - from) / (to - from)) * (right - left);
  const layout: TimelineLayout = { from, now, left, right, bar, phone, x };

  const spans = visible.flatMap(g => g.items).map(item => ({ start: item.start, end: workEndOf(item, now), item }));
  let cursorY = 88;
  const rows = shown.map(group => {
    const packed = packTimelineLanes(group.items.map(item => ({ start: item.start, end: item.end ?? now, item })));
    const lanes = packed.reduce((max, entry) => Math.max(max, entry.lane + 1), 1);
    const high = Math.max(28, lanes * (bar + 3) + 15);
    const y = cursorY;
    cursorY += high;
    return { group, packed, y, high };
  });

  const bottom = cursorY;
  const every = (to - from) / HOUR_MS < 9 ? (phone ? 2 : 1) : phone ? 4 : 2;
  const onSlot = onSelectSlot
    ? (at: number, active: typeof spans) => onSelectSlot(at, active.map(entry => entry.item))
    : undefined;

  return (
    <>
      <PlotSvg boxRef={ref} width={width} height={bottom + 24} label="今天的时间轴">
        <HourAxis from={from} to={to} every={every} left={left} right={right} labelY={bottom + 17}
          gridTop={74} gridBottom={bottom} x={x} />
        <line className="base" x1={0} x2={round1(right)} y1={88} y2={88} />
        <text className="name" x={0} y={46}>{phone ? '同时在跑' : '同时在跑几个'}</text>
        <StepArea spans={spans} from={from} now={now} x={x} top={8} bottom={74} />
        <SlotZones spans={spans} from={from} to={to} now={now} x={x} top={6} bottom={74}
          crossBottom={bottom} onSelect={onSlot} />
        {rows.map(row => (
          <TimelineAgentRow
            key={row.group.id}
            group={row.group}
            packed={row.packed}
            y={row.y}
            high={row.high}
            layout={layout}
            onSelectGroup={onSelectGroup}
            onSelectItem={onSelectItem}
          />
        ))}
        <line className="now" x1={round1(x(now))} x2={round1(x(now))} y1={8} y2={bottom} />
      </PlotSvg>
      {hiddenCount > 0 && (
        <button type="button" className="dash-timeline-more" onClick={() => setExpanded(true)}>
          {`全部（还有 ${hiddenCount} 个）`}
        </button>
      )}
    </>
  );
}
