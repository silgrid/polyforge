import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { copyText } from '../kit/clipboard.ts';
import { ConfirmActionDialog, ErrorDetail, useConfirmAction } from '../kit/ui/index.ts';
import { GroupField, GroupSelect, useInlineGroup } from '../kit/settings/inline.tsx';
import { AddRow, FoldRow, Under } from '../kit/settings/rows.tsx';
import { createUser, displayNameProblem, emailProblem, issueKey, listKeys, readUsers, revokeKey } from './users-client.ts';
import type { AihubUser, IssuedKey, UserKind, UserRole, UsersCell } from '@polyforge/contract';
import type { SettingsViewProps } from '../kit/settings/types.ts';
import { Button, Empty, failureDetail, ReadState, useSettingsAction } from '../kit/settings/ui.tsx';
import { ScrollList, SettingBlock, SettingRow, SettingsCard } from '../kit/settings/layout.tsx';
import './settings-aihub.css';
import { useList } from './HubManagement.tsx';
import { connectionLost } from '../kit/host-login.ts';
import { useReadAgain } from '../kit/after-outage.ts';
import { cellName } from '../kit/aihub-label.ts';

// 设置 › AIHub › 用户: an AIHub admin lists the AIHub's users, adds one, issues a user an AIHub key, shown once, and revokes one. AIHub decides every permission; a refusal shows in the host's words.

const kindText: Record<UserKind, string> = { human: '人', machine: '机器' };
const roleText: Record<UserRole, string> = { writer: '可写', admin: '管理员' };
const kindOptions = (['human', 'machine'] as const).map(value => ({ value, label: kindText[value] }));
const roleOptions = (['writer', 'admin'] as const).map(value => ({ value, label: roleText[value] }));

/** The AIHubs whose key is an admin's: the ones this page manages. */
export const adminCells = (props: SettingsViewProps) => props.usersAccess?.data?.cells.filter(cell => cell.me?.admin) ?? [];

/** The 用户 tab of an AIHub whose key is an admin's; `revision` counts the page's 「刷新」. */
export function SettingsUsers({ props, profile, revision }: { props: SettingsViewProps; profile: string; revision: number }) {
  const cell = adminCells(props).find(item => item.profile === profile);
  return cell && <UserList key={cell.profile} cell={cell} revision={revision} />;
}

/** Keys issued here and not yet 「我已保存」, by AIHub and user; without `issued`, the answer is on its way. */
type NewKeys = Readonly<Record<string, { whose: string; issued?: IssuedKey } | undefined>>;
const NewKeysContext = createContext<{ keys: NewKeys; keep: (id: string, key?: NewKeys[string]) => void }>({ keys: {}, keep: () => {} });
export const NewKeysProvider = NewKeysContext.Provider;
/** 设置 holds the new keys, so that no page shown in between loses one, and asks before it closes over one. */
export function useNewKeys() {
  const [keys, set] = useState<NewKeys>({});
  const [keep] = useState(() => (id: string, key?: NewKeys[string]) => set(previous => ({ ...previous, [id]: key })));
  return { keys, keep, unsaved: Object.values(keys).flatMap(key => key?.whose ?? []) };
}

type Read = { loading: boolean; users?: AihubUser[]; error?: string; detail?: string };

function UserList({ cell, revision }: { cell: UsersCell; revision: number }) {
  const [read, setRead] = useState<Read>({ loading: true });
  const [open, setOpen] = useState<string>();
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
  }, [load, revision]);
  const users = read.users ?? [];
  const named = (name: string) => users.filter(user => user.displayName === name).length;
  return <SettingsCard>
    {(read.loading && !read.users) || read.error ? <SettingBlock>
      <ReadState loading={read.loading && !read.users} error={read.error} detail={read.detail} what="用户" onRetry={() => void load()} />
    </SettingBlock> : null}
    {read.users && (users.length ? <ScrollList tall><ul className="pf-set-list" aria-label="用户列表">
      {users.map(user => <UserRow key={user.id} cell={cell} user={user} me={user.id === cell.me?.id} shared={named(user.displayName) > 1}
        open={open === user.id} onToggle={() => setOpen(open === user.id ? undefined : user.id)} onKeys={() => void load()} />)}
    </ul></ScrollList> : <SettingBlock><Empty>暂无用户</Empty></SettingBlock>)}
    {read.users && <AddRow label="添加用户" groupLabel={`在 ${cellName(cell)} 添加用户`}
      values={{ displayName: '', kind: 'human', email: '', role: 'writer' }}
      validate={draft => emailProblem(draft.email.trim(), draft.kind)}
      onSave={async draft => {
        const user = await createUser({ profile: cell.profile, displayName: draft.displayName.trim(), kind: draft.kind as UserKind,
          role: draft.role as UserRole, ...(draft.email.trim() ? { email: draft.email.trim() } : {}) });
        setRead(previous => ({ ...previous, users: [...previous.users ?? [], user] }));
      }}>
      <NewUserFields />
    </AddRow>}
  </SettingsCard>;
}

