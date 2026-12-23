// 「版本与升级」 on a shared AIHub's details page: only in the Mac app (its SSH bridge), and only for an
// AIHub whose key is an admin's. 「设置 SSH 登录…」 logs in to the AIHub's server as root (the app key, or a one-time
// password that puts the app key there) and saves that login by AIHub address in the Mac app; a host's SSH login saved
// for the same server fills the form in. 「检查」 reads the AIHub's version on the server and the channel's newest;
// 「升级…」 opens one dialog: a drill runs first by itself (read only on the server), its plan shows, the new version is
// typed to confirm, then the upgrade runs (deploy.sh rolls back by itself when the new version fails; there is no
// rollback button). Drill and upgrade are jobs of the Mac main process (main/aihub-upgrade.ts) and their run is detached
// on the server: closing the dialog or Settings, or quitting the app, leaves it going; 「检查」 finds it again.
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { compareReleaseVersions, parseReleasePayloadVersion } from '@polyforge/contract';
import { aihubAddress, planPrune } from '../../shared/aihub-upgrade.ts';
import type { AihubCheck, AihubContainer, AihubUpgradeJob, AihubUpgradePhase } from '../../shared/aihub-upgrade.ts';
import { AIHUB_UPGRADE_COPY } from '../../shared/aihub-upgrade-copy.ts';
import type { RemoteInstall, RemoteInstallField, SshFailure, SshHostKey, SshIdentity, SshTarget } from '../../shared/client-app-bridge.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { parsePort, parseSshTarget, sshAuthIssue } from '../../shared/workstation-install.ts';
import { remoteInstallBridge, settleRemote } from '../client-workstations.ts';
import { Dialog, ErrorDetail } from '@polyforge/ui/kit/components';
import { HostKeyCard, LoginPending, LoginProblem, SshLoginFields } from './RemoteInstallSteps.tsx';
import type { SshFormValues } from './RemoteInstallSteps.tsx';
import { Button, SettingBlock, SettingRow, SettingsSection } from '@polyforge/ui/kit/components';
import '../workstations.css';
import './aihub-upgrade.css';

const copy = AIHUB_UPGRADE_COPY;
const sshCopy = WORKSTATION_COPY.ssh;
const phases: readonly AihubUpgradePhase[] = ['connect', 'download', 'check', 'backup', 'switch', 'verify'];

type AihubMembers = 'aihubTargets' | 'saveAihubTarget' | 'forgetAihubTarget' | 'checkAihubUpgrade' | 'startAihubUpgrade' |
  'aihubUpgradeJob' | 'dismissAihubUpgrade' | 'onAihubUpgrade';
type AihubBridge = RemoteInstall & Required<Pick<RemoteInstall, AihubMembers>>;
const members: readonly AihubMembers[] = ['aihubTargets', 'saveAihubTarget', 'forgetAihubTarget', 'checkAihubUpgrade', 'startAihubUpgrade',
  'aihubUpgradeJob', 'dismissAihubUpgrade', 'onAihubUpgrade'];

/** The Mac app's SSH bridge with the shared AIHub members (rc.1 and later); undefined elsewhere (a browser, a phone). */
export function aihubUpgradeBridge(): AihubBridge | undefined {
  const remote = remoteInstallBridge();
  return remote && members.every(name => typeof remote[name] === 'function') ? remote as AihubBridge : undefined;
}

const hostKeyFailure = (failure?: SshFailure): failure is SshFailure & { hostKey: SshHostKey } =>
  Boolean(failure?.hostKey) && (failure?.code === 'host-unknown' || failure?.code === 'host-changed');
const login = (target: SshTarget) => `${target.user}@${target.host}${target.port === 22 ? '' : `:${target.port}`}`;
const bare = (version: string) => version.replace(/^v/, '');
const atLeast = (version: string, latest: string) => version === latest ||
  Boolean(parseReleasePayloadVersion(version) && parseReleasePayloadVersion(latest)) && compareReleaseVersions(version, latest) >= 0;

