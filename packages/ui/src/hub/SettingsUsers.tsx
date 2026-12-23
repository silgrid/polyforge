import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { copyText } from '../kit/clipboard.ts';
import { ErrorDetail } from '../kit/ui/index.ts';
import { GroupField, GroupSelect, InlineAdd, useInlineGroup } from '../kit/settings/inline.tsx';
import { createUser, displayNameProblem, emailProblem, issueKey, readUsers } from './users-client.ts';
import type { AihubUser, IssuedKey, UserKind, UserRole, UsersCell } from '@polyforge/contract';
import type { SettingsTarget, SettingsViewProps } from '../kit/settings/types.ts';
import { Button, Empty, failureDetail, Icon, PageHead, ReadState, useSettingsAction } from '../kit/settings/ui.tsx';
import { HelpTip, PageBody, SettingBlock, SettingsSection } from '@polyforge/ui/kit/components';
import { settingsScopeText } from '../kit/settings/terms.ts';
import './settings-aihub.css';
import { HubManagement } from './HubManagement.tsx';
import { connectionLost } from '../kit/host-login.ts';
import { useReadAgain } from '../kit/after-outage.ts';
import { cellName } from '../kit/aihub-label.ts';

// 设置 › AIHub › 用户 (owner W:859): an AIHub admin lists the AIHub's users, adds one and issues a user an AIHub key, shown
// once. The navigation lists the page only while the host's key is an admin on some AIHub (useUsersAccess); each such
// AIHub is one choice here. AIHub decides every permission; a refusal shows in the host's words.

const kindText: Record<UserKind, string> = { human: '人', machine: '机器' };
const roleText: Record<UserRole, string> = { writer: '可写', admin: '管理员' };
const kindOptions = (['human', 'machine'] as const).map(value => ({ value, label: kindText[value] }));
const roleOptions = (['writer', 'admin'] as const).map(value => ({ value, label: roleText[value] }));

/** The AIHubs whose key is an admin's: the ones this page manages. */
export const adminCells = (props: SettingsViewProps) => props.usersAccess?.data?.cells.filter(cell => cell.me?.admin) ?? [];

/**
 * `only`: the 用户 tab of one AIHub's page (a desktop's AIHub): that AIHub's users alone, no title and no
 * choice of AIHub.
 */
export function SettingsUsers({ props, target, only }: { props: SettingsViewProps; target: SettingsTarget; only?: string }) {
  const cells = adminCells(props);
  const access = props.usersAccess;
  const [chosen, choose] = useState(target.cell);
  const cell = cells.find(item => item.profile === (only ?? chosen)) ?? (only === undefined ? cells[0] : undefined);
  if (only !== undefined) return cell ? <UserList key={cell.profile} cell={cell} />
    : <ReadState loading={access?.loading} error={access?.error ?? '你不是此 AIHub 的管理员。'} what="AIHub 账号" onRetry={access?.refresh} />;
  return <PageBody>
    <PageHead title="用户" />
    {!cells.length ? <ReadState loading={access?.loading} error={access?.error ?? (access?.data ? '没有你能管理用户的 AIHub。' : undefined)}
      what="AIHub 账号" onRetry={access?.refresh} />
      : <>
        {cells.length > 1 && <div className="pf-users-hubs" role="group" aria-label="选择 AIHub">
          {cells.map(item => <button key={item.profile} type="button" aria-pressed={item === cell} onClick={() => choose(item.profile)}>
            {cellName(item)}</button>)}
        </div>}
        {cell && <UserList key={cell.profile} cell={cell} />}
      </>}
  </PageBody>;
}

type Read = { loading: boolean; users?: AihubUser[]; error?: string; detail?: string };

