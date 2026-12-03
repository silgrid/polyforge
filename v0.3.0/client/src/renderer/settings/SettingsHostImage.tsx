// Settings → 常规 → 主机 →「镜像版本」 (owner 2026-12-03): the image layer of the two-layer update. The row shows the
// host's image (base.json's version and base level; a dev.22–25 image as 「旧版镜像（…）」); its 「检查更新」 checks the
// image only. On this Mac's own host the image ships inside the app, so the check is the app's (the menu's 「检查更新…」).
// A Linux host checks GET /api/host/image/check: an update only for a legacy image, a higher base level, a newer stage 0
// or a marked security fix — a newer full release alone is the Bundle's update (the rail's version). With an SSH target
// the add dialog saved, 「升级镜像」 runs install-workstation.sh --upgrade over SSH after a confirmation; without one (a
// host added by hand, a browser) the page shows the command to run on the server. The upgrade is a job of the Mac main
// process (RemoteInstall.startImageUpgrade, one per host, IMGUPD2): closing Settings or reloading leaves it running,
// this page shows its progress or outcome whenever it opens (useImageJob), a second start attaches to it, and the
// outcome stays until 「知道了」 dismisses it (quitting the app loses it).
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Ref } from 'react';
import type { ClientWorkstation, ImageUpgradeJob, SshFailure, SshTarget } from '../../shared/client-app-bridge.ts';
import type { AppUpdateCheck } from '../../shared/local-workstation-bridge.ts';
import { WORKSTATION_COPY } from '../../shared/workstation-copy.ts';
import { imageUpgradeCommand, installerProgress } from '../../shared/workstation-install.ts';
import { remoteInstallBridge, settleRemote } from '../client-workstations.ts';
import type { RemoteInstall } from '../../shared/client-app-bridge.ts';
import { localBridge } from '../LocalUpdateStatus.tsx';
import { FailureReason } from '../ReadFailure.tsx';
import { ConfirmDialog } from '../ui/index.ts';
import { checkHostImage, readHostImage } from './host-image-client.ts';
import type { HostImageCheck, HostImageView } from './host-image-client.ts';
import { CommandBlock } from './RemoteInstallSteps.tsx';
import { Button } from './ui.tsx';

const { image: copy } = WORKSTATION_COPY;

type Checked =
  | { kind: 'image'; result: HostImageCheck }
  | { kind: 'app'; result: AppUpdateCheck }
  | { kind: 'error'; message: string };

/** The image facts read once per page, and the state of its 「检查更新」. */
export function useHostImage(connected: boolean, local: boolean) {
  const [view, setView] = useState<HostImageView | null>();
  const [readError, setReadError] = useState('');
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState<Checked>();
  const appCheck = local && typeof localBridge()?.checkAppUpdate === 'function';
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    readHostImage(controller.signal).then(found => setView(found ?? null),
      failure => { if (!controller.signal.aborted) setReadError((failure as Error).message); });
    return () => controller.abort();
  }, [connected]);

  const check = useCallback(async () => {
    setChecking(true);
    setChecked(undefined);
    try {
      if (appCheck) setChecked({ kind: 'app', result: await localBridge()!.checkAppUpdate!() });
      else {
        const result = await checkHostImage();
        setChecked(result ? { kind: 'image', result } : { kind: 'error', message: copy.unsupported });
        if (result) setView({ image: result.image, host: result.host });
      }
    } catch (failure) {
      setChecked({ kind: 'error', message: (failure as Error).message || copy.failed });
    } finally { setChecking(false); }
  }, [appCheck]);
  return { view, readError, checking, checked, check, appCheck };
}
export type HostImageState = ReturnType<typeof useHostImage>;

/** The row's value: the image's version and base level, a legacy image, or why it is unknown. */
export function HostImageValue({ state, buttonRef }: { state: HostImageState; buttonRef?: Ref<HTMLButtonElement> }) {
  const { view, readError, checking, check } = state;
  const image = view?.image;
  const text = view === undefined ? (readError ? copy.unknown : copy.reading) : view === null ? copy.unknown
    : image!.kind === 'base' ? copy.base(image!.version, image!.level, image!.stage0) : image!.kind === 'legacy' ? copy.legacy(image!.version) : copy.none;
  return <>
    <code>{text}</code>
    <Button ref={buttonRef} size="small" disabled={checking || view === null || image?.kind === 'none'} aria-busy={checking || undefined}
      onClick={() => void check()}>{copy.check}</Button>
  </>;
}

/** The image upgrade bridge of a Mac app since dev.27 (its job members), for a remote host's id; undefined otherwise. */
function jobBridge(id?: string) {
  const remote = remoteInstallBridge();
  if (!id || !remote) return undefined;
  const { startImageUpgrade, imageUpgradeJob, dismissImageUpgrade, onImageUpgrade } = remote;
  if (typeof startImageUpgrade !== 'function' || typeof imageUpgradeJob !== 'function' ||
    typeof dismissImageUpgrade !== 'function' || typeof onImageUpgrade !== 'function') return undefined;
  return remote as RemoteInstall & Required<Pick<RemoteInstall, 'startImageUpgrade' | 'imageUpgradeJob' | 'dismissImageUpgrade' | 'onImageUpgrade'>>;
}