/** The AIHub's job in the main process: read when the page opens, followed through onAihubUpgrade. */
function useAihubJob(bridge: AihubBridge, aihub: string) {
  const [job, setJob] = useState<AihubUpgradeJob | null>(null);
  const [refusal, setRefusal] = useState<SshFailure>();
  useEffect(() => {
    let active = true;
    const stop = bridge.onAihubUpgrade((which, next) => { if (active && which === aihub) setJob(next); });
    bridge.aihubUpgradeJob(aihub).then(found => { if (active) setJob(current => current ?? found); }, () => {});
    return () => { active = false; stop(); };
  }, [bridge, aihub]);
  const start = useCallback(async (input: Parameters<AihubBridge['startAihubUpgrade']>[1]) => {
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

/**
 * The section, for the AIHub at `server` when this is the Mac app and `admin` (the AIHub's key is an admin's); nothing
 * otherwise.
 */
export function AihubVersionSection({ server, admin }: { server?: string; admin: boolean }) {
  const bridge = useMemo(aihubUpgradeBridge, []);
  const aihub = aihubAddress(server);
  if (!bridge || !admin || !aihub) return null;
  return <AihubVersion bridge={bridge} aihub={aihub} />;
}

function AihubVersion({ bridge, aihub }: { bridge: AihubBridge; aihub: string }) {
  const [target, setTarget] = useState<SshTarget | null>();
  const [editing, setEditing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<AihubCheck>();
  const [checkError, setCheckError] = useState<SshFailure>();
  // The dialog: opened by 「升级…」 (its drill starts by itself) or to follow a job (「查看进度」).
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
      {(checking || check) && <span className="pf-set-value" role="status">
        {checking ? copy.row.checking : !check!.arch || !latest ? copy.row.noLatest : !newer ? copy.row.upToDate : copy.row.latest(latest)}</span>}
      {check && <code className="pf-set-mono">{containers.length > 1 ? copy.row.several(containers.length) : copy.row.current(now ?? '')}</code>}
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

/** The form's first values: the AIHub's saved login, else a host's saved login for the same server, else root@<its host>:22. */
function useSshDefaults(bridge: AihubBridge, aihub: string, saved?: SshTarget) {
  const [values, setValues] = useState<{ form: SshFormValues; prefilled: boolean }>();
  useEffect(() => {
    const host = new URL(aihub).hostname.replace(/^\[|\]$/g, '');
    const form = (target: SshTarget) => ({ host: target.host, port: String(target.port), user: target.user, method: 'key' as const, password: '' });
    if (saved) return setValues({ form: form(saved), prefilled: false });
    let active = true;
    bridge.targets().then(targets => Object.values(targets).find(target => target.host === host), () => undefined).then(found => {
      if (active) setValues({ form: form(found ?? { host, port: 22, user: 'root' }), prefilled: Boolean(found) });
    });
    return () => { active = false; };
  }, [bridge, aihub, saved]);
  return values;
}

/** 「设置 SSH 登录…」: the SSH login form, the server's key to trust on a first login, then the login saved for the AIHub. */
function SshTargetDialog({ bridge, aihub, saved, onSaved, onClose }: {
  bridge: AihubBridge; aihub: string; saved?: SshTarget; onSaved(target: SshTarget): void; onClose(): void;
}) {
  const defaults = useSshDefaults(bridge, aihub, saved);
  const [edited, setEdited] = useState<SshFormValues>();
  const [identity, setIdentity] = useState<SshIdentity>();
  const [identityError, setIdentityError] = useState('');
  const [touched, setTouched] = useState<ReadonlySet<RemoteInstallField>>(new Set());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<SshFailure>();
  const [verified, setVerified] = useState(false);
  useEffect(() => {
    bridge.identity().then(setIdentity, error => setIdentityError((error as Error).message || sshCopy.fail['remote-failed']));
  }, [bridge]);
  const values = edited ?? defaults?.form;
  const target = values && { host: values.host.trim(), port: parsePort(values.port), user: values.user.trim() };
  const parsed = target && parseSshTarget(target);
  const auth = values?.method === 'password' ? { method: 'password' as const, password: values.password } : { method: 'key' as const };
  const issues = new Map<RemoteInstallField, string>();
  if (parsed && !parsed.ok) issues.set(parsed.field, parsed.message);
  const authIssue = sshAuthIssue(auth);
  if (authIssue) issues.set(authIssue.field, authIssue.message);
  const problem = (field: RemoteInstallField) => (failure?.field === field ? failure.message : undefined)
    || (touched.has(field) ? issues.get(field) : undefined);

  async function submit(trust?: { trust: string; replace?: true }) {
    if (!parsed?.ok || busy) {
      setTouched(new Set(['sshHost', 'sshPort', 'sshUser', 'password']));
      return;
    }
    if (issues.size) return setTouched(new Set(['sshHost', 'sshPort', 'sshUser', 'password']));
    const { ok: _, ...where } = parsed;
    setBusy(true);
    setFailure(undefined);
    try {
      const result = await settleRemote(() => bridge.connect({ ...where, auth, ...trust }));
      if (!result.ok) {
        if (auth.method === 'password') setEdited(form => form && { ...form, password: '' });
        setVerified(false);
        return setFailure(result);
      }
      try {
        const kept = await settleRemote(() => bridge.saveAihubTarget(result.session, aihub));
        if (kept.ok) onSaved(kept.target);
        else setFailure(kept);
      } finally { void bridge.close(result.session).catch(() => {}); }
    } finally { setBusy(false); }
  }

  const keyCard = hostKeyFailure(failure) && parsed?.ok ? failure : undefined;
  const footer = <>
    <Button onClick={onClose}>{copy.ssh.cancel}</Button>
    {keyCard ? keyCard.code === 'host-changed'
      ? <Button kind="danger" disabled={busy || !verified} onClick={() => void submit({ trust: keyCard.hostKey.fingerprint, replace: true })}>{sshCopy.trustNew}</Button>
      : <Button kind="primary" disabled={busy} onClick={() => void submit({ trust: keyCard.hostKey.fingerprint })}>{sshCopy.trust}</Button>
      : <Button kind="primary" type="submit" disabled={busy || !values} aria-busy={busy || undefined}>{busy ? copy.ssh.saving : copy.ssh.save}</Button>}
  </>;
  return <Dialog title={copy.ssh.title} onClose={onClose} footer={footer} onSubmit={() => void submit()} className="pf-aihub-ssh-dialog">
    <p className="workstation-dialog-note">{copy.ssh.hint(new URL(aihub).hostname)}</p>
    {defaults?.prefilled && !edited && <p className="workstation-dialog-note" role="status">{copy.ssh.prefilled}</p>}
    {values && <SshLoginFields values={values} identity={identity} identityError={identityError} problem={problem} busy={busy}
      hostHint={copy.ssh.hostHint}
      onChange={next => { setFailure(undefined); setEdited({ ...values, ...next }); }}
      onTouch={field => setTouched(previous => new Set(previous).add(field))} />}
    {busy && parsed?.ok && <LoginPending target={parsed} />}
    {keyCard && parsed?.ok ? <HostKeyCard failure={keyCard} target={parsed} verified={verified} onVerified={setVerified} />
      : failure && !failure.field && <LoginProblem failure={failure} identity={identity} keyLogin={auth.method === 'key'} />}
  </Dialog>;
}

/**
 * 「升级…」: picks the container when the server has several, runs the drill by itself, shows its plan, takes the typed
 * version, then the upgrade; its progress and outcome. Closing leaves the job going; closing an outcome dismisses it.
 */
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
  // Once, when the dialog opens.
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

/** A running drill or upgrade: its phase among the six, what deploy.sh printed last, and that it outlives this dialog. */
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
