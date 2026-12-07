// The SSH install steps of 「添加远程主机」 (plan-ssh §6.2): the login fields, the host key card, the precheck with the
// hosts already on the server and the Docker offer, and the live install log. WorkstationDialog owns the state and
// the bridge calls; these components only show it. Every sentence comes from shared/workstation-copy.ts.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { useNow } from '../session-time.ts';
import type {
  DockerInstallOffer, DockerInstallPhase, ExistingHost, HostCheck, HostFacts, HostInstallPhase, RemoteInstall,
  RemoteInstallEvent, RemoteInstallField, RemoteRunKind, SshFailure, SshHostKey, SshIdentity, SshTarget, WorkstationFailure,
  WorkstationId, WorkstationResult,
} from '../../shared/client-app-bridge.ts';
import { aihubReason } from '../../shared/bundle-update-reasons.ts';
import { memoryText, WORKSTATION_COPY } from '../../shared/workstation-copy.ts';
import {
  DEFAULT_DOCKER_OPTIONS, defaultResources, dockerInstallPreview, hostKeyCheckCommand, installerOutcome, installerProgress, resourceIssue,
} from '../../shared/workstation-install.ts';
import type { ResourceLimits } from '../../shared/workstation-install.ts';
import { copyText } from '../clipboard.ts';
import { Button, Field } from '../ui/index.ts';

const { dialog: dialogCopy, settings: settingsCopy, ssh: sshCopy, wizard, check: checkCopy, existing: existingCopy, docker: dockerCopy,
  installer: installerCopy, resources: resourcesCopy, aihub: aihubCopy } = WORKSTATION_COPY;

export const WIZARD_STEPS = ['form', 'login', 'precheck', 'run', 'done'] as const;
/** 连接已有主机 › 通过 SSH: ① 填信息 ② 登录 ③ 选择主机 ④ 完成. */
export const ATTACH_STEPS = ['form', 'login', 'hosts', 'done'] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number] | (typeof ATTACH_STEPS)[number];
const stepMarks = ['①', '②', '③', '④', '⑤'] as const;

/** ① 填信息 … ⑤ 完成 (or the attach's four), the current one marked. */
export function StepBar({ step, steps = WIZARD_STEPS, label = wizard.steps }: { step: WizardStep; steps?: readonly WizardStep[]; label?: string }) {
  const at = steps.indexOf(step);
  return <ol className="workstation-dialog-steps" aria-label={label}>
    {steps.map((name, index) => <li key={name} data-state={index < at ? 'done' : index === at ? 'current' : undefined}
      aria-current={index === at ? 'step' : undefined}><span aria-hidden="true">{stepMarks[index]}</span>{wizard.step[name]}</li>)}
  </ol>;
}

/** A command to run on the server (or paste), read-only and copyable, with its own 「已复制」. */
export function CommandBlock({ label, text, copyLabel = checkCopy.copyFix, copied = wizard.copied }: {
  label: string; text: string; copyLabel?: string; copied?: string;
}) {
  const [status, setStatus] = useState('');
  useEffect(() => { setStatus(''); }, [text]);
  return <div className="workstation-dialog-fix">
    <pre className="workstation-dialog-command" aria-label={label} tabIndex={0}><code>{text}</code></pre>
    <div className="workstation-dialog-copy">
      <Button size="small" onClick={() => copyText(text).then(() => setStatus(copied), () => setStatus(dialogCopy.copyFailed))}>{copyLabel}</Button>
      <span className="desktop-field-hint" role="status">{status}</span>
    </div>
  </div>;
}

export type SshFormValues = { host: string; port: string; user: string; method: 'key' | 'password'; password: string };

/**
 * 「SSH 登录」: server, port, user (root only), and the login method: the app key's append command (it carries the
 * key, so the key is not shown apart) or a one-time password.
 */