/**
 * The host's image upgrade job in the Mac main process: read when the page opens, followed through onImageUpgrade.
 * `start` starts one or attaches to the running one; `refusal` is a start refused before any job (no SSH target …).
 */
export function useImageJob(row?: ClientWorkstation) {
  const id = row && !row.local ? row.id : undefined;
  const bridge = useMemo(() => jobBridge(id), [id]);
  const [job, setJob] = useState<ImageUpgradeJob | null>(null);
  const [attached, setAttached] = useState(false);
  const [refusal, setRefusal] = useState<SshFailure | { code?: undefined; message: string }>();
  useEffect(() => {
    if (!bridge || !id) return;
    let active = true;
    const stop = bridge.onImageUpgrade((host, next) => {
      if (!active || host !== id) return;
      setJob(next);
      if (!next) setAttached(false);
    });
    bridge.imageUpgradeJob(id).then(found => { if (active) setJob(current => current ?? found); }, () => {});
    return () => { active = false; stop(); };
  }, [bridge, id]);

  const start = useCallback(async () => {
    if (!bridge || !id) return;
    setRefusal(undefined);
    const started = await settleRemote(() => bridge.startImageUpgrade(id));
    if (!started.ok) return setRefusal(started);
    setAttached(started.attached);
    // A notice may have brought a newer snapshot already.
    setJob(current => current && current.started === started.job.started && (current.result || current.lines.length >= started.job.lines.length)
      ? current : started.job);
  }, [bridge, id]);
  const dismiss = useCallback(async () => {
    if (!bridge || !id) return;
    await bridge.dismissImageUpgrade(id).catch(() => {});
    setJob(current => current?.result ? null : current);
    setAttached(false);
  }, [bridge, id]);
  return { supported: Boolean(bridge), job, attached, refusal, start, dismiss };
}
export type ImageJobState = ReturnType<typeof useImageJob>;

/** Below the host card's facts: the check's outcome and what to do about it, and the host's image upgrade job. */
export function HostImageStatus({ state, row, job }: { state: HostImageState; row?: ClientWorkstation; job: ImageJobState }) {
  const { checking, checked, readError, appCheck } = state;
  return <div className="pf-settings-host-image" role="group" aria-label={WORKSTATION_COPY.settings.version}>
    {appCheck && <small className="pf-settings-muted">{copy.macApp}</small>}
    {readError && !checked && <p className="pf-settings-muted">{readError}</p>}
    {checking && <p className="pf-settings-muted" role="status">{appCheck ? copy.macBusy : copy.checking}</p>}
    {!checking && checked?.kind === 'error' && <p className="pf-settings-error" role="alert">{checked.message}</p>}
    {!checking && checked?.kind === 'app' && <p role="status">{appLine(checked.result)}</p>}
    {!checking && checked?.kind === 'image' && <ImageVerdict result={checked.result} row={row} job={job} />}
    {job.refusal && <p className="pf-settings-error" role="alert">{job.refusal.message}</p>}
    {job.job && <ImageJob state={job} />}
  </div>;
}

function appLine(result: AppUpdateCheck) {
  switch (result.status) {
    case 'latest': return copy.macLatest(result.current);
    case 'offered': return copy.macOffered(result.version);
    case 'busy': return copy.macBusy;
    default: return copy.macFailed;
  }
}

function ImageVerdict({ result, row, job }: { result: HostImageCheck; row?: ClientWorkstation; job: ImageJobState }) {
  const { image, latest, update, bundle, host } = result;
  const level = image.kind === 'base' ? image.level : undefined;
  // The newest Bundle's requires.base above this image: why an image update matters now, or that it is coming.
  const needs = bundle?.requiredBase && level !== undefined && bundle.requiredBase > level ? bundle : undefined;
  if (!update.available) {
    return <>
      <p role="status">{level !== undefined ? copy.latest(level) : copy.noInstaller}</p>
      {needs && <p className="pf-settings-muted">{copy.bundleWaits(needs.latest, needs.requiredBase!)}</p>}
    </>;
  }
  const reasons = update.reasons.map(reason => {
    if (reason === 'base-level') return level !== undefined && latest ? copy.reasons['base-level'](level, latest.level) : '';
    if (reason === 'stage0') return image.kind === 'base' && latest ? copy.reasons.stage0(image.stage0, latest.stage0) : '';
    return copy.reasons[reason];
  }).filter(Boolean);
  return <>
    <p role="status" className="pf-settings-host-image-available">{latest ? copy.available(latest.version) : copy.availableLegacy}</p>
    {reasons.map(reason => <p key={reason} className="pf-settings-muted">{reason}</p>)}
    {needs && <p className="pf-settings-muted">{copy.bundleNeeds(needs.latest, needs.requiredBase!)}</p>}
    {host.platform === 'mac' ? <p className="pf-settings-muted">{copy.macBrowser}</p>
      : !latest?.installer ? <p className="pf-settings-muted">{result.channelError ?? copy.noInstaller}</p>
        : <LinuxUpgrade row={row} version={latest.version} installer={latest.installer} dataDir={host.dataDir} job={job} />}
  </>;
}

