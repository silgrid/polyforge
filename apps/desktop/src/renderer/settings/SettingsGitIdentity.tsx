import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import { ConfirmDialog } from '@polyforge/ui/kit/components';
import { changeGitIdentity, conditionText, readGitIdentity } from '@polyforge/ui/host/git-identity';
import type { GitIdentityAction, GitIdentityRule, GitIdentityStatus } from '@polyforge/ui/host/git-identity';
import { AddLine, FoldRow, GroupField, InlineGroup, RemoveButton, useFold } from '@polyforge/ui/kit/components';
import { usePhone } from '@polyforge/ui/kit/browser';
import { Button, Empty, HelpTip, Icon, ObjectPage, PageNotices, ReadState, ScrollList, SettingBlock, SettingRow, SettingsSection, TabPanel, usePageTab } from '@polyforge/ui/kit/components';
import { SettingsGitHub } from '@polyforge/ui/host';
import type { SettingsTarget } from '@polyforge/ui/settings';
import './settings-git-identity.css';
import { connectionLost } from '@polyforge/ui/kit/browser';
import { useReadAgain } from '@polyforge/ui/kit/browser';

type Draft = { name: string; email: string };
type RuleDraft = { remote: string; name: string; email: string };

// The service's rules (git-identity.ts), checked here first so a typo shows under its field.
const remotePattern = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]+@)?[A-Za-z0-9.-]+(?:[:/][A-Za-z0-9._/*-]*)?$/;
const nameProblem = (required: boolean) => (value: string) =>
  !value.trim() ? (required ? '请填写名字。' : undefined)
    : value.trim().length > 100 || /[<>\n]/.test(value) ? '名字不能超过 100 个字符，也不能含 < > 或换行。' : undefined;
const emailProblem = (value: string) => /^[^\s<>@]+@[^\s<>@]+$/.test(value.trim()) ? undefined : '请填写有效的邮箱，例如 you@example.com。';
const remoteProblem = (value: string) => remotePattern.test(value.trim()) ? undefined : '写成「主机」或「主机/组织」，例如 github.com/GMISWE。';
const who = (user: { name?: string; email?: string }) => user.email ? `${user.name ? `${user.name} ` : ''}<${user.email}>` : user.name ?? '';

const RemoteField = () => <GroupField name="remote" label="仓库地址" layout="bare" maxLength={200} validate={remoteProblem} placeholder="github.com/组织" />;
const RuleName = () => <GroupField name="name" label="名字" layout="bare" maxLength={100} validate={nameProblem(false)} placeholder="名字（可空）" />;

/**
 * 设置 › 主机 › Git 与 GitHub: one page of three sections — 提交身份 (identity, the host's
 * git identity, this file), GitHub 账号 (account) and gh 命令行 (gh, @polyforge/ui/host SettingsGitHub), the ids
 * openSettings('github', { section }) opens at. The identity section stays with the desktop while its read and change
 * live in ui/settings (P28 moves that client into ui/host); until then the desktop assembles the page.
 */
export function SettingsGitPage({ connected, target }: { connected: boolean; target: SettingsTarget }) {
  const [tab, setTab] = usePageTab('git', gitTabs, target);
  const phone = usePhone();
  // Counts a desktop's 「刷新」: both tabs read again.
  const [revision, setRevision] = useState(0);
  return <ObjectPage title="Git 与 GitHub" description="此主机上的工单和终端共用这些设置。" tabs={gitTabs} tab={tab} onTab={setTab}
    actions={!phone && connected && <Button size="small" icon={<Icon name="refresh" />} onClick={() => setRevision(value => value + 1)}>刷新</Button>}>
    <TabPanel id="identity"><GitIdentitySection connected={connected} revision={revision} /></TabPanel>
    <TabPanel id="github"><SettingsGitHub connected={connected} revision={revision} /></TabPanel>
  </ObjectPage>;
}
const gitTabs = [{ id: 'identity', label: '提交身份', sections: ['identity'] }, { id: 'github', label: 'GitHub', sections: ['account', 'gh'] }] as const;

/**
 * 设置 › 主机 › Git 与 GitHub › 提交身份 (a section of its own on Git 与 GitHub, before the
 * GitHub account and gh): who the commits on the shown host are by (packages/host/src/git-identity.ts) — the default
 * identity, the per-remote rules this section manages, and the includes written by hand in ~/.gitconfig, shown
 * read-only. Each group saves in place (its ✓); removing a rule asks first. A phone shows the default identity only:
 * the rules and the hand-written includes are a desktop's.
 */
export function GitIdentitySection({ connected, revision }: { connected: boolean; revision: number }) {
  const phone = usePhone();
  const fold = useFold();
  const [status, setStatus] = useState<GitIdentityStatus>();
  const [readError, setReadError] = useState('');
  const [reading, setReading] = useState(false);
  const [removing, setRemoving] = useState<GitIdentityRule>();
  const [removeError, setRemoveError] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  // No answer is the connection bar's to say: the page keeps reading, and reads again once the connection is back.
  const lost = useReadAgain(() => void read());

  async function read(signal?: AbortSignal) {
    setReading(true);
    try {
      const next = await readGitIdentity(signal);
      if (!alive.current) return;
      setStatus(next);
      setReadError('');
    } catch (failure) {
      if (signal?.aborted || !alive.current) return;
      if (connectionLost(failure)) lost();
      else setReadError(errorText(failure));
    } finally { if (alive.current) setReading(false); }
  }

  useEffect(() => {
    alive.current = true;
    if (!connected) return () => { alive.current = false; };
    const abort = new AbortController();
    void read(abort.signal);
    return () => { alive.current = false; abort.abort(); };
  }, [connected, revision]);

  /** One change; a refusal is the group's own (InlineGroup shows it in place). */
  async function change(action: GitIdentityAction) {
    const next = await changeGitIdentity(action);
    if (alive.current) setStatus(next);
  }

  async function remove(rule: GitIdentityRule) {
    setBusy(true);
    setRemoveError('');
    try {
      await change({ action: 'remove', id: rule.id });
      setRemoving(undefined);
    } catch (failure) { setRemoveError(errorText(failure)); }
    finally { if (alive.current) setBusy(false); }
  }

  const refresh = phone && connected && <Button size="small" icon={<Icon name="refresh" />} disabled={reading} onClick={() => void read()}>刷新</Button>;
  const section = (children: ReactNode) => <SettingsSection id="identity" title="提交身份" className="pf-settings-git-identity pf-set-untitled"
    help={phone && '工单提交、封存推送和终端里的 git 都用这个身份。'} actions={refresh}>
    {children}
  </SettingsSection>;
  if (!connected) return section(<SettingBlock><Empty>连接主机后可设置 Git 身份。</Empty></SettingBlock>);
  if (!status) return section(<SettingBlock><ReadState loading={!readError} error={readError} what="Git 身份" onRetry={() => void read()} /></SettingBlock>);

  const editable = !status.issue && status.git.state === 'ready';
  const usesRemotes = status.rules.length > 0 || status.manual.some(entry => entry.conditions.some(condition => condition.startsWith('hasconfig:remote.')));
  const notices = [
    Boolean(status.issue) && { id: 'issue', content: status.issue },
    status.git.state === 'missing' && { id: 'git', tone: 'error' as const, content: `此主机的 git 无法运行：${status.git.error}` },
    status.git.state === 'ready' && !status.git.hasconfig && usesRemotes && { id: 'old-git',
      content: `此主机的 git ${status.git.version} 低于 2.36，按远程地址的规则不生效，所有仓库都用默认身份。` },
    (!status.default.name || !status.default.email) && { id: 'no-default', tone: 'error' as const, content: '还没有默认身份：工单里的提交和封存推送会失败。' },
  ];
  const own = <InlineGroup<Draft> label="默认身份" layout="bare" values={{ name: status.default.name ?? '', email: status.default.email ?? '' }}
    onSave={editable ? ({ name, email }) => change({ action: 'default', name, email }) : undefined}>
    <SettingRow label="名字"><GroupField name="name" label="名字" layout="bare" maxLength={100} validate={nameProblem(true)} placeholder="例如 Zhang San" /></SettingRow>
    <SettingRow label="邮箱"><GroupField name="email" label="邮箱" layout="bare" maxLength={254} validate={emailProblem} placeholder="例如 you@example.com" /></SettingRow>
  </InlineGroup>;
  return <>{section(<>
    {readError && <SettingBlock><ReadState error={readError} onRetry={() => void read()} /></SettingBlock>}
    {notices.some(Boolean) && <SettingBlock><PageNotices notices={notices} /></SettingBlock>}

    {phone ? <SettingBlock>
      <div className="pf-identity-head"><h4 className="pf-settings-subhead">默认身份</h4>
        <HelpTip label="默认身份说明">不匹配按远程地址规则的仓库，用这个身份提交。</HelpTip></div>
      {own}
      <p className="pf-settings-note" role="note">按远程地址的身份和手工配置请在电脑上查看、修改。</p>
    </SettingBlock> : own}
  </>)}
    {!phone && <SettingsSection title="按仓库地址">
      {status.rules.length > 0 && <ScrollList>{status.rules.map(rule => <FoldRow key={rule.id} {...fold(rule.id)} name={rule.remote}
        note={`${rule.name || status.default.name || '默认名字'} · ${rule.email}`}
        control={editable && <RemoveButton label={`删除规则 ${rule.remote}`} onClick={() => { setRemoveError(''); setRemoving(rule); }} />}>
        <InlineGroup<RuleDraft> label={`规则 ${rule.remote}`} layout="bare" values={{ remote: rule.remote, name: rule.name ?? '', email: rule.email ?? '' }}
          onSave={editable ? ({ remote, name, email }) => change({ action: 'update', id: rule.id, remote, email, ...(name && { name }) }) : undefined}>
          <SettingRow label="仓库地址"><RemoteField /></SettingRow>
          <SettingRow label="名字"><RuleName /></SettingRow>
          <SettingRow label="邮箱"><GroupField name="email" label="邮箱" layout="bare" maxLength={254} validate={emailProblem} /></SettingRow>
        </InlineGroup>
      </FoldRow>)}</ScrollList>}
      {editable && <AddLine<RuleDraft> label="添加规则" groupLabel="新规则" values={{ remote: '', name: '', email: '' }}
        onSave={({ remote, name, email }) => change({ action: 'add', remote, email, ...(name && { name }) })}>
        <RemoteField /><RuleName />
        <GroupField name="email" label="邮箱" layout="bare" maxLength={254} validate={emailProblem} placeholder="邮箱" />
      </AddLine>}
    </SettingsSection>}
    {!phone && status.manual.length > 0 && <SettingsSection title="手工配置（只读）">
      <ScrollList>{status.manual.map(entry => <FoldRow key={entry.path} {...fold(entry.path)} name={<code>{entry.path}</code>}
        note={entry.unreadable ? '读不到这个文件' : who(entry) || '不设身份'}>
        <SettingBlock>{entry.conditions.map((condition, index) => <code key={index} className="pf-git-identity-condition">{conditionText(condition)}</code>)}</SettingBlock>
      </FoldRow>)}</ScrollList>
    </SettingsSection>}
    {removing && <ConfirmDialog title={`删除规则 ${removing.remote}？`} danger busy={busy} confirmLabel="删除规则"
      message={<>删除后，{removing.remote} 下的仓库改用默认身份提交。{removeError && <span className="pf-settings-error" role="alert">{removeError}</span>}</>}
      onConfirm={() => void remove(removing)} onCancel={() => setRemoving(undefined)} />}
  </>;
}