export function SshLoginFields({ values, identity, identityError, problem, busy, passwordRef, hostHint = sshCopy.hostHint, onChange, onTouch }: {
  values: SshFormValues;
  identity?: SshIdentity;
  identityError?: string;
  problem(field: RemoteInstallField): string | undefined;
  busy: boolean;
  passwordRef?: Ref<HTMLInputElement>;
  /** Where the server's default comes from (a host's address by default; a shared AIHub's address for its SSH login). */
  hostHint?: string;
  onChange(next: Partial<SshFormValues>): void;
  onTouch(field: RemoteInstallField): void;
}) {
  const ids = useId();
  const [copied, setCopied] = useState('');
  function copy(text: string, done: string) {
    copyText(text).then(() => setCopied(done), () => setCopied(dialogCopy.copyFailed));
  }
  return <section className="workstation-dialog-section workstation-dialog-ssh" aria-labelledby={`${ids}-title`}>
    <h3 id={`${ids}-title`}>{sshCopy.section}</h3>
    <div className="workstation-dialog-ssh-target">
      <Field label={sshCopy.host} error={problem('sshHost')}>
        <input name="sshHost" value={values.host} autoComplete="off" spellCheck={false} disabled={busy} aria-describedby={`${ids}-host`}
          onChange={event => onChange({ host: event.target.value })} onBlur={() => onTouch('sshHost')} />
      </Field>
      <Field label={sshCopy.port} error={problem('sshPort')} className="workstation-dialog-ssh-port">
        <input name="sshPort" value={values.port} inputMode="numeric" autoComplete="off" disabled={busy}
          onChange={event => onChange({ port: event.target.value })} onBlur={() => onTouch('sshPort')} />
      </Field>
      <Field label={sshCopy.user} error={problem('sshUser')} className="workstation-dialog-ssh-user">
        <input name="sshUser" value={values.user} autoComplete="off" spellCheck={false} disabled={busy} aria-describedby={`${ids}-user`}
          onChange={event => onChange({ user: event.target.value })} onBlur={() => onTouch('sshUser')} />
      </Field>
      <small id={`${ids}-host`} className="desktop-field-hint">{hostHint}</small>
      <small id={`${ids}-user`} className="workstation-dialog-root">{sshCopy.userHint}</small>
    </div>
    <fieldset className="workstation-dialog-auth" disabled={busy}>
      <legend className="desktop-field-label">{sshCopy.auth}</legend>
      {(['key', 'password'] as const).map(method => <label key={method}>
        <input type="radio" name="sshAuth" value={method} checked={values.method === method}
          onChange={() => onChange({ method })} />{method === 'key' ? sshCopy.authKey : sshCopy.authPassword}
      </label>)}
    </fieldset>
    {values.method === 'password'
      ? <Field label={sshCopy.password} error={problem('password')}>
        <input ref={passwordRef} name="sshPassword" type="password" value={values.password} autoComplete="off" spellCheck={false}
          disabled={busy} onChange={event => onChange({ password: event.target.value })} onBlur={() => onTouch('password')} />
      </Field>
      : <div className="workstation-dialog-pubkey" role="group" aria-label={sshCopy.publicKey}>
        {identity ? <>
          {identity.regenerated && <p className="workstation-dialog-warning" role="status">{sshCopy.regenerated}</p>}
          <small className="desktop-field-hint">{sshCopy.appendHint}</small>
          <pre className="workstation-dialog-command" aria-label={sshCopy.copyAppend} tabIndex={0}><code>{identity.appendCommand}</code></pre>
          <div className="workstation-dialog-copy">
            <Button size="small" onClick={() => copy(identity.publicKey, sshCopy.keyCopied)}>{sshCopy.copyKey}</Button>
            <Button size="small" onClick={() => copy(identity.appendCommand, sshCopy.appendCopied)}>{sshCopy.copyAppend}</Button>
            <span className="desktop-field-hint" role="status">{copied}</span>
          </div>
        </> : identityError ? <p className="desktop-field-error" role="alert">{identityError}</p>
          : <p className="workstation-dialog-note" role="status">{dialogCopy.pending}</p>}
      </div>}
  </section>;
}

/** CPU and memory limits; blank is the default (70 % of the server), which the placeholder says. */
export function ResourceFields({ cpus, memory, problem, busy, onChange, onTouch }: {
  cpus: string; memory: string; problem(field: 'cpus' | 'memoryMiB'): string | undefined; busy: boolean;
  onChange(next: { cpus?: string; memory?: string }): void; onTouch(field: 'cpus' | 'memoryMiB'): void;
}) {
  return <div className="workstation-dialog-limits">
    <Field label={resourcesCopy.cpus} error={problem('cpus')}>
      <input name="cpus" value={cpus} inputMode="numeric" autoComplete="off" placeholder={resourcesCopy.placeholder} disabled={busy}
        onChange={event => onChange({ cpus: event.target.value })} onBlur={() => onTouch('cpus')} />
    </Field>
    <Field label={resourcesCopy.memory} error={problem('memoryMiB')}>
      <input name="memoryMiB" value={memory} inputMode="numeric" autoComplete="off" placeholder={resourcesCopy.placeholder} disabled={busy}
        onChange={event => onChange({ memory: event.target.value })} onBlur={() => onTouch('memoryMiB')} />
    </Field>
  </div>;
}

