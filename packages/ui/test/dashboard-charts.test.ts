// carries: packages/ui/src/workitem/dashboard/charts/*, packages/ui/src/kit/format.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { clockText, dateText, dayText } from '../src/kit/format.ts';
import {
  bucketCounts, bucketItems, chartCells, leadingNullBuckets,
  seriesTable, timeBuckets, timeRange, unkeptText,
} from '../src/workitem/dashboard/charts/buckets.ts';
import { harnessTone, toneVar } from '../src/workitem/dashboard/charts/colors.ts';
import {
  concurrencySteps, createFrame, HOUR_MS, hourTicks, linePath, niceTop,
  packTimelineLanes, roundedTopPath, visibleBandIndices,
} from '../src/workitem/dashboard/charts/scale.ts';

test('buckets split today by hour up to now and 7d or 30d by calendar day', { timeout: 10_000 }, () => {
  const now = new Date(2026, 11, 31, 14, 6, 0, 0).getTime();
  const today = timeBuckets('today', now);
  assert.equal(today.length, 15);
  assert.equal(today[0]!.label, '0 点');
  assert.equal(today[0]!.title, '00:00–01:00');
  assert.equal(today[14]!.label, '14 点');
  assert.equal(today[14]!.title, '14:00–15:00');

  const week = timeBuckets('7d', now);
  assert.equal(week.length, 7);
  assert.equal(week[0]!.label, '12-25');
  assert.equal(week[6]!.label, '今天');
  assert.equal(week[6]!.title, '12-31 周四');

  const month = timeBuckets('30d', now);
  assert.equal(month.length, 30);
  assert.equal(month[0]!.label, '12-02');
  assert.equal(month[29]!.label, '今天');

  const span = timeRange('7d', now);
  assert.equal(span.days, 7);
  assert.equal(span.from, week[0]!.from);
  assert.equal(span.to, now);
  assert.equal(span.beforeTo - span.before, span.to - span.from);
});

test('a DST transition day produces 23 or 25 hourly buckets and keeps daily boundaries at midnight', { timeout: 10_000 }, () => {
  const modulePath = new URL('../src/workitem/dashboard/charts/buckets.ts', import.meta.url).href;
  const script = `
    const { timeBuckets } = await import(${JSON.stringify(modulePath)});
    const spring = new Date(2026, 2, 8, 23, 30, 0, 0).getTime();
    const fall = new Date(2026, 10, 1, 23, 30, 0, 0).getTime();
    const springHours = timeBuckets('today', spring);
    const fallHours = timeBuckets('today', fall);
    const springWeek = timeBuckets('7d', new Date(2026, 2, 10, 12, 0, 0, 0).getTime());
    const fallWeek = timeBuckets('7d', new Date(2026, 10, 3, 12, 0, 0, 0).getTime());
    console.log(JSON.stringify({
      springCount: springHours.length,
      springLabels: [springHours[0].label, springHours[1].label, springHours[2].label, springHours.at(-1).label],
      fallCount: fallHours.length,
      fallLabels: [fallHours[0].label, fallHours[1].label, fallHours[2].label, fallHours.at(-1).label],
      springDayHours: (springWeek[4].to - springWeek[4].from) / 3600000,
      fallDayHours: (fallWeek[4].to - fallWeek[4].from) / 3600000,
      allMidnight: [...springWeek, ...fallWeek].every(
        b => new Date(b.from).getHours() === 0 && new Date(b.from).getMinutes() === 0,
      ),
    }));
  `;
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'America/New_York' },
    encoding: 'utf8',
  });
  const result = JSON.parse(raw);
  assert.equal(result.springCount, 23);
  assert.deepEqual(result.springLabels, ['0 点', '1 点', '3 点', '23 点']);
  assert.equal(result.fallCount, 25);
  assert.deepEqual(result.fallLabels, ['0 点', '1 点', '1 点', '23 点']);
  assert.equal(result.springDayHours, 23);
  assert.equal(result.fallDayHours, 25);
  assert.equal(result.allMidnight, true);
});

test('null marks unkept slots, chart grey-band width equals unkept table rows, and chart and table share exact values', { timeout: 10_000 }, () => {
  const now = new Date(2026, 11, 31, 14, 0, 0, 0).getTime();
  const buckets = timeBuckets('7d', now);
  const keptSince = buckets[3]!.from;

  assert.equal(dateText(keptSince), '12-28');
  assert.equal(dayText(keptSince), '12 月 28 日');
  assert.equal(clockText(now), '14:00');
  assert.equal(unkeptText(keptSince), '12 月 28 日前没记');

  const ticketTimes = [
    { at: buckets[0]!.from + HOUR_MS },
    { at: buckets[3]!.from + HOUR_MS },
    { at: buckets[3]!.from + 2 * HOUR_MS },
    { at: buckets[6]!.from + HOUR_MS },
  ];
  const taskTimes = [
    { at: buckets[1]!.from + HOUR_MS },
    { at: buckets[4]!.from + HOUR_MS },
    { at: buckets[6]!.from + 2 * HOUR_MS },
  ];

  const allKeptSinceSeries = [
    { name: '票', color: 'c1' as const, values: bucketCounts(buckets, ticketTimes, item => item.at, keptSince) },
    { name: '任务', color: 'c3' as const, values: bucketCounts(buckets, taskTimes, item => item.at, keptSince) },
  ];
  const allUnkeptTable = seriesTable(buckets, allKeptSinceSeries);
  const unkeptRows = allUnkeptTable.rows.filter(row => row.slice(1).every(cell => cell === '无记录')).length;
  assert.equal(leadingNullBuckets(buckets.length, allKeptSinceSeries), unkeptRows);
  assert.equal(unkeptRows, 3);

  const ticketValues = bucketCounts(buckets, ticketTimes, item => item.at);
  const taskValues = bucketCounts(buckets, taskTimes, item => item.at, keptSince);
  assert.deepEqual(ticketValues, [1, 0, 0, 2, 0, 0, 1]);
  assert.deepEqual(taskValues, [null, null, null, 0, 1, 0, 1]);

  const grouped = bucketItems(buckets, ticketTimes, item => item.at);
  assert.equal(grouped[3]!.length, 2);
  assert.equal(grouped[4]!.length, 0);

  const mixedSeries = [
    { name: '票', color: 'c1' as const, values: ticketValues },
    { name: '任务', color: 'c3' as const, values: taskValues },
  ];
  assert.equal(leadingNullBuckets(buckets.length, mixedSeries), 0);
  const cells = chartCells(buckets, mixedSeries);
  const table = seriesTable(buckets, mixedSeries);
  assert.deepEqual(table.headers, ['时间', '票', '任务']);
  assert.equal(table.rows.length, buckets.length);
  for (let i = 0; i < buckets.length; i++) {
    assert.equal(table.rows[i]![0], buckets[i]!.title);
    assert.equal(table.rows[i]![1], cells[i]![0]!.text);
    assert.equal(table.rows[i]![2], cells[i]![1]!.text);
  }
  assert.equal(table.rows[0]![2], '无记录');
  assert.equal(table.rows[2]![2], '无记录');
  assert.equal(table.rows[3]![2], '0');
  assert.equal(table.rows[4]![2], '1');
});

