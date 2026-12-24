import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import { ConfirmDialog } from '@polyforge/ui/kit/components';
import { changeGitIdentity, conditionText, readGitIdentity } from '@polyforge/ui/host/git-identity';
import type { GitIdentityAction, GitIdentityRule, GitIdentityStatus } from '@polyforge/ui/host/git-identity';
import { GroupField, InlineAdd, InlineGroup } from '@polyforge/ui/kit/components';
import { usePhone } from '@polyforge/ui/kit/browser';
import { Button, Empty, HelpTip, Icon, ObjectPage, PageNotices, ReadState, SettingBlock, SettingRow, SettingsSection, TabPanel, usePageTab } from '@polyforge/ui/kit/components';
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

/**
 * 设置 › 主机 › Git 与 GitHub: one page of three sections — 提交身份 (identity, the host's
 * git identity, this file), GitHub 账号 (account) and gh 命令行 (gh, @polyforge/ui/host SettingsGitHub), the ids
 * openSettings('github', { section }) opens at. The identity section stays with the desktop while its read and change
 * live in ui/settings (P28 moves that client into ui/host); until then the desktop assembles the page.
 */
export function SettingsGitPage({ connected, target }: { connected: boolean; target: SettingsTarget }) {
  const [tab, setTab] = usePageTab('git', gitTabs, target);
  return <ObjectPage title="Git 与 GitHub" description="此主机上的工单和终端共用这些设置。" tabs={gitTabs} tab={tab} onTab={setTab}>
    <TabPanel id="identity"><GitIdentitySection connected={connected} /></TabPanel>
    <TabPanel id="github"><SettingsGitHub connected={connected} /></TabPanel>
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
export function GitIdentitySection({ connected }: { connected: boolean }) {
  const phone = usePhone();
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
  }, [connected]);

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

  const refresh = connected && <Button size="small" icon={<Icon name="refresh" />} disabled={reading} onClick={() => void read()}>刷新</Button>;
  const section = (children: ReactNode) => <SettingsSection id="identity" title="提交身份" className="pf-settings-git-identity"
    help="工单提交、封存推送和终端里的 git 都用这个身份。" actions={refresh}>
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
  return <>{section(<>
    {readError && <SettingBlock><ReadState error={readError} onRetry={() => void read()} /></SettingBlock>}
    {notices.some(Boolean) && <SettingBlock><PageNotices notices={notices} /></SettingBlock>}

    <SettingBlock>
      <div className="pf-identity-head"><h4 className="pf-settings-subhead">默认身份</h4>
        <HelpTip label="默认身份说明">{phone ? '不匹配按远程地址规则的仓库，用这个身份提交。' : '不匹配下面任何规则的仓库，用这个身份提交。'}</HelpTip></div>
      <InlineGroup<Draft> label="默认身份" layout="bare" values={{ name: status.default.name ?? '', email: status.default.email ?? '' }}
        onSave={editable ? ({ name, email }) => change({ action: 'default', name, email }) : undefined}>
        <SettingRow label="名字"><GroupField name="name" label="名字" layout="bare" maxLength={100} validate={nameProblem(true)} placeholder="例如 Zhang San" /></SettingRow>
        <SettingRow label="邮箱"><GroupField name="email" label="邮箱" layout="bare" maxLength={254} validate={emailProblem} placeholder="例如 you@example.com" /></SettingRow>
      </InlineGroup>
      {phone && <p className="pf-settings-note" role="note">按远程地址的身份和手工配置请在电脑上查看、修改。</p>}
    </SettingBlock>
    {!phone && <>
      <SettingBlock>
        <div className="pf-identity-head"><h4 className="pf-settings-subhead">按远程地址</h4>
          <HelpTip label="按远程地址说明">
            <p>一条规则管一个主机或组织下的全部仓库；名字留空就用默认名字。</p>
            <p>规则写在 {status.file} 的 <code>includeIf "hasconfig:remote.*.url:…"</code> 里，身份写在 <code>{status.managedDir}</code> 下的文件中；
              https（含带用户名的）、ssh:// 和 <code>git@主机:组织</code> 三类地址都算。需要 git 2.36 或更新。</p>
          </HelpTip></div>
        {status.rules.length ? <ul className="pf-git-identity-rules" aria-label="按远程地址的规则">
          {status.rules.map(rule => <li key={rule.id} className="pf-set-card">
            <InlineGroup<RuleDraft> label={`规则 ${rule.remote}`} layout="bare" values={{ remote: rule.remote, name: rule.name ?? '', email: rule.email ?? '' }}
              onSave={editable ? ({ remote, name, email }) => change({ action: 'update', id: rule.id, remote, email, ...(name && { name }) }) : undefined}>
              <SettingRow label="远程地址"><GroupField name="remote" label="远程地址" layout="bare" mono maxLength={200} validate={remoteProblem} /></SettingRow>
              <SettingRow label="名字"><GroupField name="name" label="名字" layout="bare" maxLength={100} validate={nameProblem(false)} placeholder="留空用默认名字" /></SettingRow>
              <SettingRow label="邮箱"><GroupField name="email" label="邮箱" layout="bare" maxLength={254} validate={emailProblem} /></SettingRow>
            </InlineGroup>
            {editable && <div className="pf-git-identity-remove">
              <Button size="small" aria-label={`删除规则 ${rule.remote}`} onClick={() => { setRemoveError(''); setRemoving(rule); }}>删除规则</Button>
            </div>}
          </li>)}
        </ul> : <Empty>还没有规则：所有仓库都用默认身份。</Empty>}
        {editable && <InlineAdd<RuleDraft> label="添加规则" groupLabel="新规则" values={{ remote: '', name: '', email: '' }}
          onSave={({ remote, name, email }) => change({ action: 'add', remote, email, ...(name && { name }) })}>
          <SettingRow label="远程地址"><GroupField name="remote" label="远程地址" layout="bare" mono maxLength={200} validate={remoteProblem} placeholder="例如 github.com/GMISWE" /></SettingRow>
          <SettingRow label="名字"><GroupField name="name" label="名字" layout="bare" maxLength={100} validate={nameProblem(false)} placeholder="留空用默认名字" /></SettingRow>
          <SettingRow label="邮箱"><GroupField name="email" label="邮箱" layout="bare" maxLength={254} validate={emailProblem} placeholder="例如 you@company.com" /></SettingRow>
        </InlineAdd>}
      </SettingBlock>

      {status.manual.length > 0 && <SettingBlock>
        <div className="pf-identity-head"><h4 className="pf-settings-subhead">手工配置</h4>
          <HelpTip label="手工配置说明">在 {status.file} 里手写的条目，此页只显示、不修改。</HelpTip></div>
        <ul className="pf-git-identity-manual" aria-label="手工配置">
          {status.manual.map(entry => <li key={entry.path} className="pf-set-card">
            <div className="pf-git-identity-patterns" role="group" aria-label="匹配条件" tabIndex={0}>
              {entry.conditions.map((condition, index) => <code key={index}>{conditionText(condition)}</code>)}
            </div>
            <div className="pf-git-identity-file">
              <code>{entry.path}</code>
              <span className="pf-settings-muted">{entry.unreadable ? '读不到这个文件' : who(entry) || '不设身份'}</span>
            </div>
          </li>)}
        </ul>
      </SettingBlock>}
    </>}
  </>)}
    {removing && <ConfirmDialog title={`删除规则 ${removing.remote}？`} danger busy={busy} confirmLabel="删除规则"
      message={<>删除后，{removing.remote} 下的仓库改用默认身份提交。{removeError && <span className="pf-settings-error" role="alert">{removeError}</span>}</>}
      onConfirm={() => void remove(removing)} onCancel={() => setRemoving(undefined)} />}
  </>;
}