/** 「同时启动内置 AIHub」 under the limits, unchecked by default: the installer's --aihub. */
export function AihubField({ checked, busy, onChange }: { checked: boolean; busy: boolean; onChange(checked: boolean): void }) {
  const ids = useId();
  return <div className="workstation-dialog-aihub">
    <label className="workstation-dialog-check">
      <input type="checkbox" name="aihub" checked={checked} disabled={busy} aria-describedby={`${ids}-hint`}
        onChange={event => onChange(event.target.checked)} />{aihubCopy.start}
    </label>
    <small id={`${ids}-hint`} className="desktop-field-hint">{aihubCopy.hint}</small>
  </div>;
}

/**
 * ④ and ⑤: the built-in AIHub as the installer's log tells it, a warning only (the host is installed and added all the
 * same): its start failed with a code, or it was asked for and the finished installer never mentioned it (a Mac app
 * before --aihub, dev.22–dev.24, left the flag out). Nothing while it runs or once it is running. The `skipped` warning
 * is a transition for those apps: 删除条件：v0.3.0 正式版发布时删除（owner 2026-12-02，Q1）.
 */
export function AihubNote({ lines, requested }: { lines: readonly string[]; requested: boolean }) {
  const outcome = installerOutcome(lines);
  const text = outcome.aihub ? (outcome.aihub.running ? undefined : aihubCopy.failed(aihubReason(outcome.aihub.code)))
    : requested && outcome.finished ? aihubCopy.skipped : undefined;
  return text ? <p className="workstation-dialog-warning" role="status">{text}</p> : null;
}

/** ② 登录 while the login runs. */
export function LoginPending({ target }: { target: SshTarget }) {
  return <p className="workstation-dialog-note" role="status">{sshCopy.connecting} {wizard.target(target.user, target.host, target.port)}</p>;
}

function keyText(key: SshHostKey) {
  return `${key.algorithm} ${key.fingerprint}`;
}

/**
 * ② 登录's host key card: a first login shows the server's fingerprint to compare; a changed one warns, shows both
 * and needs 「我已在服务器上核对」 ticked before the dialog's 「我已核对，信任新指纹」 works.
 */
export function HostKeyCard({ failure, target, verified, onVerified }: {
  failure: SshFailure & { hostKey: SshHostKey }; target: SshTarget; verified: boolean; onVerified(value: boolean): void;
}) {
  const ids = useId();
  const changed = failure.code === 'host-changed';
  const command = hostKeyCheckCommand(failure.hostKey.algorithm);
  return <section className="workstation-dialog-card" data-tone={changed ? 'danger' : undefined} aria-labelledby={`${ids}-title`}>
    <h3 id={`${ids}-title`}>{changed ? wizard.hostChanged(target.host, target.port) : sshCopy.hostUnknownTitle(target.host, target.port)}</h3>
    {changed && <p className="workstation-dialog-warning" role="alert">{failure.message}</p>}
    <dl className="workstation-dialog-info">
      {changed && failure.knownHostKey && <><dt>{sshCopy.knownKey}</dt><dd><code>{keyText(failure.knownHostKey)}</code></dd></>}
      <dt>{changed ? sshCopy.newKey : sshCopy.fingerprint}</dt><dd><code>{keyText(failure.hostKey)}</code></dd>
    </dl>
    {command && <><small className="desktop-field-hint">{sshCopy.verifyHint}</small><CommandBlock label={sshCopy.verifyHint} text={command} /></>}
    {changed && <label className="workstation-dialog-check">
      <input type="checkbox" checked={verified} onChange={event => onVerified(event.target.checked)} />{sshCopy.verified}
    </label>}
  </section>;
}

