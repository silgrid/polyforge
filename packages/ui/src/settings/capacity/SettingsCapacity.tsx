import type { ReactNode } from 'react';
import { memoryText } from '@polyforge/ui/kit/state';
import { InlineField } from '@polyforge/ui/kit/components';
import type { SettingsCapacityKey, SettingsViewProps } from '@polyforge/ui/kit/state';
import { Help, ReadState, Row, Section } from '@polyforge/ui/kit/components';

const fields: Record<SettingsCapacityKey, { label: string; hint: string; integer: boolean }> = {
  max_tasks: { label: '同时运行的任务', hint: '整台主机同时运行的任务数上限。', integer: true },
  max_jobs: { label: '同时运行的工单', hint: '整台主机同时运行的工单数上限。', integer: true },
  heavy_slots: { label: '同时运行的重任务', hint: '全量测试、浏览器测试、镜像构建这类重任务同时运行的个数。', integer: true },
  heavy_load_threshold: { label: '重任务负载闸门', hint: '负载（1 分钟平均）达到这个值时，新的重任务排队，已在运行的不受影响。', integer: false },
};

/**
 * 设置 › 此主机 › 资源与安装 ›「运行容量」: the Host's job cap, heavy-run slots and load gate, edited in place and written
 * to the Host file; a blank field unsets its key, so the default computed from the host's CPUs and memory applies. The
 * host config editor under the fields (the desktop's ConfigSections HostSection) is passed by the composition.
 */
export function HostCapacity({ props, hostSection }: { props: SettingsViewProps; hostSection: ReactNode }) {
  const { capacity, onSetHostCapacity } = props;
  return <Section title="运行容量" scope="host" id="capacity">
    {!capacity ? props.settingsLoading ? <ReadState loading what="运行容量" />
      : <Help>{props.issues?.capacity ?? '主机未报告运行容量。'}</Help> : <>
      <Row label="默认值依据">{`本机 ${capacity.cpus} 核、${memoryText(capacity.memoryMiB)}`}</Row>
      {capacity.rows.map(row => {
        const field = fields[row.key];
        const save = onSetHostCapacity ? async (text: string) => {
          const value = text === '' ? null : Number(text);
          if (value === row.value) return;
          await onSetHostCapacity({ key: row.key, value, expected: row.value });
        } : undefined;
        return <InlineField key={row.key} label={field.label} value={row.value === null ? '' : String(row.value)}
          placeholder={`默认 ${row.default}`} inputMode={field.integer ? 'numeric' : 'decimal'} onSave={save}
          description={`${field.hint}留空用默认值 ${row.default}。`} validate={value => capacityProblem(field.integer, value)} />;
      })}
      {!onSetHostCapacity && <Help>当前无法修改运行容量。</Help>}
    </>}
    {hostSection}
  </Section>;
}

/** Blank is valid (the default); otherwise an integer >= 1, the load gate any number > 0. */
function capacityProblem(integer: boolean, value: string) {
  if (!value) return;
  if (integer) return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100_000 ? undefined : '须为正整数。';
  return /^\d+(\.\d+)?$/.test(value) && Number(value) > 0 && Number(value) <= 100_000 ? undefined : '须为正数，例如 18 或 40.5。';
}
