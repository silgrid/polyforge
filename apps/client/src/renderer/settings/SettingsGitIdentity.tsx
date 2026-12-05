import { useEffect, useRef, useState } from 'react';
import { errorText } from '../../shared/contract.ts';
import { ConfirmDialog } from '../ui/index.ts';
import { changeGitIdentity, conditionText, readGitIdentity } from './git-identity-client.ts';
import type { GitIdentityAction, GitIdentityRule, GitIdentityStatus } from './git-identity-client.ts';
import { GroupField, InlineAdd, InlineGroup } from './inline.tsx';
import { Button, Empty, PageHead, SectionHead } from './ui.tsx';
import './settings-git-identity.css';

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
 * 设置 › 主机 › Git 身份: who the commits on the shown host are by (workstation/service/git-identity.ts) — the default
 * identity, per-remote rules this page manages, and the includes written by hand in ~/.gitconfig, shown read-only.
 * Each group saves in place; removing a rule asks first.
 */
export function SettingsGitIdentity({ enabled }: { enabled: boolean }) {
  const [status, setStatus] = useState<GitIdentityStatus>();
  const [readError, setReadError] = useState('');
  const [reading, setReading] = useState(false);
  const [removing, setRemoving] = useState<GitIdentityRule>();
  const [removeError, setRemoveError] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);

  async function read(signal?: AbortSignal) {
    setReading(true);
    try {
      const next = await readGitIdentity(signal);
      if (!alive.current) return;
      setStatus(next);
      setReadError('');
    } catch (failure) {
      if (signal?.aborted || !alive.current) return;
      setReadError(errorText(failure));
    } finally { if (alive.current) setReading(false); }
  }

  useEffect(() => {
    alive.current = true;
    if (!enabled) return () => { alive.current = false; };
    const abort = new AbortController();
    void read(abort.signal);
    return () => { alive.current = false; abort.abort(); };
  }, [enabled]);

  /** One change; its refusal is the group's (shown in place by InlineGroup). */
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

  const page = <PageHead title="Git 身份" description="这台主机上的提交署谁的名字：工单里的提交、封存推送和终端里的 git 都用这里的身份。" />;
  if (!enabled) return <section className="pf-settings-git-identity" aria-label="Git 身份">{page}<Empty>连接主机后可设置 Git 身份。</Empty></section>;
  if (!status) {
    return <section className="pf-settings-git-identity" aria-label="Git 身份">{page}
      {readError ? <p className="pf-settings-error" role="alert">读取失败：{readError} <Button size="small" disabled={reading} onClick={() => void read()}>重试</Button></p>
        : <Empty>正在读取…</Empty>}
    </section>;
  }

  const editable = !status.issue && status.git.state === 'ready';
  const usesRemotes = status.rules.length > 0 || status.manual.some(entry => entry.conditions.some(condition => condition.startsWith('hasconfig:remote.')));
  const notice = status.issue ? status.issue
    : status.git.state === 'missing' ? `此主机的 git 无法运行：${status.git.error}`
    : !status.git.hasconfig && usesRemotes ? `此主机的 git ${status.git.version} 低于 2.36，按远程地址的规则不生效，所有仓库都用默认身份。`
    : !status.default.name || !status.default.email ? '还没有默认身份：工单里的提交和封存推送会失败。'
    : undefined;

  return <section className="pf-settings-git-identity" aria-label="Git 身份">
    {page}
    {notice && <p className="pf-git-identity-notice" role="status">{notice}</p>}

    <SectionHead title="默认身份" />
    <InlineGroup<Draft> label="默认身份" values={{ name: status.default.name ?? '', email: status.default.email ?? '' }}
      onSave={editable ? ({ name, email }) => change({ action: 'default', name, email }) : undefined}>
      <GroupField name="name" label="名字" layout="row" maxLength={100} validate={nameProblem(true)} placeholder="例如 Zhang San" />
      <GroupField name="email" label="邮箱" layout="row" maxLength={254} validate={emailProblem} placeholder="例如 you@example.com" />
    </InlineGroup>
    <p className="pf-settings-muted">远程地址不匹配下面任何规则的仓库，用这个身份提交。</p>

    <SectionHead title="按远程地址" />
    <p className="pf-settings-muted">一条规则管一个主机或组织下的全部仓库，https 和 ssh 地址都算；名字留空就用默认名字。</p>
    <ul className="pf-git-identity-rules" aria-label="按远程地址的规则">
      {status.rules.map(rule => <li key={rule.id}>
        <InlineGroup<RuleDraft> label={`规则 ${rule.remote}`} values={{ remote: rule.remote, name: rule.name ?? '', email: rule.email ?? '' }}
          onSave={editable ? ({ remote, name, email }) => change({ action: 'update', id: rule.id, remote, email, ...(name && { name }) }) : undefined}>
          <GroupField name="remote" label="远程地址" layout="row" mono maxLength={200} validate={remoteProblem} />
          <GroupField name="name" label="名字" layout="row" maxLength={100} validate={nameProblem(false)} placeholder="留空用默认名字" />
          <GroupField name="email" label="邮箱" layout="row" maxLength={254} validate={emailProblem} />
        </InlineGroup>
        {editable && <Button size="small" kind="plain" aria-label={`删除规则 ${rule.remote}`} onClick={() => { setRemoveError(''); setRemoving(rule); }}>删除</Button>}
      </li>)}
    </ul>
    {!status.rules.length && <Empty>还没有规则：所有仓库都用默认身份。</Empty>}
    {editable && <InlineAdd<RuleDraft> label="添加规则" groupLabel="新规则" values={{ remote: '', name: '', email: '' }}
      onSave={({ remote, name, email }) => change({ action: 'add', remote, email, ...(name && { name }) })}>
      <GroupField name="remote" label="远程地址" layout="row" mono maxLength={200} validate={remoteProblem} placeholder="例如 github.com/GMISWE" />
      <GroupField name="name" label="名字" layout="row" maxLength={100} validate={nameProblem(false)} placeholder="留空用默认名字" />
      <GroupField name="email" label="邮箱" layout="row" maxLength={254} validate={emailProblem} placeholder="例如 you@company.com" />
    </InlineAdd>}

    {status.manual.length > 0 && <>
      <SectionHead title="手工配置" />
      <p className="pf-settings-muted">这些条目是在 {status.file} 里手写的，此页只显示、不修改。</p>
      <ul className="pf-git-identity-manual" aria-label="手工配置">
        {status.manual.map(entry => <li key={entry.path}>
          <span className="pf-git-identity-conditions">{entry.conditions.map(conditionText).join('、')}</span>
          <code>{entry.path}</code>
          <span className="pf-settings-muted">{entry.unreadable ? '读不到这个文件' : who(entry) || '不设身份'}</span>
        </li>)}
      </ul>
    </>}

    {removing && <ConfirmDialog title={`删除规则 ${removing.remote}？`} danger busy={busy} confirmLabel="删除规则"
      message={<>删除后，{removing.remote} 下的仓库改用默认身份提交。{removeError && <span className="pf-settings-error" role="alert">{removeError}</span>}</>}
      onConfirm={() => void remove(removing)} onCancel={() => setRemoving(undefined)} />}
  </section>;
}
