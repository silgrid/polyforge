// 「版本与升级」 on a shared AIHub's details page. A login is saved by AIHub address in the Mac app. 「升级…」 always drills first
// (read only on the server); deploy.sh rolls back by itself when the new version fails, so there is no rollback button.
// Both runs are detached on the server (main/aihub-upgrade.ts): closing the dialog, Settings or the app leaves them going,
// and 「检查」 finds them again.
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { compareReleaseVersions, parseReleasePayloadVersion } from '@polyforge/contract';
import { aihubAddress, planPrune } from '../../shared/aihub-upgrade.ts';
import type { AihubCheck, AihubContainer, AihubUpgradeJob, AihubUpgradePhase } from '../../shared/aihub-upgrade.ts';
import { AIHUB_UPGRADE_COPY } from '../../shared/aihub-upgrade-copy.ts';
import type { RemoteInstall, SshFailure, SshTarget } from '../../shared/client-app-bridge.ts';
import { WORKSTATION_COPY } from '../../shared/workstation-copy.ts';
import { nativeSetupSsh, remoteInstallBridge, settleRemote } from '../client-workstations.ts';
import { Dialog, ErrorDetail } from '@polyforge/ui/kit/components';
import { SshLoginPanel } from './SshLoginPanel.tsx';
import { Button, SettingBlock, SettingRow, SettingsSection } from '@polyforge/ui/kit/components';
import '../workstations.css';
import './aihub-upgrade.css';

const copy = AIHUB_UPGRADE_COPY;
const sshCopy = WORKSTATION_COPY.ssh;
const phases: readonly AihubUpgradePhase[] = ['connect', 'download', 'check', 'backup', 'switch', 'verify'];

const login = (target: SshTarget) => `${target.user}@${target.host}${target.port === 22 ? '' : `:${target.port}`}`;
const bare = (version: string) => version.replace(/^v/, '');
const atLeast = (version: string, latest: string) => version === latest ||
  Boolean(parseReleasePayloadVersion(version) && parseReleasePayloadVersion(latest)) && compareReleaseVersions(version, latest) >= 0;

/** Read when the page opens, then followed through onAihubUpgrade. */
function useAihubJob(bridge: RemoteInstall, aihub: string) {
  const [job, setJob] = useState<AihubUpgradeJob | null>(null);
  const [refusal, setRefusal] = useState<SshFailure>();
  useEffect(() => {
    let active = true;
    const stop = bridge.onAihubUpgrade((which, next) => { if (active && which === aihub) setJob(next); });
    bridge.aihubUpgradeJob(aihub).then(found => { if (active) setJob(current => current ?? found); }, () => {});
    return () => { active = false; stop(); };
  }, [bridge, aihub]);
  const start = useCallback(async (input: Parameters<RemoteInstall['startAihubUpgrade']>[1]) => {
    setRefusal(undefined);
    const started = await settleRemote(() => bridge.startAihubUpgrade(aihub, input));
    if (!started.ok) return setRefusal(started);
    // A notice may have brought a newer snapshot already.
    setJob(current => current && current.started === started.job.started && (current.result || current.lines.length >= started.job.lines.length)
      ? current : started.job);
  }, [bridge, aihub]);
  const dismiss = useCallback(async () => {
    await bridge.dismissAihubUpgrade(aihub).catch(() => {});
    setJob(current => current?.result ? null : current);
  }, [bridge, aihub]);
  return { job, refusal, start, dismiss };
}
type AihubJob = ReturnType<typeof useAihubJob>;

/** Only in the Mac app and when the AIHub's key is an admin's (`admin`). */
export function AihubVersionSection({ server, admin }: { server?: string; admin: boolean }) {
  const bridge = useMemo(remoteInstallBridge, []);
  const aihub = aihubAddress(server);
  if (!bridge || !admin || !aihub) return null;
  return <AihubVersion bridge={bridge} aihub={aihub} />;
}

