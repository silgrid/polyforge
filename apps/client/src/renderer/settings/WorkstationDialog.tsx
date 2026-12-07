import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type {
  DockerInstallOptions, ExistingHost, InstallKey, InstallPlan, PrecheckResult, RemoteInstallField, RemoteRunKind,
  SshFailure, SshHostKey, SshIdentity, SshTarget, WorkstationDraft, WorkstationFailure, WorkstationId, WorkstationResult,
} from '../../shared/client-app-bridge.ts';
import { LOCAL_ORIGIN } from '../../shared/local-workstation-bridge.ts';
import { WORKSTATION_COPY } from '../../shared/workstation-copy.ts';
import {
  defaultDataDir, DEFAULT_DOCKER_OPTIONS, DEFAULT_SSH_PORT, DEFAULT_SSH_USER, installAddressIssue,
  installCommand, installerOutcome, installPathIssue, keyIssue, linkedWorkspaceDir, loopbackHost, nameIssue, normalizeInstallPath, parseAddress, parseLimit,
  installAddress, parseOrigin, parsePort, parseSshTarget, resourceIssue, splitHostAddress, splitPastedAddress, sshAuthIssue,
  sshTargetIssue,
} from '../../shared/workstation-install.ts';
import type { FieldIssue, WorkstationIssue, WorkstationScheme } from '../../shared/workstation-install.ts';
import { copyText } from '../clipboard.ts';
import { bridgeFailure, remoteInstallBridge, settle, settleRemote } from '../client-workstations.ts';
import type { ClientHosts } from '../client-workstations.ts';
import { Button, ConfirmDialog, Dialog, Field } from '../ui/index.ts';
import {
  AihubField, AihubNote, CheckList, DockerPanel, ExistingHosts, HostKeyCard, LoginPending, LoginProblem, Outcome, ResourceFields,
  ResourceSummary, RunView, SshLoginFields, StepBar, TargetHost, ATTACH_STEPS, keepAction, useRemoteRun,
} from './RemoteInstallSteps.tsx';
import type { ExistingAction, RunResult, SshFormValues, TargetChoice, WizardStep } from './RemoteInstallSteps.tsx';
import '../workstations.css';

const { dialog: copy, err, ssh: sshCopy, check: checkCopy, installer: installerCopy, docker: dockerCopy, settings: settingsCopy,
  wizard, aihub: aihubCopy, existing: existingCopy, attach: attachCopy } = WORKSTATION_COPY;
type Mode = 'install' | 'connect';
/** How 连接已有主机 gets the host: its address and key typed in, or found on its server over SSH. */
type Via = 'key' | 'ssh';
type Found = { pending?: boolean; hosts?: ExistingHost[]; failure?: SshFailure };
type FormField = RemoteInstallField;
type Touched = ReadonlySet<FormField>;
type Failure = WorkstationFailure | SshFailure;
/** What a run installs, kept for 「重试」. */
type RunRequest = { kind: 'host'; plan: InstallPlan; key: InstallKey; replace?: string } | { kind: 'docker'; options: DockerInstallOptions };
type Login = { target: SshTarget; pending?: boolean; failure?: SshFailure };
type Precheck = { pending?: boolean; result?: PrecheckResult; failure?: SshFailure };

/** The form field a bridge failure points at; 'install' and none show under the form. */
function formField(field: Failure['field']): FormField | undefined {
  return field === 'origin' ? 'address' : field === 'install' ? undefined : field;
}

const hostKeyFailure = (failure?: SshFailure): failure is SshFailure & { hostKey: SshHostKey } =>
  Boolean(failure?.hostKey) && (failure?.code === 'host-unknown' || failure?.code === 'host-changed');
/** The server has seen the password: it is not kept for another try. */
const passwordUsed = new Set<string>(['auth-rejected', 'password-not-allowed', 'key-not-accepted']);
const sessionGone = (value: unknown) => (value as { ok?: boolean; code?: string } | null)?.ok === false &&
  (value as { code?: string }).code === 'not-found';
/** How long ⑤ 完成 stays before the dialog closes; the new host's window is already in front. */
const DONE_CLOSE_MS = 1500;

/**
 * The page's id for a call the dialog may abandon (connect's and the hosts bridge's `attempt`): 32 hex digits, from
 * getRandomValues, which a host page over plain HTTP has too.
 */