/** ② 登录 refused: why, and when the app key is the way in, the line that adds it on the server. */
export function LoginProblem({ failure, identity, keyLogin }: { failure: SshFailure; identity?: SshIdentity; keyLogin: boolean }) {
  return <div className="workstation-dialog-outcome">
    <p className="desktop-form-error" role="alert">{failure.message}</p>
    {failure.fix && <CommandBlock label={failure.message} text={failure.fix} />}
    {((keyLogin && failure.code === 'auth-rejected') || failure.code === 'password-not-allowed') && identity && <>
      <small className="desktop-field-hint">{sshCopy.appendHint}</small>
      <CommandBlock label={sshCopy.copyAppend} text={identity.appendCommand} copyLabel={sshCopy.copyAppend} copied={sshCopy.appendCopied} />
    </>}
  </div>;
}

export type ExistingAction = 'connect' | 'start' | 'upgrade';

/** Which of 直接连接 / 启动并连接 / 升级 a host found on the server offers. */
export function existingActions(host: ExistingHost): ExistingAction[] {
  const actions: ExistingAction[] = [];
  if (host.state === 'running' && (host.health === undefined || host.health === 'healthy')) actions.push('connect');
  if (host.state === 'stopped') actions.push('start');
  if (host.compare === 'older' || (host.storage === 'volumes' && host.compare !== 'newer')) actions.push('upgrade');
  return actions;
}

/**
 * The Polyforge hosts precheck found on the server, each with what it offers; `savedNames`: this Mac's names by host id.
 * `connectOnly` (连接已有主机 › 通过 SSH): 直接连接 and 启动并连接 only, without the notes about reinstalling.
 */
export function ExistingHosts({ hosts, appVersion, pending, error, busy, savedNames, connectOnly, onAction }: {
  hosts: readonly ExistingHost[]; appVersion: string; pending?: { container: string; action: ExistingAction };
  error?: { container: string; failure: WorkstationFailure | SshFailure }; busy: boolean;
  savedNames?: ReadonlyMap<string, string>; connectOnly?: boolean;
  onAction(host: ExistingHost, action: ExistingAction): void;
}) {
  const ids = useId();
  if (!hosts.length) return null;
  const label = (host: ExistingHost, action: ExistingAction) => pending?.container === host.container && pending.action === action
    ? dialogCopy.pending
    : action === 'connect' ? existingCopy.connect : action === 'start' ? existingCopy.start
      : host.storage === 'volumes' ? existingCopy.migrate : existingCopy.upgrade(appVersion);
  return <section className="workstation-dialog-section workstation-dialog-existing" aria-labelledby={`${ids}-title`}>
    <h3 id={`${ids}-title`}>{existingCopy.summary(hosts.length)}</h3>
    <ul>{hosts.map(host => {
      const state = host.state === 'running' && host.health && host.health !== 'healthy'
        ? existingCopy.health[host.health] : existingCopy.state[host.state];
      return <li key={host.container} aria-label={host.origin}>
        <div className="workstation-dialog-existing-head">
          <code>{host.origin}</code>
          <span className="workstation-dialog-badge" data-tone={host.state === 'running' && state === existingCopy.state.running ? 'green' : 'amber'}>{state}</span>
          {host.savedId && <span className="workstation-dialog-badge" data-tone="blue">
            {savedNames?.has(host.savedId) ? existingCopy.savedAs(savedNames.get(host.savedId)!) : existingCopy.saved}</span>}
        </div>
        {/* The address heads the row already. */}
        <dl className="workstation-dialog-info">
          <dt>{settingsCopy.version}</dt><dd>{host.version ? `${host.version}（${existingCopy.compare[host.compare]}）` : existingCopy.compare.unknown}</dd>
          <dt>{dialogCopy.dataDir}</dt><dd><code>{host.dataDir}</code></dd>
          <dt>{dialogCopy.workspaceDir}</dt><dd>{host.workspaceDir ? <code>{host.workspaceDir}</code> : existingCopy.volumes}</dd>
        </dl>
        {!connectOnly && host.compare === 'newer' && <p className="workstation-dialog-warning">{existingCopy.newer(host.version ?? '', appVersion)}</p>}
        {!connectOnly && host.compare === 'unknown' && <p className="workstation-dialog-warning">{existingCopy.unknownVersion}</p>}
        <div className="workstation-dialog-actions">{existingActions(host).filter(action => !connectOnly || action !== 'upgrade').map(action => <Button key={action} size="small"
          kind={action === 'upgrade' ? 'secondary' : 'primary'} disabled={busy} onClick={() => onAction(host, action)}>{label(host, action)}</Button>)}</div>
        {error?.container === host.container && <Outcome failure={error.failure} />}
      </li>;
    })}</ul>
  </section>;
}

