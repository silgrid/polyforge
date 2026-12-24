import { memoryText } from '@polyforge/ui/kit/state';
import { usePhone } from '@polyforge/ui/kit/browser';
import { InlineField } from '@polyforge/ui/kit/components';
import type { SettingsCapacityKey, SettingsViewProps } from '@polyforge/ui/settings';
import { ReadState, SettingBlock, SettingRow, SettingsSection } from '@polyforge/ui/kit/components';

const fields: Record<SettingsCapacityKey, { label: string; row: string; hint: string; integer: boolean }> = {
  max_tasks: { label: '任务', row: '同时跑的任务', hint: '整台主机合计。', integer: true },
  max_jobs: { label: '工单', row: '同时跑的工单', hint: '整台主机合计。', integer: true },
  heavy_slots: { label: '重任务', row: '同时跑的重任务', hint: '整台主机合计；如全量测试、浏览器测试、镜像构建。', integer: true },
  heavy_load_threshold: { label: '负载超过时重任务排队', row: '重任务暂停的负载', hint: '整台主机合计；1 分钟平均负载到这个值时，新的重任务排队。', integer: false },
};

/**
 * 设置 › 此主机 ›「同时运行的上限」: the Host's job cap, heavy-run slots and load gate, edited in place and written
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
            placeholder={`默认 ${row.default}`} inputMode={field.integer ? 'numeric' : 'decimal'} onSave={save}
            validate={value => capacityProblem(field.integer, value)} />
        </SettingRow>;
      })}
      {!onSetHostCapacity && <SettingBlock><p className="pf-settings-note" role="note">当前无法修改同时运行的上限。</p></SettingBlock>}
    </>}
  </SettingsSection>;
}

/** Blank is valid (the default); otherwise an integer >= 1, the load gate any number > 0. */
function capacityProblem(integer: boolean, value: string) {
  if (!value) return;
  if (integer) return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 100_000 ? undefined : '须为正整数。';
  return /^\d+(\.\d+)?$/.test(value) && Number(value) > 0 && Number(value) <= 100_000 ? undefined : '须为正数，例如 18 或 40.5。';
}