test('chart scaling, concurrency peaks, timeline lane packing and geometry stay deterministic', { timeout: 10_000 }, () => {
  assert.deepEqual(niceTop(0), { top: 4, step: 2 });
  assert.deepEqual(niceTop(3), { top: 4, step: 2 });
  assert.deepEqual(niceTop(17), { top: 20, step: 5 });

  const frame = createFrame(480, 220, 17);
  assert.equal(frame.y(0), frame.bottom);
  assert.equal(frame.y(frame.scale.top), frame.top);
  assert.equal(frame.ticks.length, 5);

  assert.match(roundedTopPath(10, 20, 18, 60, 4), /^M10 80V/);
  assert.equal(linePath([[10, 20], [30, 40]]), 'M10 20L30 40');
  assert.equal(visibleBandIndices(['12-25', '12-26', '12-27', '12-28', '12-29', '12-30', '今天'], 420).length, 7);
  const monthLabels = Array.from({ length: 30 }, (_, i) => `12-${String(i + 1).padStart(2, '0')}`);
  assert.ok(visibleBandIndices(monthLabels, 260).length < 15);

  const base = new Date(2026, 11, 31, 8, 0, 0, 0).getTime();
  const steps = concurrencySteps(
    [
      { start: base, end: base + 35 * 60_000 },
      { start: base + 12 * 60_000, end: base + 25 * 60_000 },
    ],
    base,
    base + 60 * 60_000,
  );
  assert.equal(Math.max(...steps.map(([, count]) => count)), 2);
  assert.equal(steps.at(-1)![0], base + 60 * 60_000);

  const lanes = packTimelineLanes([
    { start: base, end: base + 20 * 60_000 },
    { start: base + 10 * 60_000, end: base + 30 * 60_000 },
    { start: base + 25 * 60_000, end: base + 40 * 60_000 },
  ]);
  assert.deepEqual(lanes.map(item => item.lane), [0, 1, 0]);
  assert.deepEqual(hourTicks(base, base + 4 * HOUR_MS, 2), [base, base + 2 * HOUR_MS, base + 4 * HOUR_MS]);
});

test('chart colors map harnesses and define all tokens across light, dark and mist themes', { timeout: 10_000 }, () => {
  assert.equal(harnessTone('claude'), 'c1');
  assert.equal(harnessTone('codex'), 'c2');
  assert.equal(harnessTone('pi'), 'c3');
  assert.equal(harnessTone('antigravity'), 'c4');
  assert.equal(toneVar('c0'), 'var(--chart-0)');
  assert.equal(toneVar('c1'), 'var(--chart-1)');
  assert.equal(toneVar('c2'), 'var(--chart-2)');
  assert.equal(toneVar('c3'), 'var(--chart-3)');
  assert.equal(toneVar('c4'), 'var(--chart-4)');
  assert.equal(toneVar('c1-soft'), 'var(--c1-soft)');

  const css = readFileSync(new URL('../src/workitem/dashboard/charts/charts.css', import.meta.url), 'utf8');
  const tokens = [
    '--c1-soft', '--good', '--bad', '--low',
    '--h0', '--h1', '--h2', '--h3', '--h4', '--h5', '--grid', '--axis', '--rest',
  ];
  const lightBlock = /:root\s*\{([^}]+)\}/.exec(css)?.[1] ?? '';
  const darkBlock = /\[data-theme='dark'\]\s*\{([^}]+)\}/.exec(css)?.[1] ?? '';
  const mistBlock = /\[data-theme='mist'\]\s*\{([^}]+)\}/.exec(css)?.[1] ?? '';
  for (const token of tokens) {
    assert.ok(lightBlock.includes(`${token}:`), `light missing ${token}`);
    assert.ok(darkBlock.includes(`${token}:`), `dark missing ${token}`);
    assert.ok(mistBlock.includes(`${token}:`), `mist missing ${token}`);
  }
  for (const moved of ['--c0', '--c1', '--c2', '--c3', '--c4']) {
    assert.ok(!new RegExp(`${moved}\\s*:`).test(css), `charts.css still defines ${moved}`);
  }
  assert.ok(mistBlock.includes('--h5: #0d5a4a') || mistBlock.includes('--h5:#0d5a4a'));
});