/** What the host already in the plan's data directory (PrecheckResult.target) gets: kept and connected to, or reinstalled. */
export type TargetChoice = 'keep' | 'reinstall';

/** 直接连接 / 启动并连接 for the target host when it offers one: the choice that keeps it. */
export function keepAction(host: ExistingHost): 'connect' | 'start' | undefined {
  return existingActions(host).find((action): action is 'connect' | 'start' => action === 'connect' || action === 'start');
}

/**
 * The host this install's data directory already holds (owner 12-05: the same name is the same host). Keeping it —
 * connecting, or starting and connecting — is the choice offered first; 重装 says it changes the key, and the footer's
 * 「开始安装」 waits for its confirmation.
 */
export function TargetHost({ host, savedName, choice, confirmed, busy, onChoice, onConfirmed }: {
  host: ExistingHost; savedName?: string; choice: TargetChoice; confirmed: boolean; busy: boolean;
  onChoice(choice: TargetChoice): void; onConfirmed(confirmed: boolean): void;
}) {
  const ids = useId();
  const keep = keepAction(host);
  const target = existingCopy.target;
  return <section className="workstation-dialog-section workstation-dialog-target" aria-labelledby={`${ids}-title`}>
    <h3 id={`${ids}-title`}>{target.title}</h3>
    <p>{target.intro(host.dataDir, host.origin, savedName)}</p>
    <div className="workstation-dialog-choices" role="radiogroup" aria-label={target.choice}>
      {keep && <label><input type="radio" name={`${ids}-choice`} checked={choice === 'keep'} disabled={busy}
        onChange={() => onChoice('keep')} />{keep === 'connect' ? target.connect : target.start}</label>}
      <label><input type="radio" name={`${ids}-choice`} checked={choice === 'reinstall'} disabled={busy}
        onChange={() => onChoice('reinstall')} />{target.reinstall}</label>
    </div>
    {choice === 'reinstall' && <>
      <p className="workstation-dialog-warning">{target.warning}</p>
      <label className="workstation-dialog-confirm"><input type="checkbox" checked={confirmed} disabled={busy}
        onChange={event => onConfirmed(event.target.checked)} />{target.confirm}</label>
    </>}
  </section>;
}

const marks = { pass: '✓', warn: '△', fail: '✗' } as const;

/**
 * ③ 预检结果: each check with its mark, reason and fix; the missing Docker check offers the app's install or the manual
 * way, a taken port 「改用 N」 (`onUsePort`).
 */
export function CheckList({ checks, dockerInstall, facts, busy, docker, onUsePort }: {
  checks: readonly HostCheck[]; dockerInstall?: DockerInstallOffer; facts: HostFacts; busy: boolean;
  /** 「自动安装 Docker」 and its preview, under the Docker check. */
  docker: { open: boolean; onOpen(): void; panel: ReactNode };
  onUsePort?(port: number): void;
}) {
  return <ul className="workstation-dialog-checks" aria-label={checkCopy.title}>{checks.map(item => <li key={item.id} data-status={item.status}>
    <span className="workstation-dialog-mark" role="img" aria-label={checkCopy.status[item.status]}>{marks[item.status]}</span>
    <div className="workstation-dialog-check-body">
      <p>{item.message}</p>
      {item.fix && <CommandBlock label={item.message} text={item.fix} />}
      {item.id === 'docker' && item.status === 'fail' && dockerInstall && (dockerInstall.auto
        ? item.action === 'install-docker' && (docker.open ? docker.panel
          // Secondary: the footer's 「开始安装」 leads this step (K21).
          : <div className="workstation-dialog-actions"><Button size="small" disabled={busy} onClick={docker.onOpen}>{dockerCopy.action}</Button></div>)
        : <p className="workstation-dialog-note workstation-dialog-manual-docker">
          {dockerInstall.reason === 'systemd' ? dockerCopy.noSystemd : dockerCopy.unsupported(facts.system)}{'\n'}{dockerCopy.manual}</p>)}
      {item.action === 'use-port' && item.port !== undefined && onUsePort && <div className="workstation-dialog-actions">
        <Button size="small" disabled={busy} onClick={() => onUsePort(item.port!)}>{checkCopy.port.suggest(item.port)}</Button></div>}
    </div>
  </li>)}</ul>;
}