function NewUserFields() {
  const { draft } = useInlineGroup<{ displayName: string; kind: string; email: string; role: string }>();
  return <>
    <GroupField name="displayName" label="名字" layout="bare" maxLength={64} placeholder="名字" validate={displayNameProblem} />
    <GroupField name="email" label="邮箱" layout="bare" type="email" maxLength={254} placeholder={draft.kind === 'human' ? '邮箱' : '邮箱（可空）'}
      validate={value => emailProblem(value, draft.kind)} />
    <GroupSelect name="kind" label="类型" layout="bare" options={kindOptions} />
    <GroupSelect name="role" label="角色" layout="bare" options={roleOptions} />
  </>;
}

/** A user: 「发密钥」 mints a key and shows it once under the row, until it is put away; the name opens the user's keys. */
function UserRow({ cell, user, me, shared, open, onToggle, onKeys }: {
  cell: UsersCell; user: AihubUser; me: boolean;
  /** Another user has this name: the row says the id. */
  shared: boolean; open: boolean; onToggle: () => void;
  /** The user's keys changed. */
  onKeys: () => void;
}) {
  const action = useSettingsAction();
  const { keys, keep } = useContext(NewKeysContext);
  const id = `${cell.profile}/${user.id}`;
  const key = keys[id];
  async function issue() {
    const whose = `${user.displayName}（${cellName(cell)}）`;
    keep(id, { whose });
    try { keep(id, { whose, issued: await issueKey(cell.profile, user.id) }); }
    catch (failure) { keep(id); throw failure; }
    onKeys();
  }
  const facts = [shared && user.id, user.kind === 'machine' && kindText.machine, roleText[user.role], `${user.keys} 个密钥`].filter(Boolean).join(' · ');
  return <li aria-label={user.displayName}>
    <FoldRow name={<>{user.displayName}{me && '（我）'}</>} note={facts} open={open} onToggle={onToggle} control={<>
      <Button size="small" disabled={action.pending || Boolean(key)} onClick={() => void action.run(issue)}>发密钥</Button>
      {action.error && <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail>}</>}>
      <UserKeys key={user.keys} cell={cell} user={user} about={[!shared && user.id, user.email].filter(Boolean).join(' · ')} onRevoked={onKeys} />
    </FoldRow>
    {key?.issued && <NewKey user={user} issued={key.issued} onDone={() => keep(id)} />}
  </li>;
}

function UserKeys({ cell, user, about, onRevoked }: { cell: UsersCell; user: AihubUser; about: string; onRevoked: () => void }) {
  const { data, error, reload } = useList(cell.profile, listKeys);
  const confirm = useConfirmAction<string>();
  const keys = data?.filter(key => key.user_id === user.id && !key.revoked_at);
  return <>
    {about && <div className="pf-set-row"><span className="pf-set-value">{about}</span></div>}
    {!keys ? <SettingBlock><ReadState loading={!error} error={error} what="密钥" onRetry={reload} /></SettingBlock>
      : !keys.length && <div className="pf-set-row"><span className="pf-set-value">还没有密钥</span></div>}
    {keys?.map(key => <SettingRow key={key.id} label={<><code className="pf-set-mono">{key.id}</code><small>{key.project_id || '全部项目'}</small></>}>
      <Button size="small" aria-label={`吊销 ${key.id}`} onClick={() => confirm.ask(key.id)}>吊销</Button>
    </SettingRow>)}
    <ConfirmActionDialog action={confirm} title={`吊销 ${confirm.subject}？`} confirmLabel="吊销" points={['用这个密钥的主机会马上连不上，不能恢复。']}
      onConfirm={id => revokeKey(cell.profile, id)} done={() => { reload(); onRevoked(); }} />
  </>;
}

/** The new key, shown this once: 「复制」 and 「我已保存」, which drops it from the page for good. */
function NewKey({ user, issued, onDone }: { user: AihubUser; issued: IssuedKey; onDone: () => void }) {
  const [copied, setCopied] = useState<boolean>();
  return <Under label={`${user.displayName} 的新密钥`}>
    <SettingRow label={<span>新密钥，只显示这一次</span>} error={copied === false ? '无法复制，请手动选择文字。' : undefined}>
      <code className="pf-set-mono pf-users-key">{issued.plain}</code>
      <Button size="small" onClick={() => copyText(issued.plain).then(() => setCopied(true), () => setCopied(false))}>{copied ? '已复制' : '复制'}</Button>
      <Button size="small" onClick={onDone}>我已保存</Button>
    </SettingRow>
  </Under>;
}