function AihubVersion({ bridge, aihub }: { bridge: RemoteInstall; aihub: string }) {
  const [target, setTarget] = useState<SshTarget | null>();
  const [editing, setEditing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<AihubCheck>();
  const [checkError, setCheckError] = useState<SshFailure>();
  // 'follow': opened to show a job (「查看进度」); 'new' starts a drill by itself.
  const [upgrading, setUpgrading] = useState<'new' | 'follow'>();
  const job = useAihubJob(bridge, aihub);

  useEffect(() => {
    let active = true;
    bridge.aihubTargets().then(targets => { if (active) setTarget(Object.hasOwn(targets, aihub) ? targets[aihub] : null); },
      () => { if (active) setTarget(null); });
    return () => { active = false; };
  }, [bridge, aihub]);

  const runCheck = useCallback(async () => {
    setChecking(true);
    setCheckError(undefined);
    const result = await settleRemote(() => bridge.checkAihubUpgrade(aihub)).finally(() => setChecking(false));
    if (result.ok) {
      const { ok: _, ...found } = result;
      setCheck(found);
    } else setCheckError(result);
  }, [bridge, aihub]);

  async function forget() {
    await bridge.forgetAihubTarget(aihub).catch(() => {});
    setTarget(null);
    setCheck(undefined);
  }

  if (target === undefined) return null;
  const current = job.job;
  const running = Boolean(current && !current.result);
  const containers = check?.containers ?? [];
  const latest = check?.latest?.version;
  const now = containers.length === 1 ? containers[0].version : undefined;
  // Forward only: a container already at or past the channel's newest (another channel's) is not offered a downgrade.
  const newer = latest && containers.length > 0 && containers.some(item => !atLeast(bare(item.version), latest));
  const found = !current && check?.run?.state === 'running' ? check.run : undefined;
  return <SettingsSection title={copy.row.title} className="pf-settings-aihub-upgrade">
    <SettingRow label={sshCopy.section}>
      {target && <code className="pf-set-mono">{login(target)}</code>}
      <Button size="small" onClick={() => setEditing(true)}>{target ? copy.ssh.change : copy.ssh.setup}</Button>
      {target && <Button size="small" onClick={() => void forget()}>{copy.ssh.forget}</Button>}
    </SettingRow>
    {!target && <SettingBlock><p className="pf-settings-muted" role="note">{copy.ssh.none}</p></SettingBlock>}
    {target && <SettingRow label={copy.row.version} error={checkError?.message}>
      {check && <code className="pf-set-mono">{containers.length > 1 ? copy.row.several(containers.length) : copy.row.current(now ?? '')}</code>}
      {(checking || check) && <span className="pf-set-value" role="status">
        {checking ? copy.row.checking : !check!.arch || !latest ? copy.row.noLatest : !newer ? copy.row.upToDate : copy.row.latest(latest)}</span>}
      <Button size="small" disabled={checking} aria-busy={checking || undefined} onClick={() => void runCheck()}>{copy.row.check}</Button>
      {(running || current) && <Button size="small" onClick={() => setUpgrading('follow')}>{copy.row.follow}</Button>}
      {!current && newer && !found && <Button size="small" kind="primary" onClick={() => setUpgrading('new')}>{copy.row.upgrade}</Button>}
    </SettingRow>}
    {running && <SettingBlock><span role="status">{copy.row.jobRunning(current!.kind, current!.version)}</span></SettingBlock>}
    {found && <SettingBlock><div className="pf-settings-actions">
      <span role="status">{copy.row.found(found.kind, found.version)}</span>
      <Button size="small" onClick={() => { void job.start({ kind: found.kind, version: found.version, follow: true }); setUpgrading('follow'); }}>
        {copy.row.follow}</Button></div></SettingBlock>}
    {editing && <SshTargetDialog bridge={bridge} aihub={aihub} saved={target ?? undefined}
      onSaved={saved => { setTarget(saved); setEditing(false); void runCheck(); }} onClose={() => setEditing(false)} />}
    {upgrading && (latest || current || found) && <UpgradeDialog version={current?.version ?? found?.version ?? latest!} containers={containers}
      job={job} drill={upgrading === 'new'}
      onClose={() => { setUpgrading(undefined); if (job.job?.result?.ok && job.job.kind === 'upgrade') void runCheck(); }} />}
  </SettingsSection>;
}

/** The AIHub's saved login, else a host's saved login for the same server, else root@<its host>:22. */
function useSshDefaults(bridge: RemoteInstall, aihub: string, saved?: SshTarget) {
  const [defaults, setDefaults] = useState<{ target: SshTarget; prefilled: boolean } | undefined>(saved && { target: saved, prefilled: false });
  useEffect(() => {
    if (saved) return;
    const host = new URL(aihub).hostname.replace(/^\[|\]$/g, '');
    let active = true;
    bridge.targets().then(targets => Object.values(targets).find(target => target.host === host), () => undefined).then(found => {
      if (active) setDefaults({ target: found ?? { host, port: 22, user: 'root' }, prefilled: Boolean(found) });
    });
    return () => { active = false; };
  }, [bridge, aihub, saved]);
  return defaults;
}

function SshTargetDialog({ bridge, aihub, saved, onSaved, onClose }: {
  bridge: RemoteInstall; aihub: string; saved?: SshTarget; onSaved(target: SshTarget): void; onClose(): void;
}) {
  const defaults = useSshDefaults(bridge, aihub, saved);
  const ssh = useMemo(() => nativeSetupSsh(bridge), [bridge]);
  return <Dialog title={copy.ssh.title} onClose={onClose} onSubmit={() => {}} className="pf-aihub-ssh-dialog">
    <p className="workstation-dialog-note">{copy.ssh.hint(new URL(aihub).hostname)}</p>
    {defaults && <SshLoginPanel ssh={ssh} initial={defaults.target} chooseAccount
      prefilled={defaults.prefilled ? copy.ssh.prefilled : undefined} hostHint={copy.ssh.hostHint} userHint={sshCopy.userHint}
      submitLabel={copy.ssh.save} trustLabel={sshCopy.trust} pendingLabel={copy.ssh.saving} cancelLabel={copy.ssh.cancel} onCancel={onClose}
      onConnected={async ({ session }) => {
        const kept = await settleRemote(() => bridge.saveAihubTarget(session, aihub));
        if (!kept.ok) throw new Error(kept.message);
        void bridge.close(session).catch(() => {});
        onSaved(kept.target);
      }} />}
  </Dialog>;
}

/** Closing leaves the job going; closing an outcome dismisses it. */
function UpgradeDialog({ version, containers, job, drill, onClose }: {
  version: string; containers: readonly AihubContainer[]; job: AihubJob;
  /** Opened by 「升级…」: the drill starts by itself unless a container is to be picked first. */
  drill: boolean; onClose(): void;
}) {
  const ids = useId();
  const [container, setContainer] = useState(containers.length === 1 ? containers[0].name : '');
  const [typed, setTyped] = useState('');
  const current = job.job;
  const several = containers.length > 1;
  const pick = several ? { container } : {};
  useEffect(() => {
    if (drill && !current && !several) void job.start({ kind: 'drill', version });
  }, []);
  const close = () => {
    if (current?.result) void job.dismiss();
    onClose();
  };
  const drilled = current?.kind === 'drill' && current.result?.ok ? current : undefined;
  const footer = <>
    <Button onClick={close}>{!current || drilled ? copy.dialog.cancel : copy.dialog.close}</Button>
    {!current && several && drill && <Button kind="primary" disabled={!container} onClick={() => void job.start({ kind: 'drill', version, ...pick })}>{copy.dialog.drillStart}</Button>}
    {current?.kind === 'drill' && current.result && !current.result.ok &&
      <Button kind="primary" onClick={() => void job.start({ kind: 'drill', version: current.version, ...pick })}>{copy.dialog.drillAgain}</Button>}
    {drilled && <Button kind="primary" type="submit" disabled={typed.trim() !== drilled.version}>{copy.dialog.start}</Button>}
  </>;
  const submit = () => {
    if (!drilled || typed.trim() !== drilled.version) return;
    void job.start({ kind: 'upgrade', version: drilled.version, ...pick, confirmPrune: planPrune(drilled.plan) });
  };
  return <Dialog title={copy.dialog.title(current?.version ?? version)} onClose={close} footer={footer} size="large" onSubmit={submit}
    className="pf-aihub-upgrade-dialog">
    {job.refusal && <p className="desktop-form-error" role="alert">{job.refusal.message}</p>}
    {!current && several && <fieldset className="workstation-dialog-auth">
      <legend className="desktop-field-label">{copy.dialog.container}</legend>
      {containers.map(item => <label key={item.name}>
        <input type="radio" name="aihubContainer" value={item.name} checked={container === item.name} onChange={() => setContainer(item.name)} />
        <code>{item.name}</code> {item.version}
      </label>)}
    </fieldset>}
    {current && !current.result && <JobProgress job={current} />}
    {drilled && <>
      <p role="status">{copy.dialog.planTitle}</p>
      <dl className="workstation-dialog-info pf-aihub-upgrade-plan">
        {drilled.plan.map(entry => <div key={entry.key}><dt>{copy.dialog.planKeys[entry.key] ?? entry.key}</dt>
          <dd><code>{entry.value || copy.dialog.noSql}</code></dd></div>)}
      </dl>
      <p className="workstation-dialog-note">{copy.dialog.backupLocal}</p>
      <label className="desktop-field" htmlFor={`${ids}-confirm`}>
        <span className="desktop-field-label">{copy.dialog.confirm(drilled.version)}</span>
        <input id={`${ids}-confirm`} name="aihubConfirm" value={typed} autoComplete="off" spellCheck={false} data-autofocus
          aria-invalid={typed.trim() !== '' && typed.trim() !== drilled.version || undefined} onChange={event => setTyped(event.target.value)} />
      </label>
    </>}
    {current?.result && !drilled && (current.result.ok
      ? <p className="workstation-dialog-tested" role="status">{copy.dialog.upgraded(current.result.version, current.result.previous)}</p>
      : <ErrorDetail className="desktop-form-error" detail={current.result.detail}>{current.result.message}</ErrorDetail>)}
  </Dialog>;
}

function JobProgress({ job }: { job: AihubUpgradeJob }) {
  const at = phases.indexOf(job.phase);
  return <div className="workstation-dialog-run">
    <div className="workstation-dialog-phases" role="status" aria-label={copy.dialog.phase[job.phase]}>
      <ol>{phases.map((phase, index) => <li key={phase} data-state={index < at ? 'done' : index === at ? 'current' : undefined}
        aria-current={index === at ? 'step' : undefined}>{copy.dialog.phase[phase]}</li>)}</ol>
    </div>
    <p className="workstation-dialog-progress">{job.kind === 'drill' ? copy.dialog.drilling : copy.dialog.running}</p>
    {job.lines.length > 0 && <pre className="workstation-dialog-log" role="log" tabIndex={0}>{job.lines.join('\n')}</pre>}
  </div>;
}
