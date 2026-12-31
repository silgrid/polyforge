import { useState } from 'react';
import { formatDuration } from '../../../kit/format.ts';
import { clockText } from './buckets.ts';
import { interactiveProps, StepArea } from './PlotChrome.tsx';
import { ceilToHour, concurrencySteps, hourTicks, packTimelineLanes, round1 } from './scale.ts';
import { ChartBubble, useChartTip } from './Tooltip.tsx';
import { usePlotWidth } from './usePlotWidth.ts';
import './charts.css';

const HOUR_MS = 3_600_000;
const ZONE_MS = 20 * 60_000;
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

export interface TimelineGroup {
  id: string;
  name: string;
  items: readonly TimelineItem[];
}

export interface TimelineChartProps {
  groups: readonly TimelineGroup[];
  from: number;
  now: number;
  phone?: boolean;
  maxGroups?: number;
  width?: number;
  label?: string;
  onSelectItem?: (item: TimelineItem, group: TimelineGroup) => void;
  onSelectGroup?: (group: TimelineGroup) => void;
  onSelectSlot?: (at: number, active: TimelineItem[]) => void;
}

function itemWorkEnd(item: TimelineItem, now: number): number {
  if (item.workedEnd !== undefined) return item.workedEnd;
  return item.end ?? now;
}

