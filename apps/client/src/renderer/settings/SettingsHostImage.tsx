// 设置 › 主机 › 此主机 ›「镜像版本」 (owner 2026-12-03): the image layer of the two-layer update. The row shows the
// host's image (base.json's version and base level; a dev.22–25 image as 「旧版镜像（…）」); its 「检查镜像更新」 checks
// the image only. This Mac's own host (MACSPLIT, dev.31: the app downloads the channel's arm64 base, owner 2026-12-03)
// checks like any host and 「升级镜像」 asks the Mac app to download and switch to it (the local bridge's upgradeImage;
// its steps and outcome show as a local update's, LocalUpdateStatus). In a Mac app before dev.31 (no upgradeImage) the
// image ships inside the app: the row has no check, only the app menu's 「检查更新…」 updates it (owner Q11).
// A Linux host checks GET /api/host/image/check: an update only for a legacy image, a higher base level, a newer stage 0
// or a marked security fix — a newer full release alone is the Bundle's update (the rail's version). With an SSH target
// the add dialog saved, 「升级镜像」 runs install-workstation.sh --upgrade over SSH after a confirmation; without one (a
// host added by hand, a browser) the page shows the command to run on the server. The upgrade is a job of the Mac main
// process (RemoteInstall.startImageUpgrade, one per host, IMGUPD2): closing Settings or reloading leaves it running,
// this page shows its progress or outcome whenever it opens (useImageJob), a second start attaches to it, and the
// outcome stays until 「知道了」 dismisses it (quitting the app loses it). A host reached over plain HTTP on a
// non-loopback address moves to HTTPS on the same host and port (install-workstation.sh, dev.31): the job follows it
// (ImageUpgradeJob.moved), the manual command says so beforehand.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Ref } from 'react';
import type { ClientWorkstation, ImageUpgradeJob, SshFailure, SshTarget } from '../../shared/client-app-bridge.ts';
import { WORKSTATION_COPY } from '../../shared/workstation-copy.ts';
import { imageUpgradeCommand, installerProgress, loopbackHost, parseOrigin } from '../../shared/workstation-install.ts';
import { remoteInstallBridge, settleRemote } from '../client-workstations.ts';
import type { RemoteInstall } from '../../shared/client-app-bridge.ts';
import { ErrorDetail } from '../ui/ErrorDetail.tsx';
import { ConfirmActionDialog, useConfirmAction } from '../ui/index.ts';
import { localBridge } from '../LocalUpdateStatus.tsx';
import { checkHostImage, readHostImage } from './host-image-client.ts';
import type { HostImageCheck, HostImageView } from './host-image-client.ts';
import { CommandBlock } from './RemoteInstallSteps.tsx';
import { Button, LearnMore } from './ui.tsx';

const { image: copy } = WORKSTATION_COPY;

type Checked =
  | { kind: 'image'; result: HostImageCheck }
  | { kind: 'error'; message: string };

/** The image facts read when the page opens and on its section's 「刷新」, and the state of 「检查镜像更新」. */
export function useHostImage(connected: boolean) {
  const [view, setView] = useState<HostImageView | null>();
  const [readError, setReadError] = useState('');
  const [round, setRound] = useState(0);
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState<Checked>();
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    setReadError('');
    readHostImage(controller.signal).then(found => setView(found ?? null),
      failure => { if (!controller.signal.aborted) setReadError((failure as Error).message); });
    return () => controller.abort();
  }, [connected, round]);

  const check = useCallback(async () => {
    setChecking(true);
    setChecked(undefined);
    try {
      const result = await checkHostImage();
      setChecked(result ? { kind: 'image', result } : { kind: 'error', message: copy.unsupported });
      if (result) setView({ image: result.image, host: result.host });
    } catch (failure) {
      setChecked({ kind: 'error', message: (failure as Error).message || copy.failed });
    } finally { setChecking(false); }
  }, []);
  const reload = useCallback(() => {
    setChecked(undefined);
    setRound(value => value + 1);
  }, []);
  return { view, readError, checking, checked, check, reload };
}
export type HostImageState = ReturnType<typeof useHostImage>;

/** This page's Mac app upgrades its own host's image (dev.31 and later): the local bridge has upgradeImage. */
function localUpgrades(): boolean {
  return typeof localBridge()?.upgradeImage === 'function';
}

/**
 * The row's value: the image's version and base level, a legacy image, or why it is unknown; and 「检查镜像更新」
 * except on this Mac's own host (`local`) in an app that carries the image itself (before dev.31).
 */
export function HostImageValue({ state, local, buttonRef }: { state: HostImageState; local: boolean; buttonRef?: Ref<HTMLButtonElement> }) {
  const { view, readError, checking, check } = state;
  const image = view?.image;
  const text = view === undefined ? (readError ? copy.unknown : copy.reading) : view === null ? copy.unknown
    : image!.kind === 'base' ? copy.base(image!.version, image!.level, image!.stage0) : image!.kind === 'legacy' ? copy.legacy(image!.version) : copy.none;
  return <>
    <code>{text}</code>
    {(!local || localUpgrades()) && <Button ref={buttonRef} size="small" disabled={checking || view === null || image?.kind === 'none'} aria-busy={checking || undefined}
      onClick={() => void check()}>{copy.check}</Button>}
  </>;
}

/**
 * The row's one help line: on this Mac in an app that carries the image, the app updates it; a host before the image route
 * says why it is unknown (C17).
 */
