import { useCallback, useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { SlackState } from '@polyforge/contract';
import { connectSlack, disconnectSlack, readSlack, slackCode, unbindSlack } from './users-client.ts';
import { CopyButton } from '../kit/CopyButton.tsx';
import { useScopedRead } from '../kit/after-outage.ts';
import { usePoll } from '../kit/poll.ts';
import { GroupSecret, InlineGroup, useInlineGroup } from '../kit/settings/inline.tsx';
import { SettingBlock, SettingRow, SettingsSection } from '../kit/settings/layout.tsx';
import { RowForm } from '../kit/settings/rows.tsx';
import { ReadState, StatusBadge, useSettingsAction } from '../kit/settings/ui.tsx';
import { Button, ConfirmActionDialog, useConfirmAction } from '../kit/ui/index.ts';
import './settings-aihub.css';

const steps = 'https://github.com/silgrid/polyforge/blob/main/docs/install.md#connect-a-teams-slack';
const pollMs = 2_000;
const noTokens = { botToken: '', appToken: '' };

export function SettingsSlack({ profile, admin }: { profile: string; admin: boolean }) {
  const read = useCallback((signal: AbortSignal) => readSlack(profile, signal), [profile]);
  const { current, refresh } = useScopedRead(profile, true, read, errorText);
  const [code, setCode] = useState<string>();
  const slack = current?.data;
  usePoll(refresh, slack?.connected && (!slack.online || (code && !slack.bound)) ? pollMs : undefined, [], false);
  if (!admin && !slack?.connected) return null;
  if (!slack) return current?.failure ? <SettingsSection title="Slack" className="pf-aihub-slack"><SettingBlock>
    <ReadState error={current.failure} onRetry={refresh} /></SettingBlock></SettingsSection> : null;
  return <SettingsSection title="Slack" className="pf-aihub-slack" help="接上后，队友发来的消息、停下来问你的工单、工单的结果，都会私信到你的 Slack。">
    {!slack.connected ? <Connect profile={profile} onDone={refresh} /> : <>
      {admin && <Workspace profile={profile} slack={slack} onChanged={() => { setCode(undefined); refresh(); }} />}
      {admin || slack.online || !slack.reason
        ? <MyAccount profile={profile} bound={slack.bound} code={code} onCode={setCode} onUnbound={() => { setCode(undefined); refresh(); }} />
        : <SettingBlock><p className="pf-settings-muted" role="note">Slack 暂时无法连接，请联系管理员。</p></SettingBlock>}
    </>}
  </SettingsSection>;
}

const tokenFilled = (value: string) => value ? undefined : '请填写。';
const tokenFields = <>
  <GroupSecret name="botToken" label="Bot Token" configured={false} placeholder="xoxb-…" validate={tokenFilled} />
  <GroupSecret name="appToken" label="App Token" configured={false} placeholder="xapp-…" validate={tokenFilled} />
</>;

function Connect({ profile, onDone }: { profile: string; onDone: () => void }) {
  return <>
    <div className="pf-set-row pf-set-form">
      <InlineGroup adding keepOnLeave label="接上 Slack" values={noTokens} onSave={async tokens => { await connectSlack(profile, tokens); onDone(); }}>
        {tokenFields}<ConnectButton />
      </InlineGroup>
    </div>
    <SettingBlock><p className="pf-settings-muted">先在 Slack 里建一个应用，步骤在 <a href={steps} target="_blank" rel="noreferrer">安装说明</a>。</p></SettingBlock>
  </>;
}

function ConnectButton() {
  const { save, saving } = useInlineGroup();
  return <span className="pf-set-form-keys"><Button size="small" kind="primary" disabled={saving} aria-busy={saving || undefined} onClick={save}>连接</Button></span>;
}

function Workspace({ profile, slack, onChanged }: { profile: string; slack: SlackState; onChanged: () => void }) {
  const [replacing, setReplacing] = useState(false);
  const confirm = useConfirmAction();
  return <>
    <SettingRow label={<span>工作区</span>} error={slack.reason}>
      <span className="pf-set-value">{slack.workspace}</span>
      <StatusBadge {...slack.online ? { label: '已连接', tone: 'green' }
        : slack.reason ? { label: '无法连接', tone: 'red' } : { label: '正在连接' }} />
      <Button size="small" disabled={replacing} onClick={() => setReplacing(true)}>更换 Token</Button>
      <Button size="small" onClick={() => confirm.ask(true)}>断开</Button>
    </SettingRow>
    {replacing && <RowForm label="更换 Token" submit="更换" values={noTokens} onClose={() => setReplacing(false)}
      onSave={async tokens => { await connectSlack(profile, tokens); setReplacing(false); onChanged(); }}>{tokenFields}</RowForm>}
    <ConfirmActionDialog action={confirm} title="断开 Slack？" confirmLabel="断开" points={['所有人的绑定都会清掉。', '重新接上后，每个人要再绑一次。']}
      onConfirm={() => disconnectSlack(profile)} done={onChanged} />
  </>;
}

function MyAccount({ profile, bound, code, onCode, onUnbound }: {
  profile: string; bound: boolean; code?: string; onCode: (code: string) => void; onUnbound: () => void;
}) {
  const action = useSettingsAction();
  const take = () => void action.run(async () => onCode(await slackCode(profile)));
  const command = `/polyforge ${code}`;
  if (bound) return <SettingRow label={<span>我的 Slack</span>} error={action.error}>
    <span className="pf-set-value">已绑定</span>
    <Button size="small" disabled={action.pending} onClick={() => void action.run(async () => { await unbindSlack(profile); onUnbound(); })}>解绑</Button>
  </SettingRow>;
  if (!code) return <SettingRow label={<span>我的 Slack</span>} error={action.error}>
    <Button size="small" disabled={action.pending} onClick={take}>绑定我的 Slack</Button>
  </SettingRow>;
  return <>
    <SettingRow label={<span>我的 Slack</span>} error={action.error}>
      <code className="pf-set-mono pf-users-key">{command}</code>
      <CopyButton className="pf-set-link" title="复制这一句" text={command} />
      <Button size="small" disabled={action.pending} onClick={take}>重新获取</Button>
    </SettingRow>
    <SettingBlock><p className="pf-settings-muted" role="note">在 Slack 任意聊天的输入框里发出这一句就绑好了，10 分钟内有效。</p></SettingBlock>
  </>;
}