export function TimelineChart({
  groups,
  from,
  now,
  phone = false,
  maxGroups,
  width: fixedWidth,
  label = '今天的时间轴',
  onSelectItem,
  onSelectGroup,
  onSelectSlot,
}: TimelineChartProps) {
  const { ref, width } = usePlotWidth(fixedWidth);
  const { state, bind } = useChartTip();
  const [expanded, setExpanded] = useState(false);

  const visibleGroups = groups
    .map(group => ({
      ...group,
      items: group.items.filter(item => item.end === undefined || item.end > from),
    }))
    .filter(group => group.items.length > 0);

  const limit = maxGroups ?? (phone ? PHONE_LIMIT : undefined);
  const shownGroups = limit && !expanded ? visibleGroups.slice(0, limit) : visibleGroups;
  const hiddenCount = visibleGroups.length - shownGroups.length;

  const to = Math.max(from + HOUR_MS, ceilToHour(now));
  const left = phone ? 62 : 128;
  const right = Math.max(left + 40, width - 6);
  const barHeight = phone ? 8 : 9;
  const x = (ms: number) => left + ((ms - from) / (to - from)) * (right - left);

  const allItems = visibleGroups.flatMap(group => group.items);
  const spans = allItems.map(item => ({ start: item.start, end: itemWorkEnd(item, now), item }));
  const steps = concurrencySteps(spans, from, now);

  let cursorY = 88;
  const laidOut = shownGroups.map(group => {
    const packed = packTimelineLanes(
      group.items.map(item => ({
        start: item.start,
        end: item.end ?? now,
        item,
      })),
    );
    const laneCount = packed.reduce((max, entry) => Math.max(max, entry.lane + 1), 1);
    const high = Math.max(28, laneCount * (barHeight + 3) + 15);
    const y = cursorY;
    cursorY += high;
    const liveCount = group.items.filter(item => item.state === 'running').length;
    return { group, packed, y, high, liveCount };
  });

  const bodyBottom = cursorY;
  const svgHeight = bodyBottom + 24;
  const hours = (to - from) / HOUR_MS;
  const every = hours < 9 ? (phone ? 2 : 1) : phone ? 4 : 2;
  const ticks = hourTicks(from, to, every);

  const zones: { start: number; end: number; at: number; active: TimelineItem[] }[] = [];
  for (let slot = from; slot < now; slot += ZONE_MS) {
    const end = Math.min(slot + ZONE_MS, to);
    const at = Math.min(slot + ZONE_MS / 2, now);
    const active = spans.filter(entry => entry.start <= at && entry.end >= at).map(entry => entry.item);
    zones.push({ start: slot, end, at, active });
  }

  return (
    <div ref={ref} className="dash-plot-box">
      <svg
        className="dash-plot"
        viewBox={`0 0 ${round1(width)} ${round1(svgHeight)}`}
        width={round1(width)}
        height={round1(svgHeight)}
        role="group"
        aria-label={label}
      >
        {ticks.map(t => {
          const tx = x(t);
          const anchor = tx < left + 18 ? 'start' : tx > right - 18 ? 'end' : 'middle';
          return (
            <g key={t}>
              <line className="grid" x1={round1(tx)} x2={round1(tx)} y1={74} y2={bodyBottom} />
              <text className="ax" x={round1(tx)} y={round1(bodyBottom + 17)} textAnchor={anchor}>
                {clockText(t)}
              </text>
            </g>
          );
        })}
        <line className="base" x1={0} x2={round1(right)} y1={88} y2={88} />
        <text className="name" x={0} y={46}>
          {phone ? '同时在跑' : '同时在跑几个'}
        </text>
        <StepArea steps={steps} from={from} now={now} x={x} top={8} bottom={74} />
        {zones.map(zone => {
          const clock = clockText(zone.at);
          const tip = {
            title: clock,
            rows: [{ tone: 'c1' as const, label: '同时在跑', value: `${zone.active.length} 个` }],
          };
          const clickable = Boolean(onSelectSlot) && zone.active.length > 0;
          return (
            <g
              key={zone.start}
              className="zone zone-line"
              {...bind(tip)}
              {...interactiveProps(`${clock} 在跑的`, clickable ? () => onSelectSlot?.(zone.at, zone.active) : undefined)}
            >
              <rect
                className="hit"
                x={round1(x(zone.start))}
                y={6}
                width={round1(Math.max(1, x(zone.end) - x(zone.start)))}
                height={68}
              />
              <line className="cross" x1={round1(x(zone.at))} x2={round1(x(zone.at))} y1={8} y2={bodyBottom} />
            </g>
          );
        })}
        {laidOut.map(({ group, packed, y, high, liveCount }) => {
          const groupTip = {
            title: group.name,
            rows: [
              { tone: 'c1' as const, label: '今天跑了', value: `${group.items.length} 次` },
              { tone: 'c1' as const, label: '正在跑', value: `${liveCount} 个` },
            ],
          };
          return (
            <g key={group.id}>
              <g
                className="zone band"
                {...bind(groupTip)}
                {...interactiveProps(`只看${group.name}`, onSelectGroup ? () => onSelectGroup(group) : undefined)}
              >
                <rect className="hit" x={0} y={y} width={left - 8} height={high} />
                <text className="name" x={0} y={round1(y + high / 2 + 4)}>
                  {group.name}
                </text>
                {!phone && (
                  <text className="ax" x={left - 16} y={round1(y + high / 2 + 4)} textAnchor="end">
                    {group.items.length}
                  </text>
                )}
              </g>
              <line className="grid" x1={0} x2={round1(right)} y1={y + high} y2={y + high} />
              {packed.map(({ item: entry, lane }) => {
                const { item } = entry;
                const stop = item.end ?? now;
                const begin = Math.max(from, item.start);
                const worked = itemWorkEnd(item, now);
                const top = y + 9 + lane * (barHeight + 3);
                const wide = Math.max(3, x(worked) - x(begin) - 1);
                const when = `${clockText(item.start)}${item.end === undefined ? ' 起' : `–${clockText(item.end)}`}`;
                const duration = item.durationText ?? formatDuration(Math.max(0, worked - item.start), true);
                const foot = item.state === 'awaiting' && item.waitText ? `${when} · ${item.waitText}` : when;
                const tip = {
                  title: item.title,
                  rows: [{
                    tone: item.state === 'failed' ? ('bad' as const) : ('c1' as const),
                    label: `${group.name}${item.step ? ` · ${item.step}` : ''}`,
                    value: duration,
                  }],
                  foot,
                };
                return (
                  <g
                    key={item.id}
                    className="zone dash-run-bar"
                    data-state={item.state}
                    {...bind(tip)}
                    {...interactiveProps(
                      `${group.name}：${item.title}`,
                      onSelectItem ? () => onSelectItem(item, group) : undefined,
                    )}
                  >
                    <rect
                      className="hit"
                      x={round1(x(begin) - 2)}
                      y={top - 2}
                      width={round1(Math.max(12, x(stop) - x(begin) + 4))}
                      height={barHeight + 4}
                    />
                    <rect className="run" x={round1(x(begin))} y={top} width={round1(wide)} height={barHeight} rx={3} />
                    {item.state === 'awaiting' && (
                      <rect
                        className="hold"
                        x={round1(x(worked) + 1)}
                        y={top}
                        width={round1(Math.max(3, x(now) - x(worked) - 1))}
                        height={barHeight}
                        rx={3}
                      />
                    )}
                  </g>
                );
              })}
            </g>
          );
        })}
        <line className="now" x1={round1(x(now))} x2={round1(x(now))} y1={8} y2={bodyBottom} />
      </svg>
      {hiddenCount > 0 && (
        <button type="button" className="dash-timeline-more" onClick={() => setExpanded(true)}>
          {`全部（还有 ${hiddenCount} 个）`}
        </button>
      )}
      <ChartBubble state={state} />
    </div>
  );
}
