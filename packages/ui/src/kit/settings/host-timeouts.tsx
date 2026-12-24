import { Fragment } from 'react';
import { InlineField } from './inline.tsx';
import { SettingBlock, SettingRow } from './layout.tsx';
import { usePhone } from '../mobile-shell.ts';
import type { SettingsViewProps } from './types.ts';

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

/** 单步超时 and 无响应超时, a row each; undefined values are a host that does not report them (`noted`: a phone says so under the row). */
export function HostTimeoutRows({ host, readOnly, noted }: { host: SettingsViewProps; readOnly?: boolean; noted?: boolean }) {
  const phone = usePhone();
  const save = readOnly ? undefined : host.onSetHostTimeout;
  return ([['step_timeout', '单步超时', host.stepTimeout, '如 45m、1h30m；留空用默认。'],
    ['stall_window', phone ? '停滞／空闲超时' : '无响应超时', host.stallWindow, '如 10m；负值关闭，留空用默认。']] as const).map(([key, label, current, hint]) => <Fragment key={key}>
    <SettingRow label={label} help={current !== undefined && (phone ? `主机所有 AIHub 共用。${hint}` : key === 'stall_window' && '填负值（如 -1m）关闭。')}>
      <InlineField layout="bare" label={label} mono value={current ? shortDuration(current) : ''} placeholder={current === undefined ? '未知' : phone ? '沿用默认值' : '默认'}
        validate={value => !value || (goDuration.test(value) && /[1-9]/.test(value) && !(key === 'step_timeout' && value.startsWith('-'))) ? undefined
          : `${label}须为${key === 'step_timeout' ? '正时长，例如 45m' : '非零时长，例如 10m'}。`}
        onSave={save && current !== undefined ? async value => {
          // 90m and 1h30m0s are one duration: only a different length is written.
          if ((value || null) !== current && (!value || !current || durationNs(value) !== durationNs(current))) await save({ key, value: value || null, expected: current });
        } : undefined} />
    </SettingRow>
    {noted && current === undefined && <SettingBlock><p className="pf-settings-muted" role="note">主机未报告此设置。</p></SettingBlock>}
  </Fragment>);
}