function newAttempt(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export type WorkstationDialogProps = {
  hosts: ClientHosts;
  onClose(): void;
};

/**
 * 「添加远程主机」 (design workstation.js:208-290). Nothing is saved until the host accepts the key; the page keeps no
 * key, the Mac app stores it. A saved host's name, address and key are edited in place on Settings → 主机.
 *
 * 「新建 Docker 主机」 in a Mac app with SSH install (polyforgeClient.remoteInstall) is a wizard (plan-ssh §6.2): ① the
 * form with the SSH login, ② the login and the server's fingerprint, ③ the precheck with the hosts already there and the
 * Docker offer, ④ the live install log, ⑤ done (the app opens the new host). The copied install command stays under
 * 「手动安装」. 「连接已有主机」 offers 「通过 SSH」 with that bridge: ① the name and the SSH login, ② the login, ③ the hosts on
 * the server (直接连接 / 启动并连接: the app reads the host's address and key there), ④ done. Without that bridge the
 * command is all there is, as before: transition for Mac apps before the SSH wizard
 * (0.3.0 dev builds); 删除条件：v0.3.0 正式版发布时删除（owner 2026-12-02，Q1）: legacyForm, legacyFooter and the bridge check go, the wizard is the only form.
 */
export function WorkstationDialog({ hosts, onClose }: WorkstationDialogProps) {
  const ids = useId();
  const [remote] = useState(remoteInstallBridge);
  const [mode, setMode] = useState<Mode>('install');
  const [via, setVia] = useState<Via>('key');
  const [found, setFound] = useState<Found>({});
  const [name, setName] = useState('');
  const [scheme, setScheme] = useState<WorkstationScheme>('https');
  const [address, setAddress] = useState('');
  const [port, setPort] = useState('8443');
  // A new Docker host's data directory follows its name (defaultDataDir) until it is edited, and the workspace
  // directory the data directory until it is edited.
  const [dataDir, setDataDir] = useState('');
  const [dataDirEdited, setDataDirEdited] = useState(false);
  const [workspaceDir, setWorkspaceDir] = useState('');
  const [workspaceEdited, setWorkspaceEdited] = useState(false);
  const [generatedKey, setGeneratedKey] = useState('');
  const [typedKey, setTypedKey] = useState('');
  const [cpus, setCpus] = useState('');
  const [memory, setMemory] = useState('');
  // 「同时启动内置 AIHub」: the installer's --aihub, off by default.
  const [aihub, setAihub] = useState(false);
  const [sshForm, setSshForm] = useState<SshFormValues>({ host: '', port: String(DEFAULT_SSH_PORT), user: DEFAULT_SSH_USER, method: 'key', password: '' });
  // The server follows the address until it is edited.
  const [sshHostEdited, setSshHostEdited] = useState(false);
  const [keyShown, setKeyShown] = useState(false);
  // What blurring a new Docker host's address moved to the protocol and port fields.
  const [moved, setMoved] = useState('');
  const [identity, setIdentity] = useState<SshIdentity>();
  const [identityError, setIdentityError] = useState('');
  // A field's problem shows once the field lost focus, or after 「测试」 or the submit was tried.
  const [touched, setTouched] = useState<Touched>(new Set());
  const [attempted, setAttempted] = useState(false);
  const [pending, setPending] = useState<'test' | 'save' | 'start' | 'host' | 'cancel'>();
  const [failure, setFailure] = useState<Failure>();
  const [tested, setTested] = useState(false);
  const [copied, setCopied] = useState('');

  const [step, setStep] = useState<WizardStep>('form');
  const [login, setLogin] = useState<Login>();
  const [verified, setVerified] = useState(false);
  const [precheck, setPrecheck] = useState<Precheck>({});
  // The host already in the plan's data directory (PrecheckResult.target): kept (the default when it can be connected
  // to) or reinstalled once confirmed.
  const [targetChoice, setTargetChoice] = useState<TargetChoice>();
  const [replaceConfirmed, setReplaceConfirmed] = useState(false);
  const [dockerOpen, setDockerOpen] = useState(false);
  const [dataRoot, setDataRoot] = useState(DEFAULT_DOCKER_OPTIONS.dataRoot);
  const [hostAction, setHostAction] = useState<{ container: string; action: ExistingAction }>();
  const [hostError, setHostError] = useState<{ container: string; failure: Failure }>();
  const [startError, setStartError] = useState<Failure>();
  const [lastRun, setLastRun] = useState<RunRequest>();
  const [confirm, setConfirm] = useState<'cancel' | 'close'>();
  // The host install whose 'done' led to ⑤, if one did.
  const [doneRun, setDoneRun] = useState<string>();
  const [focusPassword, setFocusPassword] = useState(false);
  const session = useRef<{ id: string; target: SshTarget }>(undefined);
  // × and Esc close the dialog at any time (owner 12-03): what is still running is abandoned (abandonAll), and a
  // late answer changes nothing once `closed` is set.
  const closed = useRef(false);
  const abandon = useRef(new Set<() => void>());
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const stepRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLDivElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const { run, begin, end, reset } = useRemoteRun(remote, runDone);
  const running = Boolean(run && !run.result);
  const live = useRef({ running, runId: run?.id });
  useLayoutEffect(() => { live.current = { running, runId: run?.id }; });

  const installer = hosts.installer;
  const install = Boolean(installer) && mode === 'install';
  const wizardOn = install && Boolean(remote);
  // 通过 SSH: only with the SSH bridge (the Mac app; a phone and an older app have the address and key only).
  const attach = Boolean(installer) && mode === 'connect' && via === 'ssh' && Boolean(remote);
  const sshFlow = wizardOn || attach;
  useEffect(() => {
    let active = true;
    hosts.bridge.generateKey().then(key => { if (active) setGeneratedKey(key); }, () => {});
    return () => { active = false; };
  }, [hosts.bridge]);
  useEffect(() => {
    if (!sshFlow || !remote || identity) return;
    let active = true;
    remote.identity().then(found => { if (active) setIdentity(found); }, error => { if (active) setIdentityError(bridgeFailure(error).message); });
    return () => { active = false; };
  }, [sshFlow, remote, identity]);
  // Leaving the dialog abandons what still runs, ends its SSH session (the app drops a request on it) and any run.
  useEffect(() => () => {
    clearTimeout(closeTimer.current);
    abandonAll();
    if (!remote) return;
    if (live.current.running && live.current.runId) void remote.cancel(live.current.runId).catch(() => {});
    if (session.current) void remote.close(session.current.id).catch(() => {});
  }, [remote]);
  const shownStep = useRef(step);
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    if (step !== 'form') return stepRef.current?.focus({ preventScroll: true });
    // Back on the form: the first field with a problem, else the first field.
    const fields = formRef.current?.querySelectorAll<HTMLElement>('input:not(:disabled):not([readonly]), select:not(:disabled)');
    const list = [...fields ?? []];
    (list.find(field => field.getAttribute('aria-invalid') === 'true') ?? list[0])?.focus();
  }, [step]);
  useEffect(() => {
    if (!focusPassword) return;
    passwordRef.current?.focus();
    setFocusPassword(false);
  }, [focusPassword]);

  const others = hosts.rows ?? [];
  // A new Docker host's address field holds the host only: a protocol or port typed there counts as those fields'
  // (blurring moves it there), so the address always carries the published port. Connecting takes a whole address.
  const typed = install ? splitHostAddress(address) : undefined;
  const portNumber = parsePort(typed?.port ?? port);
  const parsed = typed ? installAddress(typed.scheme ?? scheme, typed.host, portNumber) : parseAddress(scheme, address);
  const addressIssue = !parsed.ok ? parsed
    : parsed.origin === LOCAL_ORIGIN ? issue('address', err.isLocal)
      : others.some(row => row.origin === parsed.origin) ? issue('address', err.duplicate) : undefined;
  const endpointIssue = install && parsed.ok && !addressIssue ? installAddressIssue(parsed, portNumber) : undefined;
  const pathIssue = install ? installPathIssue(dataDir, workspaceDir) : undefined;
  const key = install ? generatedKey : typedKey;
  const limits = wizardOn ? { cpus: parseLimit(cpus), memoryMiB: parseLimit(memory) } : {};
  // Only the wizard has the checkbox; the plan and the manual command carry `aihub: true` when it is ticked.
  const startAihub = wizardOn && aihub ? { aihub: true as const } : {};
  const sshHost = sshHostEdited ? sshForm.host : typed?.host ?? '';
  const sshTarget = { host: sshHost, port: parsePort(sshForm.port), user: sshForm.user };
  const auth = sshForm.method === 'password' ? { method: 'password' as const, password: sshForm.password } : { method: 'key' as const };
  // The host's own fields (the manual add needs these) and the SSH login's.
  const hostIssues = collect([nameIssue(name, others.map(row => row.name)), addressIssue, endpointIssue, pathIssue, keyIssue(key),
    wizardOn ? resourceIssue(limits) : undefined]);
  const sshIssues = collect(sshFlow ? [sshTargetIssue(sshTarget), sshAuthIssue(auth)] : []);
  // 通过 SSH asks for the name and the login only: the address and key come from the server.
  const attachIssues = collect(attach ? [nameIssue(name, others.map(row => row.name))] : []);
  const command = install && installer && parsed.ok && !addressIssue && !endpointIssue && !pathIssue && !keyIssue(generatedKey)
    ? installCommand({
      scheme: parsed.scheme, host: parsed.host, port: portNumber, dataDir, workspaceDir, key: generatedKey,
      installer, ...definedLimits(limits), ...startAihub,
    }) : undefined;

  const shows = (field: FormField) => attempted || touched.has(field) || (field === 'address' && touched.has('port'));
  const failureField = failure && formField(failure.field);
  // What the app said about a field stays until the field changes; then the form's own rules speak.
  const problem = (field: FormField) => (failureField === field ? failure?.message : undefined)
    || (shows(field) && ((attach ? attachIssues : hostIssues).get(field) ?? sshIssues.get(field))) || undefined;
  const formError = failure && !failureField ? failure.message : undefined;

  /** The data directory takes `value`; the workspace directory follows it until it is edited. */
  function followDataDir(value: string) {
    setDataDir(value);
    if (!workspaceEdited) setWorkspaceDir(linkedWorkspaceDir(value) ?? workspaceDir);
  }

  /** A new name moves the data directory along (defaultDataDir) until it is edited: another name, another host. */
  function followName(value: string) {
    if (!dataDirEdited) followDataDir(defaultDataDir(value) ?? '');
  }

  function touch(...fields: FormField[]) {
    setTouched(current => fields.every(field => current.has(field)) ? current : new Set([...current, ...fields]));
  }

  /** Any change drops what the last 「测试」 or submit said. */
  function changed() {
    setFailure(undefined);
    setTested(false);
    setCopied('');
    setMoved('');
  }

  /** Blurring a new Docker host's address moves a protocol or port typed there to its own field, and says so. */
  function settleAddress() {
    touch('address');
    if (!typed || (typed.host === address && !typed.scheme && typed.port === undefined)) return;
    setAddress(typed.host);
    if (typed.scheme) setScheme(typed.scheme);
    if (typed.port !== undefined) setPort(typed.port);
    setMoved(typed.scheme || typed.port !== undefined ? copy.moved(typed.scheme, typed.port) : '');
  }

  /**
   * Runs `call` so that closing the dialog meanwhile abandons it with `abandonIt`; the caller drops the answer when
   * `closed` is set by then.
   */
  async function abandonable<T>(call: () => Promise<T>, abandonIt: () => void): Promise<T> {
    abandon.current.add(abandonIt);
    try { return await call(); } finally { abandon.current.delete(abandonIt); }
  }

  function abandonAll() {
    closed.current = true;
    const running = [...abandon.current];
    abandon.current.clear();
    for (const abandonIt of running) abandonIt();
  }

  /** 「测试」 and the add through the hosts bridge, abandoned by its own `attempt` (an older app runs it to its end). */
  function hostCall<T>(call: (attempt: string) => Promise<T>): Promise<T> {
    const attempt = newAttempt();
    return abandonable(() => call(attempt), () => {
      const abort = hosts.bridge.abort;
      if (typeof abort === 'function') void abort(attempt).catch(() => {});
    });
  }

  /** A login, abandoned by its own `attempt` (close); one that still comes back after the close is ended at once. */
  async function connect(input: Parameters<NonNullable<typeof remote>['connect']>[0]) {
    if (!remote) return { ok: false as const, code: 'not-found' as const, message: sshCopy.fail['not-found'] };
    const attempt = newAttempt();
    const result = await abandonable(() => settleRemote(() => remote.connect({ ...input, attempt })),
      () => void remote.close(attempt).catch(() => {}));
    if (closed.current && result.ok) void remote.close(result.session).catch(() => {});
    return result;
  }

  /** 「测试」 needs the address and key (and a new Docker host's port); the submit needs every host field. */
  async function runHost(which: 'test' | 'save', fields: readonly FormField[], call: (origin: string, attempt: string) => Promise<WorkstationResult>) {
    if (pending) return;
    if (which === 'save') setAttempted(true);
    else touch(...fields);
    changed();
    if (!parsed.ok || (which === 'save' ? hostIssues.size > 0 : fields.some(field => hostIssues.has(field)))) return;
    setPending(which);
    const origin = parsed.origin;
    const result = await hostCall(attempt => call(origin, attempt));
    if (closed.current) return;
    setPending(undefined);
    if (!result.ok) setFailure(result);
    else if (which === 'test') setTested(true);
    // Saved and opened: this window is hidden or reloading now.
    else onClose();
  }

  function test() {
    void runHost('test', install ? ['address', 'port', 'key'] : ['address', 'key'], (origin, attempt) => settle(() => hosts.bridge.test({
      origin, ...(key && { key }), attempt,
    })));
  }

  function add() {
    void runHost('save', [], (origin, attempt) => settle(() => hosts.bridge.add({ ...draft(origin), attempt })));
  }

  function submit() {
    if (!sshFlow) return add();
    if (step === 'form') void startLogin();
  }

  function draft(origin: string): WorkstationDraft {
    return {
      name: name.trim(), origin, key, ...(install && parsed.ok && { install: {
        scheme: parsed.scheme, host: parsed.host, port: portNumber,
        dataDir: normalizeInstallPath(dataDir), workspaceDir: normalizeInstallPath(workspaceDir),
      } }),
    };
  }

  function copyCommand(text: string) {
    copyText(text).then(() => setCopied(copy.copied), () => setCopied(copy.copyFailed));
  }

  // ---- The SSH wizard ----

  function plan(): InstallPlan | undefined {
    if (!parsed.ok) return undefined;
    return {
      scheme: parsed.scheme, host: parsed.host, port: portNumber,
      dataDir: normalizeInstallPath(dataDir), workspaceDir: normalizeInstallPath(workspaceDir), ...definedLimits(limits), ...startAihub,
    };
  }

  function closeSession() {
    const current = session.current;
    session.current = undefined;
    if (current && remote) void remote.close(current.id).catch(() => {});
  }

  function closeDialog() {
    clearTimeout(closeTimer.current);
    abandonAll();
    closeSession();
    onClose();
  }

  /**
   * ⑤: the app has added and opened the host (this window is hidden now); the dialog goes shortly after (the effect
   * below). `run`: the host install that got here, whose log may keep the dialog open instead.
   */
  function finished(run?: string) {
    setDoneRun(run);
    setStep('done');
  }

  /** ⑤ 「打开主机」: the host the app added without opening it; the dialog goes once it is in front. */
  async function openAdded(id: WorkstationId) {
    if (pending) return;
    setPending('host');
    setStartError(undefined);
    const result = await settle(() => hosts.bridge.open(id));
    if (closed.current) return;
    setPending(undefined);
    if (result.ok) closeDialog();
    else setStartError(result);
  }

  /** A call on the session; a session the app ended ('not-found') is logged in again with the app key, once. */
  async function onSession<T>(call: (id: string) => Promise<T>): Promise<T | SshFailure> {
    const current = session.current;
    if (!remote || !current) return { ok: false, code: 'not-found', message: sshCopy.fail['not-found'] };
    const first = await settleRemote(() => call(current.id));
    if (!sessionGone(first) || closed.current) return first;
    const again = await connect({ ...current.target, auth: { method: 'key' } });
    if (!again.ok) return again;
    if (closed.current) return { ok: false, code: 'cancelled', message: sshCopy.fail.cancelled };
    session.current = { id: again.session, target: current.target };
    return settleRemote(() => call(again.session));
  }

  /** ① → ②: checks the whole form, logs in, and on success goes on to the precheck. */
  async function startLogin(trust?: { trust: string; replace?: true }) {
    if (!remote || pending || login?.pending) return;
    setAttempted(true);
    changed();
    const target = parseSshTarget(sshTarget);
    const formReady = attach ? attachIssues.size === 0 : parsed.ok && hostIssues.size === 0;
    if (!formReady || sshIssues.size > 0 || !target.ok) {
      // e.g. 「重试」 after the server saw the password: it has to be typed again.
      setLogin(undefined);
      setStep('form');
      if (sshIssues.has('password')) setFocusPassword(true);
      return;
    }
    const { ok: _, ...where } = target;
    closeSession();
    setStep('login');
    setLogin({ target: where, pending: true });
    const result = await connect({ ...where, auth, ...trust });
    if (closed.current) return;
    if (result.ok) {
      // The app key is on the server now: a later login uses it, and the password is gone.
      setSshForm(form => ({ ...form, method: 'key', password: '' }));
      session.current = { id: result.session, target: where };
      setLogin(undefined);
      return attach ? findHosts() : check();
    }
    if (passwordUsed.has(result.code)) setSshForm(form => ({ ...form, password: '' }));
    const field = formField(result.field) ?? (result.code === 'auth-rejected' && auth.method === 'password' ? 'password' : undefined);
    if (field) {
      setLogin(undefined);
      setStep('form');
      setFailure({ ...result, field });
      return;
    }
    setVerified(false);
    setLogin({ target: where, failure: result });
  }

  /** ② 「改用密码」: back to the form with the password field. */
  function usePassword() {
    setSshForm(form => ({ ...form, method: 'password' }));
    setLogin(undefined);
    setStep('form');
    setFocusPassword(true);
  }

  function backToForm() {
    closeSession();
    setLogin(undefined);
    setPrecheck({});
    setFound({});
    setHostError(undefined);
    setDockerOpen(false);
    setStartError(undefined);
    reset();
    setStep('form');
  }

  /**
   * ③: the precheck again (the app logs in again first). `stay` keeps ④ on screen meanwhile (after Docker installed);
   * `wanted` replaces the form's plan (「改用 N」 before its port reaches the form's state).
   */
  async function check(stay = false, wanted = plan()) {
    if (!remote || !wanted) return;
    setTargetChoice(undefined);
    setReplaceConfirmed(false);
    if (!stay) {
      setStep('precheck');
      setPrecheck({ pending: true });
    }
    setDockerOpen(false);
    setStartError(undefined);
    setHostError(undefined);
    const result = await onSession(id => remote.precheck(id, wanted));
    if (closed.current) return;
    if (stay) reset();
    setStep('precheck');
    setPrecheck(result.ok ? { result } : { failure: result });
  }

  /** 通过 SSH ③: the server's Polyforge hosts (the app logs in again first when the session is gone). */
  async function findHosts() {
    if (!remote) return;
    setStep('hosts');
    setFound({ pending: true });
    setHostError(undefined);
    const result = await onSession(id => remote.hosts(id));
    if (closed.current) return;
    setFound(result.ok ? { hosts: result.hosts } : { failure: result });
  }

  /** ③ 「改用新建 Docker 主机」: the install wizard, with the same SSH login filled in. */
  function toInstall() {
    backToForm();
    setMode('install');
    setVia('key');
  }

  /** 「改用 N」: the port field takes N and the precheck runs again with it. */
  function usePort(next: number) {
    const wanted = plan();
    setPort(String(next));
    if (wanted) void check(false, { ...wanted, port: next });
  }

  async function startRun(request: RunRequest) {
    if (!remote || pending) return;
    setPending('start');
    setStartError(undefined);
    setHostError(undefined);
    const result = await onSession(id => request.kind === 'host'
      ? remote.install(id, { name: name.trim(), plan: request.plan, key: request.key, ...(request.replace && { replace: request.replace }) })
      : remote.installDocker(id, request.options));
    if (closed.current) return;
    setPending(undefined);
    if (!result.ok) return setStartError(result);
    setLastRun(request);
    setDockerOpen(false);
    begin(result.run, request.kind);
    setStep('run');
  }

  function runDone(kind: RemoteRunKind, result: RunResult, id: string) {
    if (!result.ok) return;
    if (kind === 'docker') void check(true);
    else finished(id);
  }

  async function cancelRun() {
    const current = run;
    if (!remote || !current || current.result) return;
    setPending('cancel');
    await remote.cancel(current.id).catch(() => {});
    setPending(undefined);
    // The run's own 'done' normally came first.
    end(current.id, current.kind, { ok: false, code: 'cancelled', message: sshCopy.fail.cancelled });
  }

  /** ④ after the installer finished but adding failed (the Mac cannot reach it yet): add it again, no reinstall. */
  async function reconnect() {
    const wanted = lastRun?.kind === 'host' ? lastRun.plan : undefined;
    const origin = wanted && parseOrigin(`${wanted.scheme}://${wanted.host}:${wanted.port}`);
    if (!remote || !origin?.ok || pending) return;
    setPending('host');
    setStartError(undefined);
    const found = await onSession(id => remote.hosts(id));
    const host = found.ok ? found.hosts.find(row => row.origin === origin.origin) : undefined;
    const result = !found.ok ? found : host
      ? await onSession(id => remote.connectExisting(id, { container: host.container, name: name.trim() }))
      : { ok: false as const, code: 'not-found' as const, message: WORKSTATION_COPY.fail.notFound };
    if (closed.current) return;
    setPending(undefined);
    if (result.ok) finished();
    else setStartError(result);
  }

  async function existingAction(host: ExistingHost, action: ExistingAction) {
    if (!remote || pending) return;
    if (action === 'upgrade') {
      const origin = parseOrigin(host.origin);
      if (!origin.ok) return;
      // An HTTP host on a non-loopback address is reinstalled over HTTPS on the same host and port, as the installer's
      // --upgrade moves it (dev.31); the saved one follows it when it is added again.
      const scheme = origin.scheme === 'http' && !loopbackHost(origin.host) ? 'https' : origin.scheme;
      return startRun({ kind: 'host', key: { kind: 'keep', container: host.container }, plan: {
        scheme, host: origin.host, port: origin.port, dataDir: host.dataDir,
        workspaceDir: host.workspaceDir ?? normalizeInstallPath(workspaceDir), ...definedLimits(limits), ...startAihub,
      } });
    }
    setPending('host');
    setHostAction({ container: host.container, action });
    setHostError(undefined);
    const input = { container: host.container, name: name.trim() };
    const result = await onSession(id => action === 'start' ? remote.startExisting(id, input) : remote.connectExisting(id, input));
    if (closed.current) return;
    setPending(undefined);
    setHostAction(undefined);
    if (result.ok) finished();
    else setHostError({ container: host.container, failure: result });
  }

  /**
   * ×, Esc and 取消: close at once, abandoning a login, precheck, test or add still running (owner 12-03); a running
   * install or Docker install asks first, then is cancelled (the confirm below).
   */
  function requestClose() {
    if (running) return setConfirm('close');
    closeDialog();
  }

  // ---- What shows ----

  const addressHint = [copy.addressHintConnect, scheme === 'http' ? copy.httpHint : ''].filter(Boolean).join(' ');
  const addressError = problem('address');
  const portError = problem('port');
  const busy = Boolean(pending) || Boolean(login?.pending) || Boolean(precheck.pending) || Boolean(found.pending);
  const facts = precheck.result?.facts;
  // The host the plan's data directory holds, and what is done with it: kept first when it offers 直接连接 / 启动并连接.
  const target = precheck.result?.target === undefined ? undefined : precheck.result.hosts.find(host => host.container === precheck.result?.target);
  const keep = target && keepAction(target);
  const choice: TargetChoice = targetChoice ?? (keep ? 'keep' : 'reinstall');
  const savedNames = new Map(others.map(row => [row.id, row.name]));
  const blocked = !precheck.result || precheck.result.checks.some(item => item.status === 'fail') ||
    Boolean(facts && resourceIssue(limits, facts));
  const runFailed = run?.result && !run.result.ok;
  // The installer finished: only adding the host is left to redo.
  const installed = run?.kind === 'host' && (run.phase === 'verify' || run.phase === 'open');
  // The run's own plan asked for the built-in AIHub (the form may have changed since).
  const aihubAsked = lastRun?.kind === 'host' && lastRun.plan.aihub === true;
  // ⑤ after an install whose built-in AIHub failed to start (`AIHub: failed CODE`): the app added the host without
  // opening it (main/remote-install.ts), so the dialog stays with the reason and 「打开主机」. Any other ⑤ closes shortly
  // after, the new host in front.
  const doneResult = step === 'done' && run?.kind === 'host' && run.id === doneRun ? run.result : undefined;
  const doneAihub = doneResult?.ok && run ? installerOutcome(run.lines).aihub : undefined;
  const doneId = doneResult?.ok && 'id' in doneResult && typeof doneResult.id === 'string' ? doneResult.id : undefined;
  const keptHost = doneId && doneAihub && !doneAihub.running ? doneId : undefined;
  useEffect(() => {
    if (step !== 'done' || keptHost) return;
    closeTimer.current = setTimeout(closeDialog, DONE_CLOSE_MS);
    return () => clearTimeout(closeTimer.current);
  }, [step, keptHost]);

  // A Mac app without the SSH bridge (dev builds before the wizard). 删除条件：v0.3.0 正式版发布时删除（owner 2026-12-02，Q1）
  const legacyFooter = <>
    <Button onClick={requestClose}>{copy.cancel}</Button>
    <Button disabled={busy || installer === undefined} onClick={test}>{pending === 'test' ? copy.pending : copy.test}</Button>
    <Button kind="primary" type="submit" disabled={busy || installer === undefined}>
      {pending === 'save' ? copy.pending : copy.add}</Button>
  </>;
  const loginFailure = login?.failure;
  const footer = !sshFlow ? legacyFooter : step === 'form' ? <>
    <Button onClick={requestClose}>{copy.cancel}</Button>
    <Button kind="primary" type="submit" disabled={busy || (!attach && !generatedKey)}>{attach ? attachCopy.connect : sshCopy.connect}</Button>
  </> : step === 'hosts' ? <>
    <Button disabled={busy} onClick={backToForm}>{checkCopy.back}</Button>
    <Button disabled={busy} onClick={() => void findHosts()}>{attachCopy.refind}</Button>
  </> : step === 'login' ? <>
    <Button disabled={busy} onClick={backToForm}>{checkCopy.back}</Button>
    {hostKeyFailure(loginFailure) ? loginFailure.code === 'host-changed'
      ? <Button kind="danger" disabled={busy || !verified}
        onClick={() => void startLogin({ trust: loginFailure.hostKey.fingerprint, replace: true })}>{sshCopy.trustNew}</Button>
      : <Button kind="primary" disabled={busy} onClick={() => void startLogin({ trust: loginFailure.hostKey.fingerprint })}>{sshCopy.trust}</Button>
      : loginFailure && <>
        {loginFailure.code === 'auth-rejected' && auth.method === 'key' && <Button disabled={busy} onClick={usePassword}>{sshCopy.usePassword}</Button>}
        <Button kind="primary" disabled={busy} onClick={() => void startLogin()}>{sshCopy.retry}</Button>
      </>}
  </> : step === 'precheck' ? <>
    <Button disabled={busy} onClick={backToForm}>{checkCopy.back}</Button>
    <Button disabled={busy} onClick={() => void check()}>{checkCopy.recheck}</Button>
    {target && choice === 'keep' && keep
      ? <Button kind="primary" disabled={busy} onClick={() => void existingAction(target, keep)}>
        {hostAction?.container === target.container ? copy.pending : keep === 'connect' ? existingCopy.connect : existingCopy.start}</Button>
      : <Button kind="primary" disabled={busy || blocked || Boolean(target && !replaceConfirmed)} onClick={() => {
        const wanted = plan();
        if (wanted) void startRun({ kind: 'host', plan: wanted, key: { kind: 'new', key: generatedKey }, ...(target && { replace: target.container }) });
      }}>{pending === 'start' ? copy.pending : checkCopy.start}</Button>}
  </> : step === 'run' ? running
    ? <Button kind="danger" disabled={pending === 'cancel'} onClick={() => setConfirm('cancel')}>
      {pending === 'cancel' ? copy.pending : installerCopy.cancel}</Button>
    : runFailed && <>
      <Button disabled={busy} onClick={() => void check()}>{installerCopy.back}</Button>
      {installed && <Button disabled={busy} onClick={() => void reconnect()}>{pending === 'host' ? copy.pending : installerCopy.reconnect}</Button>}
      <Button kind="primary" disabled={busy || !lastRun} onClick={() => { if (lastRun) void startRun(lastRun); }}>
        {pending === 'start' ? copy.pending : installerCopy.retry}</Button>
    </> : step === 'done' && keptHost ? <Button kind="primary" disabled={busy} onClick={() => void openAdded(keptHost)}>
      {pending === 'host' ? copy.pending : aihubCopy.open}</Button> : null;

  // A new Docker host: protocol | host | published port on one row with the address they make, then the app's key,
  // read only, with its show / hide toggle.
  const keyError = problem('key');
  const installEndpoint = <>
    <div className="workstation-dialog-row">
      <Field label={copy.protocol} className="workstation-dialog-scheme">
        <select name="scheme" value={scheme} disabled={busy}
          onChange={event => { setScheme(event.target.value as WorkstationScheme); changed(); }}>
          <option value="https">HTTPS</option><option value="http">HTTP</option>
        </select>
      </Field>
      <div className="desktop-field">
        <label className="desktop-field-label" htmlFor={`${ids}-address`}>{copy.address}</label>
        <input id={`${ids}-address`} name="address" value={address} autoComplete="off" spellCheck={false} disabled={busy}
          placeholder="office.example.com" aria-invalid={addressError ? true : undefined}
          aria-describedby={[`${ids}-address-hint`, addressError && `${ids}-address-error`, `${ids}-access`].filter(Boolean).join(' ')}
          onBlur={settleAddress} onChange={event => { setAddress(event.target.value); changed(); }} />
      </div>
      <div className="desktop-field workstation-dialog-port">
        <label className="desktop-field-label" htmlFor={`${ids}-port`}>{copy.port}</label>
        <input id={`${ids}-port`} name="port" value={port} inputMode="numeric" autoComplete="off" disabled={busy}
          aria-describedby={portError ? `${ids}-port-error` : undefined} aria-invalid={portError ? true : undefined}
          onChange={event => { setPort(event.target.value); changed(); }} onBlur={() => touch('port')} />
      </div>
      {/* What blurring moved takes the hint's line, so nothing below shifts under a click. */}
      <small id={`${ids}-address-hint`} className="desktop-field-hint" role="status">{moved || copy.addressHintInstall}</small>
      {scheme === 'http' && <small className="desktop-field-hint">{copy.httpHint}</small>}
      {addressError && <p id={`${ids}-address-error`} className="desktop-field-error" role="alert">{addressError}</p>}
      {portError && <p id={`${ids}-port-error`} className="desktop-field-error" role="alert">{portError}</p>}
      <p id={`${ids}-access`} className="workstation-dialog-access">
        {`${copy.access}：`}{parsed.ok ? <code>{parsed.origin}</code> : '—'}</p>
    </div>
    <div className="desktop-field workstation-dialog-key">
      <label className="desktop-field-label" htmlFor={`${ids}-key`}>{copy.key}</label>
      <div className="workstation-dialog-secret">
        <input id={`${ids}-key`} name="key" type={keyShown ? 'text' : 'password'} value={key} readOnly autoComplete="new-password"
          spellCheck={false} disabled={busy} aria-invalid={keyError ? true : undefined}
          aria-describedby={[`${ids}-key-hint`, keyError && `${ids}-key-error`].filter(Boolean).join(' ')} onBlur={() => touch('key')} />
        <button type="button" className="workstation-dialog-reveal" aria-label={keyShown ? copy.hideKey : copy.showKey}
          aria-controls={`${ids}-key`} disabled={busy} onClick={() => setKeyShown(shown => !shown)}><EyeIcon crossed={keyShown} /></button>
      </div>
      <small id={`${ids}-key-hint`} className="desktop-field-hint">{copy.keyHintInstall}</small>
      {keyError && <p id={`${ids}-key-error`} className="desktop-field-error" role="alert">{keyError}</p>}
    </div>
  </>;

  const connectEndpoint = <>
    <div className="workstation-dialog-endpoint">
      <div className="desktop-field">
        <label className="desktop-field-label" htmlFor={`${ids}-address`}>{copy.address}</label>
        <div className="workstation-dialog-address">
          <select aria-label={copy.scheme} value={scheme} disabled={busy}
            onChange={event => { setScheme(event.target.value as WorkstationScheme); changed(); }}>
            <option value="https">https://</option><option value="http">http://</option>
          </select>
          <input id={`${ids}-address`} name="address" value={address} autoComplete="off" spellCheck={false} disabled={busy}
            placeholder="office.example.com"
            aria-describedby={[`${ids}-address-hint`, addressError && `${ids}-address-error`].filter(Boolean).join(' ')}
            aria-invalid={addressError ? true : undefined} onBlur={() => touch('address')} onChange={event => {
              // A pasted full address sets the protocol select.
              const pasted = splitPastedAddress(event.target.value);
              if (pasted) setScheme(pasted.scheme);
              setAddress(pasted ? pasted.address : event.target.value);
              changed();
            }} />
        </div>
      </div>
      <small id={`${ids}-address-hint`} className="desktop-field-hint">{addressHint}</small>
      {addressError && <p id={`${ids}-address-error`} className="desktop-field-error" role="alert">{addressError}</p>}
    </div>
    <Field label={copy.key} error={problem('key')} hint={copy.keyHintConnect}>
      <input name="key" type="password" value={key} autoComplete="new-password" spellCheck={false} disabled={busy}
        onBlur={() => touch('key')} onChange={event => { setTypedKey(event.target.value); changed(); }} />
    </Field>
  </>;

  const hostFields = <>
    {installer && <div className="workstation-dialog-modes" role="group" aria-label={copy.mode}>
      {(['install', 'connect'] as const).map(value => <button key={value} type="button" aria-pressed={mode === value} disabled={busy}
        onClick={() => { setMode(value); changed(); }}>{value === 'install' ? copy.modeInstall : copy.modeConnect}</button>)}
    </div>}
    {installer && mode === 'connect' && remote && <div className="workstation-dialog-modes workstation-dialog-via" role="group" aria-label={attachCopy.via}>
      {(['key', 'ssh'] as const).map(value => <button key={value} type="button" aria-pressed={via === value} disabled={busy}
        onClick={() => { setVia(value); changed(); }}>{value === 'key' ? attachCopy.key : attachCopy.ssh}</button>)}
    </div>}
    {wizardOn && <StepBar step="form" />}
    {attach && <StepBar step="form" steps={ATTACH_STEPS} label={attachCopy.steps} />}
    {attach && <p className="workstation-dialog-note">{attachCopy.intro}</p>}
    <Field label={copy.name} error={problem('name')}>
      <input name="name" value={name} placeholder={copy.namePlaceholder} maxLength={120} autoComplete="off" disabled={busy}
        onChange={event => { setName(event.target.value); followName(event.target.value); changed(); }} onBlur={() => touch('name')} />
    </Field>
    {attach ? null : install ? installEndpoint : connectEndpoint}
  </>;

  const directories = <>
    <Field label={copy.dataDir} hint={copy.dataDirHint} error={problem('dataDir')}>
      <input name="dataDir" value={dataDir} placeholder={copy.dataDirPlaceholder} autoComplete="off" spellCheck={false} disabled={busy}
        onBlur={() => touch('dataDir')}
        onChange={event => { setDataDirEdited(true); followDataDir(event.target.value); changed(); }} />
    </Field>
    <Field label={copy.workspaceDir} hint={copy.workspaceDirHint} error={problem('workspaceDir')}>
      <input name="workspaceDir" value={workspaceDir} placeholder={copy.workspaceDirPlaceholder} autoComplete="off" spellCheck={false} disabled={busy}
        onBlur={() => touch('workspaceDir')}
        onChange={event => { setWorkspaceDir(event.target.value); setWorkspaceEdited(true); changed(); }} />
    </Field>
  </>;

  const commandBox = command?.ok ? <>
    <pre className="workstation-dialog-command" aria-label={copy.command} tabIndex={0}><code>{command.command}</code></pre>
    <div className="workstation-dialog-copy">
      <Button size="small" onClick={() => copyCommand(command.command)}>{copy.copy}</Button>
      <span className="desktop-field-hint" role="status">{copied}</span>
    </div>
  </> : <p className="workstation-dialog-note">{copy.commandPending}</p>;

  const wizardForm = <div ref={formRef} className="workstation-dialog-wizard-form">
    {hostFields}
    <SshLoginFields values={{ ...sshForm, host: sshHost }} identity={identity} identityError={identityError} problem={problem} busy={busy}
      passwordRef={passwordRef} onTouch={touch} onChange={next => {
        if (next.host !== undefined) setSshHostEdited(true);
        setSshForm(form => ({ ...form, ...next }));
        changed();
      }} />
    <section className="workstation-dialog-section workstation-dialog-install" aria-labelledby={`${ids}-params`}>
      <h3 id={`${ids}-params`}>{settingsCopy.installParams}</h3>
      {directories}
      <ResourceFields cpus={cpus} memory={memory} problem={problem} busy={busy} onTouch={touch} onChange={next => {
        if (next.cpus !== undefined) setCpus(next.cpus);
        if (next.memory !== undefined) setMemory(next.memory);
        changed();
      }} />
      <AihubField checked={aihub} busy={busy} onChange={checked => { setAihub(checked); changed(); }} />
    </section>
    <details className="workstation-dialog-manual">
      <summary>{sshCopy.manualInstall}</summary>
      <div className="workstation-dialog-manual-body">
        <small className="desktop-field-hint">{copy.installIntro}</small>
        {commandBox}
        <div className="workstation-dialog-actions">
          <Button size="small" disabled={busy} onClick={test}>{pending === 'test' ? copy.pending : copy.test}</Button>
          {/* Secondary: the footer's 「登录并检查」 leads this step (K21). */}
          <Button size="small" disabled={busy} onClick={add}>{pending === 'save' ? copy.pending : copy.add}</Button>
        </div>
      </div>
    </details>
    {tested && <p className="workstation-dialog-tested" role="status">{copy.testOk}</p>}
    {formError && <p className="desktop-form-error" role="alert">{formError}</p>}
  </div>;

  const attachForm = <div ref={formRef} className="workstation-dialog-wizard-form">
    {hostFields}
    <SshLoginFields values={{ ...sshForm, host: sshHost }} identity={identity} identityError={identityError} problem={problem} busy={busy}
      hostHint={attachCopy.hostHint}
      passwordRef={passwordRef} onTouch={touch} onChange={next => {
        if (next.host !== undefined) setSshHostEdited(true);
        setSshForm(form => ({ ...form, ...next }));
        changed();
      }} />
    {formError && <p className="desktop-form-error" role="alert">{formError}</p>}
  </div>;

  // A Mac app without the SSH bridge (dev builds before the wizard). 删除条件：v0.3.0 正式版发布时删除（owner 2026-12-02，Q1）
  const legacyForm = <>
    {hostFields}
    {install && installer && <section className="workstation-dialog-install" aria-labelledby={`${ids}-install`}>
      <h3 id={`${ids}-install`}>{copy.install}</h3>
      <p className="desktop-field-hint">{copy.installIntro}</p>
      {directories}
      {commandBox}
    </section>}
    {tested && <p className="workstation-dialog-tested" role="status">{copy.testOk}</p>}
    {formError && <p className="desktop-form-error" role="alert">{formError}</p>}
  </>;

  const later = step !== 'form' && <>
    {attach ? <StepBar step={step} steps={ATTACH_STEPS} label={attachCopy.steps} /> : <StepBar step={step} />}
    <div ref={stepRef} className="workstation-dialog-step" tabIndex={-1} role="group" aria-label={wizard.step[step]}>
      {step === 'login' && login && (login.pending ? <LoginPending target={login.target} />
        : hostKeyFailure(login.failure) ? <HostKeyCard failure={login.failure} target={login.target} verified={verified} onVerified={setVerified} />
          : login.failure && <LoginProblem failure={login.failure} identity={identity} keyLogin={auth.method === 'key'} />)}
      {step === 'precheck' && (precheck.pending ? <p className="workstation-dialog-note" role="status">{wizard.checking}</p>
        : precheck.failure ? <Outcome failure={precheck.failure} />
          : precheck.result && installer && <>
            {target && <TargetHost host={target} savedName={target.savedId && savedNames.get(target.savedId)} choice={choice}
              confirmed={replaceConfirmed} busy={busy} onChoice={setTargetChoice} onConfirmed={setReplaceConfirmed} />}
            <ExistingHosts hosts={precheck.result.hosts} appVersion={installer.version} pending={hostAction} error={hostError} busy={busy}
              savedNames={savedNames} onAction={(host, action) => void existingAction(host, action)} />
            <CheckList checks={precheck.result.checks} dockerInstall={precheck.result.dockerInstall} facts={precheck.result.facts} busy={busy}
              onUsePort={usePort}
              docker={{ open: dockerOpen, onOpen: () => setDockerOpen(true), panel: <DockerPanel dataRoot={dataRoot} busy={busy}
                onDataRoot={setDataRoot} onCancel={() => setDockerOpen(false)}
                onConfirm={() => void startRun({ kind: 'docker', options: { ...DEFAULT_DOCKER_OPTIONS, dataRoot } })} /> }} />
            <ResourceSummary facts={precheck.result.facts} limits={definedLimits(limits)} aihub={aihub} />
            {precheck.result.checks.some(item => item.status === 'fail') && <p className="workstation-dialog-note">{checkCopy.blocked}</p>}
          </>)}
      {step === 'hosts' && (found.pending ? <p className="workstation-dialog-note" role="status">{attachCopy.finding}</p>
        : found.failure ? <Outcome failure={found.failure} />
          : found.hosts && (found.hosts.length ? <ExistingHosts hosts={found.hosts} appVersion={installer?.version ?? ''} pending={hostAction}
            error={hostError} busy={busy} savedNames={savedNames} connectOnly onAction={(host, action) => void existingAction(host, action)} />
            : <div className="workstation-dialog-note">
              <p role="status">{attachCopy.none}</p>
              <Button size="small" disabled={busy} onClick={toInstall}>{attachCopy.toInstall}</Button>
            </div>))}
      {step === 'run' && run && <RunView run={run} aihub={aihubAsked} />}
      {step === 'done' && <p className="workstation-dialog-tested" role="status">{keptHost ? aihubCopy.added : attach ? attachCopy.opening : installerCopy.opening}</p>}
      {step === 'done' && run?.kind === 'host' && <AihubNote lines={run.lines} requested={aihubAsked} />}
      {startError && (step === 'precheck' || step === 'run' || step === 'done') && <Outcome failure={startError} />}
    </div>
  </>;

  return <Dialog title={copy.addTitle} className="workstation-dialog" size={sshFlow ? 'large' : undefined}
    onClose={requestClose} onSubmit={submit} footer={footer}>
    {installer === undefined ? <p className="workstation-dialog-note" role="status">{copy.pending}</p>
      : !sshFlow ? legacyForm : step === 'form' ? (attach ? attachForm : wizardForm) : later}
    {confirm && <ConfirmDialog title={confirm === 'close' ? installerCopy.closeConfirm : installerCopy.cancel}
      message={run?.kind === 'docker' ? dockerCopy.cancelConfirm : installerCopy.cancelConfirm}
      confirmLabel={installerCopy.cancel} cancelLabel={installerCopy.back} danger busy={pending === 'cancel'}
      onCancel={() => setConfirm(undefined)} onConfirm={() => {
        const closing = confirm === 'close';
        void cancelRun().then(() => {
          setConfirm(undefined);
          if (closing) closeDialog();
        });
      }} />}
  </Dialog>;
}

/** The key's show / hide toggle: an eye, struck through while the key shows (the press hides it). */
function EyeIcon({ crossed }: { crossed: boolean }) {
  return <svg className="desktop-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"
    strokeLinejoin="round" aria-hidden="true">
    <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" /><circle cx="12" cy="12" r="3" />
    {crossed && <path d="m4 4 16 16" />}
  </svg>;
}

function issue(field: WorkstationIssue['field'], message: string): WorkstationIssue {
  return { ok: false, code: 'duplicate', field, message };
}

/** Each field's first problem. */
function collect(found: readonly (FieldIssue<FormField> | undefined)[]): Map<FormField, string> {
  const issues = new Map<FormField, string>();
  for (const item of found) if (item && !issues.has(item.field)) issues.set(item.field, item.message);
  return issues;
}

/** The limits a user filled in; blank ones are left to the installer. */
function definedLimits(limits: { cpus?: number; memoryMiB?: number }): { cpus?: number; memoryMiB?: number } {
  return { ...(limits.cpus !== undefined && { cpus: limits.cpus }), ...(limits.memoryMiB !== undefined && { memoryMiB: limits.memoryMiB }) };
}
