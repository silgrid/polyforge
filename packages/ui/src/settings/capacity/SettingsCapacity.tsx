import { memoryText } from '@polyforge/ui/kit/state';
import { usePhone } from '@polyforge/ui/kit/browser';
import { InlineField } from '@polyforge/ui/kit/components';
import type { SettingsCapacityKey, SettingsViewProps } from '@polyforge/ui/settings';
import { ReadState, SettingBlock, SettingRow, SettingsSection } from '@polyforge/ui/kit/components';

const fields: Record<SettingsCapacityKey, { label: string; row: string; hint: string }> = {
  max_tasks: { label: '任务', row: '同时跑的任务', hint: '整台主机合计。' },
  max_jobs: { label: '工单', row: '同时跑的工单', hint: '整台主机合计。' },
  heavy_slots: { label: '重任务', row: '同时跑的重任务', hint: '整台主机合计；如全量测试、浏览器测试、镜像构建。' },
};

/**
 * 设置 › 此主机 ›「同时运行的上限」: the Host's ticket, task and heavy-run caps, edited in place and written
 * to the Host file; a blank field unsets its key, so the default computed from the host's CPUs and memory applies. A desktop's rows are named by `row`.
 */
export function HostCapacity({ props }: { props: SettingsViewProps }) {
  const { capacity, onSetHostCapacity } = props;
  const phone = usePhone();
  return <SettingsSection title="同时运行的上限" id="capacity" className="pf-set-untitled">
    {!capacity ? <SettingBlock>{props.settingsLoading ? <ReadState loading what="同时运行的上限" />
      : <p className="pf-settings-note" role="note">{props.issues?.capacity ?? '主机未报告同时运行的上限。'}</p>}</SettingBlock> : <>
      {phone && <SettingRow label="默认值依据"><span className="pf-set-value">{`本机 ${capacity.cpus} 核、${memoryText(capacity.memoryMiB)}`}</span></SettingRow>}
      {capacity.rows.map(row => {
        const field = fields[row.key];
        const label = phone ? field.label : field.row;
        const save = onSetHostCapacity ? async (text: string) => {
          const value = text === '' ? null : Number(text);
          if (value === row.value) return;
          await onSetHostCapacity({ key: row.key, value, expected: row.value });
        } : undefined;
        return <SettingRow key={row.key} label={label} help={phone && `${field.hint}留空用默认值 ${row.default}。`}>
          <InlineField label={label} layout="bare" value={row.value === null ? '' : String(row.value)}
            placeholder={`默认 ${row.default}`} inputMode="numeric" onSave={save} validate={capacityProblem} />
        </SettingRow>;
      })}
      {!onSetHostCapacity && <SettingBlock><p className="pf-settings-note" role="note">当前无法修改同时运行的上限。</p></SettingBlock>}
    </>}
  </SettingsSection>;
}

/** Blank is valid (the default); otherwise an integer >= 1. */
function capacityProblem(value: string) {
  if (!value) return;
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100_000 ? undefined : '须为正整数。';
}
