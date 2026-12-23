import { useState } from 'react';
import { ChainField } from '../../kit/model-chain.tsx';
import type { SettingsViewProps } from '../../kit/settings/types.ts';
import { ErrorDetail } from '../../kit/ui/index.ts';
import { Empty } from '../../kit/settings/ui.tsx';
import { HelpTip, SettingBlock, SettingsSection } from '../../kit/settings/layout.tsx';

/*
 * 主机 › 主机默认回退链: host.default_models, the models a step tries in order when neither its lane nor the
 * workspace names its own. The page edits its ordered candidates in place.
 */

/** `onOpenConnections`: where the host's model connections are added (Harness › 安装与登录). */
export function DefaultChainSection({ props, onOpenConnections }: { props: SettingsViewProps; onOpenConnections?: () => void }) {
  const [announcement, setAnnouncement] = useState('');
  const { tiers, onSaveTier, workstation } = props;
  const candidates = tiers?.find(tier => tier.id === 'default')?.candidates;
  const editable = Boolean(workstation?.connected && onSaveTier);
  return <SettingsSection id="default-chain" title="主机默认回退链" className="pf-settings-default-chain"
    actions={<HelpTip label="回退链怎么用">
      <p>步骤没指定模型时，按顺序试这里的模型。步骤从首选模型开始，遇可回退故障时换下一个；Pi 模型须在此主机的模型连接里，没有的会被跳过。</p>
      <p>删除最后一个模型即可清空主机默认回退链。</p>
    </HelpTip>}>
    {props.failures?.tiers && <SettingBlock><ErrorDetail className="pf-settings-error" role="note" detail={props.failures.tiers.detail}>
      {props.failures.tiers.reason}</ErrorDetail></SettingBlock>}
    <SettingBlock className="pf-settings-default-chain-field"><ChainField candidates={candidates ?? []} catalogs={props.harnessCatalogs} editable={editable && candidates !== undefined}
      onSave={async next => {
        if (!onSaveTier) throw new Error('主机默认回退链只读。');
        await onSaveTier({ id: 'default', candidates: next, expected: candidates?.length ? candidates : null });
      }}
      empty={candidates ? <Empty>未配置。</Empty>
        : props.issues?.tiers ?? (props.polyforgeSettingsRead?.loading ? '正在读取…' : '候选模型未加载。')}
      addLabel="添加模型" removeTitle="从主机默认回退链删除模型？"
      removeNote={last => last ? '最后一个模型，主机默认回退链恢复为未配置。' : '步骤不再尝试这个模型。'}
      lastRemovedText="主机默认回退链已恢复为未配置"
      noConnectionsText="请先在「安装与登录」里配置模型连接。"
      onOpenConnections={onOpenConnections} onAnnounce={setAnnouncement}
      readOnlyHelp={candidates && !editable
        ? <p className="pf-settings-note" role="note">只读：{workstation?.connected ? '此主机不支持在这里修改主机默认回退链。' : '未连接主机。'}</p> : undefined} /></SettingBlock>
    <p className="pf-settings-sr" role="status" aria-atomic="true">{announcement}</p>
  </SettingsSection>;
}
