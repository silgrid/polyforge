// 设置 › AIHub › 内置 AIHub (a phone's AIHub › 连接): the host's built-in AIHub, pf's `default` Cell on localhost:8420
// inside the host. The page names it 「内置 AIHub」, lists it first with the state the workspace index caches, and shows
// the default Cell's settings. Restoring, deleting and clearing its data are the host management dialog's.
import type { ReactNode } from 'react';
import type { BuiltinState } from '../../../../../packages/contract/src/index.ts';
import { EmptyState } from '@polyforge/ui/kit/components';
import { Button, Help, Icon, PageHead, Row, Section, StatusBadge } from '@polyforge/ui/kit/components';
import type { BadgeTone } from '@polyforge/ui/kit/components';
import '@polyforge/ui/settings/models';

/** The list row's id: no Cell id can take it (Cell ids are [a-z0-9-]). */
export const builtinRowId = ':builtin';
export const builtinName = '内置 AIHub';
const builtinAddress = '仅主机内部 · localhost:8420';

const stateText: Record<BuiltinState, string> = {
  running: '运行中', starting: '启动中', stopped: '已停止', failed: '故障', disabled: '未启用', unknown: '状态未知',
};
const stateTone: Partial<Record<BuiltinState, BadgeTone>> = { running: 'blue', starting: 'amber', failed: 'red' };

/** The badge of the built-in AIHub, from the workspace index's cached state; none while it is unknown. */
export function builtinBadge(state: BuiltinState | undefined): { text: string; tone?: BadgeTone } | undefined {
  return state ? { text: stateText[state], tone: stateTone[state] } : undefined;
}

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
export function BuiltinDetails({ state, config }: { state?: BuiltinState; config?: ReactNode }) {
  const badge = builtinBadge(state);
  return <>
    <PageHead object title={builtinName} badge={badge && { label: badge.text, tone: badge.tone }}
      description="本机自带：个人项目和工单只存本机，不与团队 AIHub 互通。" />
    <Section title="概况" scope="host">
      <Row label="地址">{builtinAddress}</Row>
    </Section>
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
    {addBlocked && connected && <Help>{addBlocked}</Help>}
  </section>;
}