export function hostImageHelp(state: HostImageState, local: boolean): string | undefined {
  if (local && !localUpgrades()) return copy.macApp;
  if (state.view === null) return copy.unsupported;
  return undefined;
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

/** Under the image row: the check's outcome and what to do about it, and the host's image upgrade job. */
export function HostImageStatus({ state, row, job }: { state: HostImageState; row?: ClientWorkstation; job: ImageJobState }) {
  const { checking, checked, readError } = state;
  return <div className="pf-settings-host-image" role="group" aria-label={WORKSTATION_COPY.settings.version}>
    {readError && !checked && <ErrorDetail className="pf-settings-error" role="status">{readError}</ErrorDetail>}
    {checking && <p className="pf-settings-muted" role="status">{copy.checking}</p>}
    {!checking && checked?.kind === 'error' && <p className="pf-settings-error" role="alert">{checked.message}</p>}
    {!checking && checked?.kind === 'image' && <ImageVerdict result={checked.result} row={row} job={job} />}
    {job.refusal && <p className="pf-settings-error" role="alert">{job.refusal.message}</p>}
    {job.job && <ImageJob state={job} />}
  </div>;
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
    {host.platform === 'mac' ? row?.local && localUpgrades() && latest ? <LocalUpgrade version={latest.version} />
      : <p className="pf-settings-muted">{copy.macBrowser}</p>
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
  const moves = httpsAfterUpgrade(row?.origin ?? window.location.origin);
  return <div className="pf-settings-host-image-manual">
    <p>{copy.manualTitle}</p>
    <CommandBlock label={copy.manualTitle} text={imageUpgradeCommand({ installer, dataDir })} copyLabel={copy.copyCommand}
      copied={copy.commandCopied} />
    <small className="pf-settings-muted">{copy.manualHint}{dataDir === null ? ` ${copy.manualPlaceholder}` : ''}</small>
    {moves && <p className="pf-settings-host-image-moves" role="note">{copy.manualMoves(moves)}</p>}
  </div>;
}

/** The HTTPS address an upgrade moves the HTTP host at `origin` to (the same host and port); undefined for another. */
function httpsAfterUpgrade(origin: string): string | undefined {
  const address = parseOrigin(origin);
  if (!address.ok || address.scheme !== 'http' || loopbackHost(address.host)) return undefined;
  return `https://${address.host}${address.port === 443 ? '' : `:${address.port}`}`;
}

/**
 * 「升级镜像」 and its confirmation; hidden while the host's job runs or after it upgraded the image. The job starts in
 * the Mac app and outlives the dialog, so confirming closes it; a refusal before any job shows under the row.
 */
function SshUpgrade({ version, job }: { version: string; job: ImageJobState }) {
  const asking = useConfirmAction();
  const current = job.job;
  if (current && (!current.result || current.result.ok)) return null;
  return <div className="pf-settings-host-image-upgrade">
    <div><Button kind="primary" onClick={() => asking.ask(true)}>{copy.upgrade}</Button></div>
    <ConfirmActionDialog action={asking} title={copy.confirmTitle} confirmLabel={copy.confirm} points={copy.confirmBody}
      more={<LearnMore>{copy.confirmMore(version).map(text => <p key={text}>{text}</p>)}</LearnMore>} onConfirm={() => { void job.start(); }} />
  </div>;
}

/**
 * 「升级镜像」 on this Mac's own host and its confirmation: the Mac app downloads the channel's arm64 base and restarts the
 * host on it; its steps show in the page's update strip and its outcome as a toast (a restart reloads the page with it).
 */
function LocalUpgrade({ version }: { version: string }) {
  const asking = useConfirmAction();
  const [running, setRunning] = useState(false);
  const start = () => {
    const upgrade = localBridge()?.upgradeImage;
    if (typeof upgrade !== 'function') return;
    setRunning(true);
    void upgrade().catch(() => {}).finally(() => setRunning(false));
  };
  if (running) return <p className="pf-settings-muted" role="status">{copy.localStarted}</p>;
  return <div className="pf-settings-host-image-upgrade">
    <div><Button kind="primary" onClick={() => asking.ask(true)}>{copy.upgrade}</Button></div>
    <ConfirmActionDialog action={asking} title={copy.confirmTitle} confirmLabel={copy.confirm} points={copy.confirmBody}
      more={<LearnMore>{copy.localConfirmMore(version).map(text => <p key={text}>{text}</p>)}</LearnMore>} onConfirm={start} />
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
  const moved = job.moved && <p className={job.moved.error ? 'pf-settings-error' : undefined}>
    {job.moved.error ? copy.movedFailed(job.moved.origin, job.moved.error) : copy.moved(job.moved.origin)}</p>;
  if (result.ok) {
    // The reload is the step that matters now (BH15): it leads.
    return <div className="pf-settings-host-image-upgrade pf-settings-host-image-done" role="status">
      <p>{copy.done(result.version)}</p>
      {moved}
      <div className="pf-settings-host-image-actions">
        <Button kind="primary" size="small" onClick={() => window.location.reload()}>{copy.reload}</Button>{dismiss}
      </div>
    </div>;
  }
  return <div className="pf-settings-host-image-upgrade">
    <ErrorDetail className="pf-settings-error" detail={result.detail}>{result.code === 'rolled-back' ? copy.rolledBack : result.message}</ErrorDetail>
    {moved}
    <div className="pf-settings-host-image-actions">{dismiss}</div>
  </div>;
}