/**
 * A Linux host's image upgrade: one click over SSH when the Mac app saved an SSH target for this host and runs image
 * upgrade jobs; otherwise the command to run on the server.
 */
function LinuxUpgrade({ row, version, installer, dataDir, job }: {
  row?: ClientWorkstation; version: string; installer: { url: string; sha256: string }; dataDir: string | null; job: ImageJobState;
}) {
  const [remote] = useState(remoteInstallBridge);
  const [target, setTarget] = useState<SshTarget | null>();
  useEffect(() => {
    if (!remote || !job.supported || !row || row.local) return setTarget(null);
    let active = true;
    remote.targets().then(targets => { if (active) setTarget(Object.hasOwn(targets, row.id) ? targets[row.id] : null); },
      () => { if (active) setTarget(null); });
    return () => { active = false; };
  }, [remote, row, job.supported]);
  if (target === undefined) return null;
  if (target) return <SshUpgrade version={version} job={job} />;
  return <div className="pf-settings-host-image-manual">
    <p>{copy.manualTitle}</p>
    <CommandBlock label={copy.manualTitle} text={imageUpgradeCommand({ installer, dataDir })} copyLabel={copy.copyCommand}
      copied={copy.commandCopied} />
    <small className="pf-settings-muted">{copy.manualHint}{dataDir === null ? ` ${copy.manualPlaceholder}` : ''}</small>
  </div>;
}

/** 「升级镜像」 and its confirmation; hidden while the host's job runs or after it upgraded the image. */
function SshUpgrade({ version, job }: { version: string; job: ImageJobState }) {
  const [asking, setAsking] = useState(false);
  const current = job.job;
  if (current && (!current.result || current.result.ok)) return null;
  return <div className="pf-settings-host-image-upgrade">
    <div><Button kind="primary" onClick={() => setAsking(true)}>{copy.upgrade}</Button></div>
    {asking && <ConfirmDialog title={copy.confirmTitle} confirmLabel={copy.confirm} danger
      message={<div className="pf-settings-host-image-ask">{copy.confirmBody(version).map(text => <p key={text}>{text}</p>)}</div>}
      onConfirm={() => { setAsking(false); void job.start(); }} onCancel={() => setAsking(false)} />}
  </div>;
}

/** The host's image upgrade job: its steps while it runs, then its outcome until 「知道了」. */
function ImageJob({ state }: { state: ImageJobState }) {
  const job = state.job!;
  const { result } = job;
  const install = job.phase === 'install' ? installerProgress(job.lines) : undefined;
  const at = job.phase === 'connect' ? -1 : job.phase === 'download' ? 0
    : install?.step === 'start' || install?.step === 'migrate' || install?.step === 'rollback' || install?.step === 'aihub' ? 2 : 1;
  const line = job.phase === 'connect' ? copy.connecting : install?.text;
  if (!result) {
    return <div className="pf-settings-host-image-upgrade">
      {state.attached && <p className="pf-settings-muted">{copy.attached}</p>}
      <div className="workstation-dialog-phases" role="status" aria-label={copy.upgrading}>
        <ol>{copy.steps.map((name, index) => <li key={name} data-state={index < at ? 'done' : index === at ? 'current' : undefined}
          aria-current={index === at ? 'step' : undefined}>{name}</li>)}</ol>
      </div>
      <p className="workstation-dialog-progress">{line ?? copy.upgrading}</p>
      <small className="pf-settings-muted">{copy.keepsRunning}</small>
    </div>;
  }
  const dismiss = <Button size="small" onClick={() => void state.dismiss()}>{copy.dismiss}</Button>;
  if (result.ok) {
    return <div className="pf-settings-host-image-upgrade pf-settings-host-image-done" role="status">
      <p>{copy.done(result.version)}</p>
      <div className="pf-settings-host-image-actions">
        <Button size="small" onClick={() => window.location.reload()}>{copy.reload}</Button>{dismiss}
      </div>
    </div>;
  }
  const failure = { reason: result.code === 'rolled-back' ? copy.rolledBack : result.message, ...(result.detail && { detail: result.detail }) };
  return <div className="pf-settings-host-image-upgrade">
    <FailureReason failure={failure} className="pf-settings-host-image-failure" alert />
    <div className="pf-settings-host-image-actions">{dismiss}</div>
  </div>;
}
