import { InlineField } from './inline.tsx';
import { SettingRow } from './layout.tsx';
import type { SettingsHostTimeout, SettingsViewProps } from './types.ts';

/*
 * The host's step_timeout and stall_window: one value each for every AIHub of the host. Durations are read as the
 * workstation compares them (settings-service.ts durationNs).
 */

const goDuration = /^-?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:ns|us|µs|ms|s|m|h))+$/;
const durationUnits: Record<string, number> = { ns: 1, us: 1e3, 'µs': 1e3, ms: 1e6, s: 1e9, m: 6e10, h: 3.6e12 };

/** Go time.ParseDuration's grammar in nanoseconds. */
function durationNs(value: string) {
  if (value.length > 64 || !goDuration.test(value)) return;
  let total = 0;
  for (const [, amount, unit] of value.matchAll(/(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|ms|s|m|h)/g)) total += Number(amount) * durationUnits[unit];
  return value.startsWith('-') ? -total : total;
}

/** Go's normalized form drops trailing zero units for display: 1h30m0s -> 1h30m. */
function shortDuration(value: string) {
  return value.replace(/(\d[hm])0s$/, '$1').replace(/(\dh)0m$/, '$1');
}

/** Empty is valid (the default); step_timeout is positive, stall_window not zero (a negative one turns it off). */
function timeoutProblem(key: SettingsHostTimeout['key'], value: string) {
  if (!value || (goDuration.test(value) && /[1-9]/.test(value) && !(key === 'step_timeout' && value.startsWith('-')))) return;
  return key === 'step_timeout' ? '写成 45m 或 1h30m；留空用默认。' : '写成 10m；填负值（如 -1m）关闭，留空用默认。';
}

/** 单步超时 and 无响应超时, a row each; undefined values are a host that does not report them. */
export function HostTimeoutRows({ host }: { host: SettingsViewProps }) {
  const save = host.onSetHostTimeout;
  return ([['step_timeout', '单步超时', host.stepTimeout], ['stall_window', '无响应超时', host.stallWindow]] as const).map(([key, label, current]) =>
    <SettingRow key={key} label={label}>
      <InlineField layout="bare" label={label} mono value={current ? shortDuration(current) : ''} placeholder={current === undefined ? '未知' : '默认'}
        validate={value => timeoutProblem(key, value)} onSave={save && current !== undefined ? async value => {
          // 90m and 1h30m0s are one duration: only a different length is written.
          if ((value || null) !== current && (!value || !current || durationNs(value) !== durationNs(current))) await save({ key, value: value || null, expected: current });
        } : undefined} />
    </SettingRow>);
}
