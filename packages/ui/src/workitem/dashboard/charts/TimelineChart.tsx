import { useState } from 'react';
import { formatDuration } from '../../../kit/format.ts';
import { clockText } from './buckets.ts';
import { HourAxis, interactiveProps, PlotBox, StepStrip } from './PlotChrome.tsx';
import { ceilToHour, packTimelineLanes, round1 } from './scale.ts';
import { useChartTip } from './Tooltip.tsx';
import { usePlotWidth } from './usePlotWidth.ts';
import './charts.css';

const HOUR_MS = 3_600_000;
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
  durationText?: string;
}

export interface TimelineGroup { id: string; name: string; items: readonly TimelineItem[] }

export interface TimelineChartProps {
  groups: readonly TimelineGroup[];
  from: number;
  now: number;
  phone?: boolean;
  width?: number;
  label?: string;
  onSelectItem?: (item: TimelineItem, group: TimelineGroup) => void;
  onSelectGroup?: (group: TimelineGroup) => void;
  onSelectSlot?: (at: number, active: TimelineItem[]) => void;
}

const workEndOf = (item: TimelineItem, now: number) => item.workedEnd ?? item.end ?? now;

export function TimelineChart({
  groups, from, now, phone = false, width: fixedWidth, label = '今天的时间轴', onSelectItem, onSelectGroup, onSelectSlot,
}: TimelineChartProps) {
  const { ref, width } = usePlotWidth(fixedWidth);
  const { state, bind } = useChartTip();
  const [expanded, setExpanded] = useState(false);

  const visible = groups
    .map(group => ({ ...group, items: group.items.filter(item => item.end === undefined || item.end > from) }))
    .filter(group => group.items.length > 0);
  const shown = phone && !expanded ? visible.slice(0, PHONE_LIMIT) : visible;
  const hiddenCount = visible.length - shown.length;

  const to = Math.max(from + HOUR_MS, ceilToHour(now));
  const left = phone ? 62 : 128;
  const right = Math.max(left + 40, width - 6);
  const bar = phone ? 8 : 9;
  const x = (ms: number) => left + ((ms - from) / (to - from)) * (right - left);

  const spans = visible.flatMap(g => g.items).map(item => ({ start: item.start, end: workEndOf(item, now), item }));
  let cursorY = 88;
  const rows = shown.map(group => {
    const packed = packTimelineLanes(group.items.map(item => ({ start: item.start, end: item.end ?? now, item })));
    const lanes = packed.reduce((max, entry) => Math.max(max, entry.lane + 1), 1);
    const high = Math.max(28, lanes * (bar + 3) + 15);
    const y = cursorY;
    cursorY += high;
    const live = group.items.filter(item => item.state === 'running').length;
    return { group, packed, y, high, live };
  });

  const bottom = cursorY;
  const every = (to - from) / HOUR_MS < 9 ? (phone ? 2 : 1) : phone ? 4 : 2;
  const onSlot = onSelectSlot ? (at: number, active: typeof spans) => onSelectSlot(at, active.map(a => a.item)) : undefined;

  return (
    <>
      <PlotBox boxRef={ref} width={width} height={bottom + 24} label={label} tip={state}>
        <HourAxis from={from} to={to} every={every} left={left} right={right} labelY={bottom + 17} gridTop={74} gridBottom={bottom} x={x} />
        <line className="base" x1={0} x2={round1(right)} y1={88} y2={88} />
        <text className="name" x={0} y={46}>{phone ? '同时在跑' : '同时在跑几个'}</text>
        <StepStrip spans={spans} from={from} to={to} now={now} x={x} top={8} bottom={74} crossBottom={bottom} bind={bind} onSelect={onSlot} />
        {rows.map(({ group, packed, y, high, live }) => (
          <g key={group.id}>
            <g
              className="zone band"
              {...bind({ title: group.name, rows: [{ tone: 'c1', label: '今天跑了', value: `${group.items.length} 次` }, { tone: 'c1', label: '正在跑', value: `${live} 个` }] })}
              {...interactiveProps(`只看${group.name}`, onSelectGroup ? () => onSelectGroup(group) : undefined)}
            >
              <rect className="hit" x={0} y={y} width={left - 8} height={high} />
              <text className="name" x={0} y={round1(y + high / 2 + 4)}>{group.name}</text>
              {!phone && <text className="ax" x={left - 16} y={round1(y + high / 2 + 4)} textAnchor="end">{group.items.length}</text>}
            </g>
            <line className="grid" x1={0} x2={round1(right)} y1={y + high} y2={y + high} />
            {packed.map(({ item: { item }, lane }) => {
              const stop = item.end ?? now;
              const begin = Math.max(from, item.start);
              const worked = workEndOf(item, now);
              const top = y + 9 + lane * (bar + 3);
              const when = `${clockText(item.start)}${item.end === undefined ? ' 起' : `–${clockText(item.end)}`}`;
              const duration = item.durationText ?? formatDuration(Math.max(0, worked - item.start), true);
              const tip = {
                title: item.title,
                rows: [{ tone: item.state === 'failed' ? ('bad' as const) : ('c1' as const), label: `${group.name}${item.step ? ` · ${item.step}` : ''}`, value: duration }],
                foot: item.state === 'awaiting' && item.waitText ? `${when} · ${item.waitText}` : when,
              };
              return (
                <g key={item.id} className="zone dash-run-bar" data-state={item.state} {...bind(tip)} {...interactiveProps(`${group.name}：${item.title}`, onSelectItem ? () => onSelectItem(item, group) : undefined)}>
                  <rect className="hit" x={round1(x(begin) - 2)} y={top - 2} width={round1(Math.max(12, x(stop) - x(begin) + 4))} height={bar + 4} />
                  <rect className="run" x={round1(x(begin))} y={top} width={round1(Math.max(3, x(worked) - x(begin) - 1))} height={bar} rx={3} />
                  {item.state === 'awaiting' && <rect className="hold" x={round1(x(worked) + 1)} y={top} width={round1(Math.max(3, x(now) - x(worked) - 1))} height={bar} rx={3} />}
                </g>
              );
            })}
          </g>
        ))}
        <line className="now" x1={round1(x(now))} x2={round1(x(now))} y1={8} y2={bottom} />
      </PlotBox>
      {hiddenCount > 0 && (
        <button type="button" className="dash-timeline-more" onClick={() => setExpanded(true)}>{`全部（还有 ${hiddenCount} 个）`}</button>
      )}
    </>
  );
}
