// 设置 › AIHub › 内置 AIHub (a phone's AIHub › 连接): the host's built-in AIHub, pf's `default` Cell on a loopback
// address inside the host (its port is per host, so the row names no address). The page names it 「内置 AIHub」， lists it first with the state the workspace index caches, and shows
// the default Cell's settings. Restoring, deleting and clearing its data are the host management dialog's.
import type { ReactNode } from 'react';
import type { BuiltinState } from '@polyforge/contract';
import { EmptyState } from '@polyforge/ui/kit/components';
import { Button, Icon, PageHead, SettingRow, SettingsSection, StatusBadge } from '@polyforge/ui/kit/components';
import { builtinBadge, builtinName } from '../kit/aihub-label.ts';
import './settings-aihub.css';

/** The list row's id: no Cell id can take it (Cell ids are [a-z0-9-]). */
export const builtinRowId = ':builtin';
const builtinAddress = '仅主机内部';

/** The row at the top of the AIHub list. */
export function BuiltinRow({ state, current, projects, onSelect }: {
  state?: BuiltinState; current: boolean; projects?: number; onSelect: () => void;
}) {
  const badge = builtinBadge(state);
  return <button type="button" className="pf-settings-list-row pf-aihub-row" aria-pressed={current} onClick={onSelect}>
    <span className="pf-settings-tile" data-tone="neutral"><Icon name="computer" /></span>
    <span className="pf-settings-grow">{builtinName}
      <small>{builtinAddress}{projects === undefined ? '' : ` · ${projects} 个项目`}</small></span>
    {badge && <StatusBadge label={badge.text} tone={badge.tone} />}
    {current && <Icon name="check" />}
  </button>;
}

/** The built-in AIHub's details; `config` is the default Cell's concurrency and timeouts, when pf lists it. */
export function BuiltinDetails({ state, projects, config }: { state?: BuiltinState; projects?: number; config?: ReactNode }) {
  const badge = builtinBadge(state);
  return <>
    <PageHead object title={builtinName} badge={badge && { label: badge.text, tone: badge.tone }} />
    <SettingsSection title="概况" help="本机自带：个人项目和工单只存本机，不与团队 AIHub 互通。">
      <SettingRow label="地址"><span className="pf-set-value">{builtinAddress}</span></SettingRow>
      <SettingRow label="已映射项目"><span className="pf-set-value">{projects === undefined ? '未知' : `${projects} 个`}</span></SettingRow>
    </SettingsSection>
    {config}
  </>;
}

/** No AIHub at all: add an external one. */
export function AihubEmpty({ connected, addBlocked, onAdd }: {
  connected: boolean; addBlocked?: string;
  /** 「添加外部 AIHub」; none on a phone (adding an AIHub is a desktop's). */
  onAdd?: () => void;
}) {
  return <section className="pf-aihub-empty" aria-label="此主机还没有 AIHub">
    <EmptyState icon={<Icon name="grid" />} title="此主机还没有 AIHub" actions={onAdd &&
      <Button disabled={!connected || Boolean(addBlocked)} onClick={onAdd}>添加外部 AIHub</Button>}>
      添加团队的外部 AIHub 后，就能在此主机领取工单。
    </EmptyState>
    {addBlocked && connected && <p className="pf-settings-muted" role="note">{addBlocked}</p>}
  </section>;
}
