import { useId, useRef, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { ConfirmDialog, ErrorDetail, toast, useClosed } from '../../kit/ui/index.ts';
import { InlineAdd } from '../../kit/settings/inline.tsx';
import { CandidateList, ChainModels, chainName, chainText, connectionModels } from '../../kit/model-chain.tsx';
import type { SettingsViewProps } from '../../kit/settings/types.ts';
import { Empty, failureDetail, Help, LearnMore, Section, useSettingsAction } from '../../kit/settings/ui.tsx';

/*
 * 主机 › 主机默认回退链: host.default_models, the models a step tries in order when neither its lane nor the
 * workspace names its own. The page edits its ordered candidates in place.
 */
type Picks = { models: string[] };
const pickOne = (draft: { models: readonly string[] }) => draft.models.length ? undefined : '请至少选择一个模型。';

/** A removal waiting for its confirmation (every 删除 asks first, K12). A refusal stays in it while it is open, else comes as a toast (CU8). */
type Removal = { index: number; busy?: boolean; error?: string; detail?: string };

/** `onOpenConnections`: where the host's model connections are added (Harness › 安装与登录). */
export function DefaultChainSection({ props, onOpenConnections }: { props: SettingsViewProps; onOpenConnections?: () => void }) {
  const [removal, setRemoval] = useState<Removal>();
  const removalShown = useRef(removal);
  removalShown.current = removal;
  // The candidate a move was about: its refusal shows under its row.
  const [moved, setMoved] = useState<string>();
  const [announcement, setAnnouncement] = useState('');
  const action = useSettingsAction();
  const closed = useClosed();
  const hintId = useId();
  const { tiers, onSaveTier, workstation } = props;
  const candidates = tiers?.find(tier => tier.id === 'default')?.candidates;
  const editable = Boolean(workstation?.connected && onSaveTier);
  const { models, effortEnding } = connectionModels(props.harnessCatalogs);
  const catalogs = props.harnessCatalogs;
  const label = (candidate: string) => chainText(candidate, catalogs);

  /** Writes the whole list against the list last read (no row: null); a refusal throws. */
  async function write(next: readonly string[], done: string) {
    if (!editable || !onSaveTier) throw new Error('主机默认回退链只读。');
    await onSaveTier({ id: 'default', candidates: next, expected: candidates?.length ? candidates : null });
    // The list shows the change; a screen reader hears it.
    setAnnouncement(done);
  }

  /** Reordering applies at once; a refusal leaves the list as it was, with the reason under the moved row. */
  function move(from: number, to: number) {
    if (!candidates || action.pending || !editable) return;
    const target = Math.max(0, Math.min(to, candidates.length - 1));
    const candidate = candidates[from];
    const position = () => setAnnouncement(`${label(candidate)}：第 ${target + 1} 项，共 ${candidates.length} 项。`);
    if (target === from) return position();
    const next = [...candidates];
    next.splice(target, 0, ...next.splice(from, 1));
    setMoved(candidate);
    void action.run(async () => {
      await write(next, '模型顺序已保存');
      position();
    });
  }

  /** 「删除」 on a candidate: asks first. */
  function askRemove(index: number) {
    if (!candidates || action.pending) return;
    action.clearError();
    setRemoval({ index });
  }

  function remove({ index }: Removal) {
    const list = candidates ?? [];
    const candidate = list[index];
    const next = list.filter((_, i) => i !== index);
    const shown = () => !closed.current && removalShown.current?.index === index;
    setRemoval({ index, busy: true });
    void (async () => {
      try {
        await write(next, next.length ? `已删除 ${label(candidate)}` : '主机默认回退链已恢复为未配置');
        if (shown()) setRemoval(undefined);
      } catch (failure) {
        if (shown()) setRemoval({ index, error: errorText(failure), detail: failureDetail(failure) });
        else toast(`删除 ${label(candidate)} 出错：${errorText(failure)}`, { tone: 'error' });
      }
    })();
  }

  const removing = removal && candidates?.[removal.index];
  const last = candidates?.length === 1;
  return <Section id="default-chain" title="主机默认回退链" scope="host" className="pf-settings-default-chain">
    <Help>步骤没指定模型时，按顺序试这里的模型。</Help>
    {props.failures?.tiers && <ErrorDetail className="pf-settings-error" role="note" detail={props.failures.tiers.detail}>
      {props.failures.tiers.reason}</ErrorDetail>}
    {candidates?.length ? <CandidateList candidates={candidates} catalogs={catalogs} label={label} editable={editable} pending={action.pending} hintId={hintId}
      onMove={move} onRemove={askRemove} refusal={candidate => candidate === moved && action.error
        ? <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail> : undefined} /> :
      <Empty>{candidates ? '未配置。'
        : props.issues?.tiers ?? (props.polyforgeSettingsRead?.loading ? '正在读取…' : '候选模型未加载。')}</Empty>}
    {editable && candidates && (models.length ? <InlineAdd<Picks> label="添加模型" disabled={action.pending}
      values={{ models: [] }} validate={pickOne} onOpenChange={() => action.clearError()}
      onSave={({ models: picked }) => write([...candidates, ...picked], `已添加 ${picked.length} 个模型`)}>
      <ChainModels choices={models.filter(model => !candidates.includes(model.id))} effortEnding={effortEnding} />
    </InlineAdd> : <NoConnections onOpenConnections={onOpenConnections} />)}
    {editable && candidates && candidates.length > 1 &&
      <p id={hintId} className="pf-settings-sr">拖动抓手或用上下方向键调整顺序，Home、End 移到首末位，自动保存。</p>}
    <p className="pf-settings-sr" role="status" aria-atomic="true">{announcement}</p>
    {!editable && candidates && <Help>只读：{workstation?.connected ? '此主机不支持在这里修改主机默认回退链。' : '未连接主机。'}</Help>}
    <LearnMore summary="回退链怎么用">
      <p>工作流或工作空间给步骤指定的模型优先。</p>
      <p>步骤从首选模型开始，遇可回退故障时换下一个；Pi 模型须在此主机的模型连接里，没有的会被跳过。</p>
      <p>删除最后一个模型即可清空主机默认回退链。</p>
    </LearnMore>
    {removal && removing !== undefined && <ConfirmDialog danger busy={removal.busy} confirmLabel="删除" title="从主机默认回退链删除模型？"
      message={<>
        <ul className="pf-settings-confirm-points">
          <li>{chainName(removing, catalogs).name}</li>
          <li>{last ? '最后一个模型，主机默认回退链恢复为未配置。' : '步骤不再尝试这个模型。'}</li>
        </ul>
        {removal.error && <ErrorDetail className="pf-settings-error" detail={removal.detail}>{removal.error}</ErrorDetail>}
      </>}
      onConfirm={() => remove(removal)} onCancel={() => setRemoval(undefined)} />}
  </Section>;
}

function NoConnections({ onOpenConnections }: { onOpenConnections?: () => void }) {
  return <p className="pf-settings-muted pf-settings-chain-hint">请先在「安装与登录」里配置模型连接。
    {onOpenConnections && <button type="button" className="pf-settings-jump" onClick={onOpenConnections}>去安装与登录 ›</button>}
  </p>;
}