/** One AIHub's users: the list, 「＋ 新增用户」 at its end, 「发密钥」 on each row. */
function UserList({ cell }: { cell: UsersCell }) {
  const [read, setRead] = useState<Read>({ loading: true });
  const [added, setAdded] = useState<string>();
  const abort = useRef<AbortController>(undefined);
  // No answer is the connection bar's to say: the page keeps reading, and reads again once the connection is back.
  const lost = useReadAgain(() => void load());
  const load = useCallback(async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setRead(previous => ({ ...previous, loading: true, error: undefined }));
    try {
      const users = await readUsers(cell.profile, controller.signal);
      if (!controller.signal.aborted) setRead({ loading: false, users });
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (connectionLost(failure)) lost();
      else setRead(previous => ({ ...previous, loading: false, error: errorText(failure), detail: failureDetail(failure) }));
    }
  }, [cell.profile, lost]);
  useEffect(() => {
    void load();
    return () => abort.current?.abort();
  }, [load]);
  const users = read.users ?? [];
  return <>
    <SettingsSection title={read.users ? `用户（${users.length}）` : '用户'}
      actions={<><small className="pf-settings-scope-tag">{settingsScopeText({ aihub: cellName(cell) })}</small>
        <Button icon={<Icon name="refresh" />} disabled={read.loading} onClick={() => void load()}>刷新</Button></>}>
      {(read.loading && !read.users) || read.error ? <SettingBlock>
        <ReadState loading={read.loading && !read.users} error={read.error} detail={read.detail} what="用户" onRetry={() => void load()} />
      </SettingBlock> : null}
      {read.users && Boolean(users.length) && <SettingBlock>
        <ul className="pf-users-list" aria-label="用户列表">
          {users.map(user => <UserRow key={user.id} cell={cell} user={user} me={user.id === cell.me?.id} onIssued={() => void load()} />)}
        </ul>
      </SettingBlock>}
      {read.users && !users.length && <SettingBlock><Empty>暂无用户</Empty></SettingBlock>}
      {read.users && <SettingBlock>
        <InlineAdd label="新增用户" groupLabel={`在 ${cellName(cell)} 新增用户`} hint="Enter 新增 · Esc 取消"
          values={{ displayName: '', kind: 'human', email: '', role: 'writer' }}
          validate={draft => emailProblem(draft.email.trim(), draft.kind)}
          onOpenChange={open => { if (open) setAdded(undefined); }}
          onSave={async draft => {
            const user = await createUser({ profile: cell.profile, displayName: draft.displayName.trim(), kind: draft.kind as UserKind,
              role: draft.role as UserRole, ...(draft.email.trim() ? { email: draft.email.trim() } : {}) });
            setAdded(user.displayName);
            setRead(previous => ({ ...previous, users: [...previous.users ?? [], user] }));
          }}>
          <NewUserFields />
        </InlineAdd>
      </SettingBlock>}
      {added && <SettingBlock><p className="pf-settings-muted" role="status">已新增用户 {added}，可在其行内发密钥。</p></SettingBlock>}
    </SettingsSection>
    {read.users && <HubManagement profile={cell.profile} onKeysChanged={() => void load()} />}
  </>;
}

function NewUserFields() {
  const { draft } = useInlineGroup<{ displayName: string; kind: string; email: string; role: string }>();
  return <>
    <GroupField name="displayName" label="显示名" maxLength={64} placeholder="例如 张三" validate={displayNameProblem} />
    <GroupSelect name="kind" label="类型" options={kindOptions}
      description={<HelpTip>机器用户给另一台主机连接 AIHub 用；管理员可管理全部用户和项目。</HelpTip>} />
    <GroupField name="email" label={draft.kind === 'human' ? '邮箱' : '邮箱（可选）'} type="email" maxLength={254} placeholder="name@example.com"
      validate={value => emailProblem(value, draft.kind)} />
    <GroupSelect name="role" label="角色" options={roleOptions} />
  </>;
}

/** A user: name, id and type, role and keys; 「发密钥」 mints a key and shows it once, until it is put away. */
function UserRow({ cell, user, me, onIssued }: { cell: UsersCell; user: AihubUser; me: boolean; onIssued: () => void }) {
  const action = useSettingsAction();
  const [key, setKey] = useState<IssuedKey>();
  return <li className="pf-users-row" aria-label={user.displayName}>
    <div className="pf-settings-harness-line">
      <span className="pf-settings-grow">{user.displayName}{me && '（我）'}
        <small><code>{user.id}</code> · {kindText[user.kind]} · {roleText[user.role]} · {user.keys} 个密钥{user.email ? ` · ${user.email}` : ''}</small></span>
      <Button size="small" disabled={action.pending || Boolean(key)} onClick={() => void action.run(async () => {
        setKey(await issueKey(cell.profile, user.id));
        onIssued();
      })}>{action.pending ? '正在发放…' : '发密钥'}</Button>
    </div>
    {action.error && <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail>}
    {key && <KeyPanel user={user} issued={key} onDone={() => setKey(undefined)} />}
  </li>;
}

/** The new key, shown this once: 「复制」 and 「我已保存」, which drops it from the page for good. */
function KeyPanel({ user, issued, onDone }: { user: AihubUser; issued: IssuedKey; onDone: () => void }) {
  const [copied, setCopied] = useState<boolean>();
  return <div className="pf-settings-panel pf-users-key" role="group" aria-label={`${user.displayName} 的新密钥`}>
    <p>新密钥只显示这一次，关闭后无法再查看：</p>
    <code className="pf-users-key-text">{issued.plain}</code>
    <div className="pf-settings-actions">
      <Button size="small" onClick={() => copyText(issued.plain).then(() => setCopied(true), () => setCopied(false))}>复制</Button>
      <Button size="small" onClick={onDone}>我已保存</Button>
      <span className="pf-settings-muted" aria-live="polite">{copied === undefined ? '' : copied ? '已复制' : '无法复制，请手动选择文字。'}</span>
    </div>
  </div>;
}
