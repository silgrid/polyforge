import { useCallback, useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { JiraState } from '@polyforge/contract';
import { connectJira, disconnectJira, linkJira, readJira, unlinkJira } from './users-client.ts';
import { CopyButton } from '../kit/CopyButton.tsx';
import { useScopedRead } from '../kit/after-outage.ts';
import { usePoll } from '../kit/poll.ts';
import { GroupField, GroupSecret, useInlineGroup } from '../kit/settings/inline.tsx';
import { SettingBlock, SettingRow, SettingsSection } from '../kit/settings/layout.tsx';
import { RowForm } from '../kit/settings/rows.tsx';
import { ReadState, useSettingsAction } from '../kit/settings/ui.tsx';
import { Button, ConfirmActionDialog, useConfirmAction } from '../kit/ui/index.ts';
import './settings-aihub.css';

const steps = 'https://github.com/silgrid/polyforge/blob/main/docs/install.md#connect-a-teams-jira';
const pollMs = 2_000;

export function SettingsJira({ profile, admin, server = '' }: { profile: string; admin: boolean; server?: string }) {
  const read = useCallback((signal: AbortSignal) => readJira(profile, signal), [profile]);
  const { current, refresh } = useScopedRead(profile, true, read, errorText);
  const [link, setLink] = useState<string>();
  const jira = current?.data;
  const linked = Boolean(jira?.name && !jira.broken);
  usePoll(refresh, link && !linked ? pollMs : undefined, [], false);
  if (!admin && !jira?.connected) return null;
  if (!jira) return current?.failure ? <SettingsSection title="Jira" className="pf-aihub-jira"><SettingBlock>
    <ReadState error={current.failure} onRetry={refresh} /></SettingBlock></SettingsSection> : null;
  const changed = () => { setLink(undefined); refresh(); };
  return <SettingsSection title="Jira" className="pf-aihub-jira" help="连好后你新建的工单，会自动在 Jira 里建一条，标题和状态也跟着更新。">
    {admin && <App profile={profile} jira={jira} server={server} onChanged={changed} />}
    {jira.connected && <MyAccount profile={profile} jira={jira} link={link} onLink={setLink} onUnlinked={changed} />}
  </SettingsSection>;
}

const filled = (value: string) => value ? undefined : '请填写。';
const bare = (url: string) => url.trim().replace(/\/+$/, '');

function AppFields() {
  const { draft } = useInlineGroup<{ url: string }>();
  const callback = `${bare(draft.url)}/api/v1/jira/callback`;
  return <>
    <GroupField name="url" label="AIHub 的地址" placeholder="https://…" inputMode="url" validate={filled} />
    {bare(draft.url) && <div className="pf-inline-stack"><span className="pf-inline-stack-label">回调地址</span>
      <span className="pf-jira-callback"><code className="pf-set-mono">{callback}</code><CopyButton className="pf-set-link" title="复制回调地址" text={callback} /></span></div>}
    <GroupField name="clientId" label="Client ID" validate={filled} />
    <GroupSecret name="clientSecret" label="Client Secret" configured={false} placeholder="" validate={filled} />
  </>;
}

function App({ profile, jira, server, onChanged }: { profile: string; jira: JiraState; server: string; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const confirm = useConfirmAction();
  const { connected, url = server, client_id: clientId = '' } = jira;
  const name = connected ? '更换' : '连接';
  return <>
    <SettingRow label={<span>应用</span>}>
      {connected && <span className="pf-set-value">已接上</span>}
      <Button size="small" disabled={open} onClick={() => setOpen(true)}>{connected ? name : '接上 Jira'}</Button>
      {connected && <Button size="small" onClick={() => confirm.ask(true)}>断开</Button>}
    </SettingRow>
    {open && <>
      <RowForm label={`${name}应用`} submit={name} values={{ url, clientId, clientSecret: '' }} onClose={() => setOpen(false)}
        onSave={async app => { await connectJira(profile, { ...app, url: bare(app.url) }); setOpen(false); onChanged(); }}><AppFields /></RowForm>
      <SettingBlock><p className="pf-settings-muted" role="note">{connected ? '换了 Client ID，每个人都要重新连接一次。'
        : <>先在 Atlassian 登记一个应用，步骤在 <a href={steps} target="_blank" rel="noreferrer">安装说明</a>。</>}</p></SettingBlock>
    </>}
    <ConfirmActionDialog action={confirm} title="断开 Jira？" confirmLabel="断开"
      points={['所有人的连接都会清掉，工单不再同步到 Jira。', '重新接上后，每个人要再连接一次；中间建的工单不会补上。']}
      onConfirm={() => disconnectJira(profile)} done={onChanged} />
  </>;
}

function MyAccount({ profile, jira, link, onLink, onUnlinked }: {
  profile: string; jira: JiraState; link?: string; onLink: (link: string) => void; onUnlinked: () => void;
}) {
  const action = useSettingsAction();
  const take = () => void action.run(async () => onLink(await linkJira(profile)));
  const label = <span>我的 Jira</span>;
  if (jira.name && !jira.broken) return <SettingRow label={label} error={action.error}>
    <span className="pf-set-value">{jira.name}</span>
    <Button size="small" disabled={action.pending} onClick={() => void action.run(async () => { await unlinkJira(profile); onUnlinked(); })}>断开</Button>
  </SettingRow>;
  if (link) return <>
    <SettingRow label={label} error={action.error}>
      <a className="desktop-button" data-kind="primary" data-size="small" href={link} target="_blank" rel="noreferrer">去 Jira 授权 ↗</a>
      <Button size="small" disabled={action.pending} onClick={take}>重新拿一个</Button>
    </SettingRow>
    <SettingBlock><p className="pf-settings-muted" role="note">授权完回到这里就好，10 分钟内有效。</p></SettingBlock>
  </>;
  return <SettingRow label={label} error={action.error}>
    {jira.broken && <span className="pf-set-value">登录失效了，重新连接后会补上。</span>}
    <Button size="small" disabled={action.pending} onClick={take}>
      {jira.broken ? '重新连接' : '连接我的 Jira'}</Button>
  </SettingRow>;
}