/** What installing Docker runs and writes, shown before the user confirms; only data-root can change. */
export function DockerPanel({ dataRoot, busy, onDataRoot, onCancel, onConfirm }: {
  dataRoot: string; busy: boolean; onDataRoot(value: string): void; onCancel(): void; onConfirm(): void;
}) {
  const ids = useId();
  const preview = dockerInstallPreview({ ...DEFAULT_DOCKER_OPTIONS, dataRoot });
  return <section className="workstation-dialog-section workstation-dialog-docker" aria-labelledby={`${ids}-title`}>
    <h3 id={`${ids}-title`}>{dockerCopy.title}</h3>
    <small className="desktop-field-hint">{dockerCopy.intro}</small>
    <Field label={dockerCopy.dataRoot} hint={dockerCopy.dataRootHint} error={preview.ok ? undefined : preview.message}>
      <input name="dataRoot" value={dataRoot} autoComplete="off" spellCheck={false} disabled={busy} onChange={event => onDataRoot(event.target.value)} />
    </Field>
    <p className="workstation-dialog-note">{dockerCopy.noMirror}</p>
    {preview.ok && <>
      <h4>{dockerCopy.commands}</h4>
      <pre className="workstation-dialog-command" aria-label={dockerCopy.commands} tabIndex={0}><code>{preview.commands.join('\n')}</code></pre>
      <h4>{dockerCopy.config(preview.config.path)}</h4>
      <pre className="workstation-dialog-command" aria-label={dockerCopy.config(preview.config.path)} tabIndex={0}><code>{preview.config.content}</code></pre>
    </>}
    <div className="workstation-dialog-actions">
      <Button size="small" disabled={busy} onClick={onCancel}>{dockerCopy.cancel}</Button>
      <Button size="small" kind="primary" disabled={busy || !preview.ok} onClick={onConfirm}>{dockerCopy.confirm}</Button>
    </div>
  </section>;
}

/**
 * The limits the install will use (blank fields are the server's 70 %; a value over the server's totals blocks) and
 * whether it starts the built-in AIHub.
 */
export function ResourceSummary({ facts, limits, aihub }: { facts: HostFacts; limits: Partial<ResourceLimits>; aihub: boolean }) {
  const defaults = defaultResources(facts);
  const found = resourceIssue(limits, facts);
  const text = limits.cpus === undefined && limits.memoryMiB === undefined
    ? resourcesCopy.defaults(defaults.cpus, memoryText(defaults.memoryMiB))
    : `${resourcesCopy.title}：${resourcesCopy.remote(limits.cpus ?? defaults.cpus, memoryText(limits.memoryMiB ?? defaults.memoryMiB),
      facts.cpus, memoryText(facts.memoryMiB))}`;
  return <div className="workstation-dialog-resources">
    <p>{text}</p>
    <p>{aihubCopy.summary(aihub)}</p>
    {found && <p className="desktop-field-error" role="alert">{found.message}</p>}
  </div>;
}

/** A failure's sentence and, when it has one, the fix to run on the server. */
export function Outcome({ failure }: { failure: WorkstationFailure | SshFailure }) {
  return <div className="workstation-dialog-outcome">
    <p className="desktop-form-error" role="alert">{failure.message}</p>
    {'fix' in failure && failure.fix && <CommandBlock label={failure.message} text={failure.fix} />}
  </div>;
}

// ---- ④ 安装日志 ----

export type RunResult = WorkstationResult<{ id: WorkstationId }> | SshFailure | { ok: true };
export type RunState = {
  id: string;
  kind: RemoteRunKind;
  phase?: HostInstallPhase | DockerInstallPhase;
  /** The last MAX_LOG_LINES lines. */
  lines: string[];
  startedAt: number;
  endedAt?: number;
  result?: RunResult;
};
type RunEvent = Extract<RemoteInstallEvent, { type: 'done' }>;

export const MAX_LOG_LINES = 2000;

/**
 * The run this dialog started, from the bridge's events. Events of a run whose id install() has not returned yet are
 * kept and replayed once begin() names it. `onDone` gets each run's outcome once, from the event or from finish().
 */
export function useRemoteRun(remote: RemoteInstall | undefined, onDone: (kind: RemoteRunKind, result: RunResult, id: string) => void) {
  const [run, setRun] = useState<RunState>();
  const current = useRef<string>(undefined);
  const ended = useRef(new Set<string>());
  const early = useRef(new Map<string, RemoteInstallEvent[]>());
  const done = useRef(onDone);
  useLayoutEffect(() => { done.current = onDone; });

  const end = useCallback((id: string, kind: RemoteRunKind, result: RunResult) => {
    if (ended.current.has(id)) return;
    ended.current.add(id);
    setRun(state => state?.id === id ? { ...state, result, endedAt: Date.now() } : state);
    done.current(kind, result, id);
  }, []);

  const apply = useCallback((event: RemoteInstallEvent) => {
    if (event.type === 'done') return end(event.run, event.kind, (event as RunEvent).result);
    setRun(state => {
      if (state?.id !== event.run || state.result) return state;
      return event.type === 'phase' ? { ...state, phase: event.phase }
        : { ...state, lines: [...state.lines, ...event.lines].slice(-MAX_LOG_LINES) };
    });
  }, [end]);

  useEffect(() => remote?.onEvent(event => {
    if (event.run === current.current) return apply(event);
    if (ended.current.has(event.run)) return;
    const queue = early.current.get(event.run) ?? [];
    if (queue.length < 500) queue.push(event);
    early.current.set(event.run, queue);
    // Only the newest few unknown runs are worth keeping.
    if (early.current.size > 8) early.current.delete(early.current.keys().next().value!);
  }), [remote, apply]);

  const begin = useCallback((id: string, kind: RemoteRunKind) => {
    current.current = id;
    setRun({ id, kind, lines: [], startedAt: Date.now() });
    const queue = early.current.get(id) ?? [];
    early.current.delete(id);
    for (const event of queue) apply(event);
  }, [apply]);

  const reset = useCallback(() => {
    current.current = undefined;
    setRun(undefined);
  }, []);

  return { run, begin, end, reset };
}

function clock(seconds: number) {
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * ④: the phases (● reached, ○ to come), the time so far and the log, following its end unless scrolled up; for a host
 * install, the built-in AIHub's warning (`aihub`: the plan asked to start it).
 */
export function RunView({ run, aihub = false }: { run: RunState; aihub?: boolean }) {
  const labels: Record<string, string> = run.kind === 'docker' ? installerCopy.dockerPhase : installerCopy.phase;
  const phases = Object.keys(labels);
  const at = run.result?.ok ? phases.length : run.phase ? phases.indexOf(run.phase) : -1;
  const now = useNow(1_000, !run.endedAt);
  const log = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    const element = log.current;
    if (element && follow.current) element.scrollTop = element.scrollHeight;
  }, [run.lines]);
  const seconds = Math.max(0, Math.floor(((run.endedAt ?? now) - run.startedAt) / 1000));
  // The installer's own step inside 「安装」 (download, load, health check, going back), from its progress lines.
  const progress = run.kind === 'host' && run.phase === 'install' ? installerProgress(run.lines) : undefined;
  return <div className="workstation-dialog-run">
    <div className="workstation-dialog-phases">
      <ol>{phases.map((phase, index) => <li key={phase} data-state={index < at ? 'done' : index === at ? 'current' : undefined}
        aria-current={index === at ? 'step' : undefined}>{labels[phase]}</li>)}</ol>
      <span className="workstation-dialog-elapsed">{installerCopy.elapsed(clock(seconds))}</span>
    </div>
    {run.kind === 'host' && !run.result && progress && <p className="workstation-dialog-progress" role="status">{progress.text}</p>}
    <pre ref={log} className="workstation-dialog-log" role="log" aria-label={wizard.log} tabIndex={0} onScroll={event => {
      const element = event.currentTarget;
      follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
    }}>{run.lines.join('\n')}</pre>
    {run.kind === 'host' && <AihubNote lines={run.lines} requested={aihub} />}
    {run.result && (run.result.ok
      ? <p className="workstation-dialog-tested" role="status">{run.kind === 'docker' ? dockerCopy.done : installerCopy.opening}</p>
      : <Outcome failure={run.result} />)}
  </div>;
}
