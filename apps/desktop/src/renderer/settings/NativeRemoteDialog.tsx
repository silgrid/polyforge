// AddHostDialog 的「通过 SSH」：四步向导 ① 连接 ② 检查 ③ 安装 ④ 完成。安装向导只管装与连接已有主机；
// 升级、回滚、改地址、AIHub、卸载在单独的「管理主机」窗口。每个句子的键见 packages/ui/src/kit/workstation-copy.ts。
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { NativeCheckMode, NativePreflight, NativeProgress, NativeStart } from '../../shared/native-remote.ts';
import type { NativeRemoteAction, NativeRemoteBridge, NativeSetupSsh } from '../../shared/native-remote-bridge.ts';
import { nameIssue, parsePort, parseSshTarget } from '../../shared/workstation-install.ts';
import { newAttemptId } from '../../shared/attempt-id.ts';
import { settleRemote } from '../client-workstations.ts';
import { ActionFeedback, Button, Field, useAction } from '@polyforge/ui/kit/components';
import { copyText, useNow } from '@polyforge/ui/kit/browser';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { BusyCard, CommandBlock, InstallStepBar, InstallStepList, InterruptedCard, PrepareStepList } from './RemoteInstallSteps.tsx';
import { SshLoginPanel } from './SshLoginPanel.tsx';
import type { SshConnected } from './SshLoginPanel.tsx';
import { applyPrepareEvent, checkRowsAlign, checkRowsItem, checkRowsStart, checkRowsUnfinished, engineRefusalLine, failPrepareRow, installBarOf, installElapsedSeconds, installStepRows, legacyInterrupted, wizardScreenOf, wizardStepBar } from './install-progress.ts';
import type { CheckRow, PrepareRow, WizardFlow as InstallFlow, WizardPending } from './install-progress.ts';
import './settings-remote.css';
import './native-wizard.css';

const wizardCopy = WORKSTATION_COPY.wizard;
const { dialog: dialogCopy, ssh: sshCopy, check: checkCopy, install: installCopy, busy: busyCopy, manage: manageCopy } = WORKSTATION_COPY;

const legacyUnitCommands = [
  'systemctl disable --now polyforge-station.service polyforge-aihub.service polyforge-tailscale.service',
  'rm -f /etc/systemd/system/polyforge-station.service /etc/systemd/system/polyforge-aihub.service /etc/systemd/system/polyforge-tailscale.service /etc/sudoers.d/polyforge',
  'systemctl daemon-reload',
];

/** The copyable fix of a failed check, where one exists: the packages the message names, on the Debian family. */
const checkFixes: Partial<Record<string, (ordinary: boolean) => string>> = {
  tools: () => 'apt-get install -y curl tar coreutils util-linux openssl',
  git: () => 'apt-get install -y git',
  'legacy-units': ordinary => legacyUnitCommands.map(line => `${ordinary ? 'sudo ' : ''}${line}`).join('\n'),
};

// The address shape an install accepts: a DNS name or an IPv4 literal; the install's port rides separately.
const hostOnly = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

// The busy and interrupted cards' commands name this file: the root layout's literal path, or the ordinary
// account's own — double-quoted so the shell expands $HOME (a quoted ~ would not expand).
const hostJsonOf = (ordinary: boolean) => ordinary ? '"$HOME/.local/state/polyforge/station/host/host-op.json"'
  : '/var/lib/polyforge/station/host/host-op.json';

type OpenedHost = { origin: string; version: string; cert?: { fingerprint256: string; validTo?: string } };
const stale = (error: unknown) => error instanceof Error && (error as Error & { stale?: boolean }).stale === true;

/** Where the wizard is, for the dialog's tabs: at the login step, logging in, or logged in to the server. */
export type WizardStage = 'login' | 'connecting' | 'connected';

export type NativeRemoteDialogProps = {
  bridge: Pick<NativeRemoteBridge, 'action'> & { onCheckProgress?: NativeRemoteBridge['onCheckProgress'] };
  ssh?: NativeSetupSsh; onClose(): void;
  /** The saved SSH target to start from (an offline row's 「管理（SSH）」): absent, the fields start empty. */
  initial?: { host: string; port: number; user: string };
  /** A saved row's repin flow: SSH success binds its target and open updates that row. */
  initialSavedId?: string;
  /** Opened from the launcher: close once open succeeded (main already presented the host page). */
  autoCloseOnOpen?: boolean;
  /** ④/失败卡「管理主机」: hand this dialog's SSH session to the manage window (the page renders it beside this
   * dialog; the launcher opens it over the same page). Absent, the buttons do not show. */
  onManage?(name: string, session: string): void;
  onStage?(stage: WizardStage): void;
};

export function NativeRemoteDialog({ bridge, ssh, initial, initialSavedId, autoCloseOnOpen, onManage, onStage, onClose }: NativeRemoteDialogProps) {
  const [host, setHost] = useState(initial?.host ?? '');
  const [port, setPort] = useState(initial ? String(initial.port) : '22');
  const [user, setUser] = useState(initial?.user ?? 'root');
  const [savedId] = useState(initialSavedId);
  const [session, setSession] = useState<string>();
  const [check, setCheck] = useState<NativePreflight>();
  const [checkRows, setCheckRows] = useState<CheckRow[]>([]);
  const [streamMode, setStreamMode] = useState<NativeCheckMode>();
  const [checkStreaming, setCheckStreaming] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const [address, setAddress] = useState('');
  const [pagePort, setPagePort] = useState('');
  const [checkedPort, setCheckedPort] = useState<number | undefined>();
  const [candidate, setCandidate] = useState('');
  const [name, setName] = useState('');
  const [progress, setProgress] = useState<NativeProgress | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [prepareRows, setPrepareRows] = useState<PrepareRow[]>([]);
  const [stationLog, setStationLog] = useState<string>();
  const [logOpen, setLogOpen] = useState(false);
  const [startingHost, setStartingHost] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [auto, setAuto] = useState(false);
  const [opened, setOpened] = useState<OpenedHost>();
  const [upgrading, setUpgrading] = useState(false);
  const [pendingAction, setPendingAction] = useState<{ kind: WizardPending; key: string; label: string }>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const active = useRef<string>(undefined);
  const runRef = useRef<string>(undefined);
  const modeRef = useRef<NativeCheckMode>(undefined);
  const running = useRef(false);
  const action = useAction();
  const pending = action.busy;
  const checkRef = useRef<NativePreflight | undefined>(undefined);
  const progressRef = useRef<NativeProgress | null>(null);
  // The install/upgrade this visit owns, by op id: one it started, or an in-flight record it adopted on connecting.
  const ownOp = useRef<{ started: boolean; id?: string }>({ started: false });
  const mounted = useRef(true);
  const prepareActive = useRef(false);
  const prepareStarted = useRef(false);
  const opening = useRef(false);
  const retryAction = useRef<(() => void) | undefined>(undefined);
  const ownSince = useRef(0);
  const waitingSince = useRef<number>(undefined);
  const chooseAccount = !!ssh;
  const ordinary = chooseAccount && user.trim() !== 'root';
  const target = parseSshTarget({ host, port: parsePort(port), user: user || 'root' });
  const hostJson = hostJsonOf(ordinary);

  /** Runs one user action: pending bar state and busy are set synchronously in the click handler. */
  function act(key: string, label: string, kind: WizardPending | undefined, work: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setError('');
    if (kind) setPendingAction({ kind, key, label });
    void action.run(async () => {
      try { await work(); }
      catch (failed) { if (!stale(failed)) throw failed; }
      finally { running.current = false; if (mounted.current) setPendingAction(undefined); }
    }, { key, slow: label });
  }

  /** A background call (auto-poll, log pull, re-check): keeps its failure in `error`, never moves the step bar. */
  function background(key: string, work: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    void action.run(async () => {
      try { await work(); }
      catch (failed) { if (!stale(failed) && mounted.current) setError(failed instanceof Error ? failed.message : manageCopy.failed); }
      finally { running.current = false; }
    }, { key, handled: true });
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      prepareActive.current = false;
      opening.current = false;
      const id = active.current;
      active.current = undefined;
      if (id) void ssh?.close(id).catch(() => {});
    };
  }, [ssh]);

  useEffect(() => {
    const stop = bridge.onCheckProgress?.(event => {
      if (!mounted.current) return;
      if (event.kind === 'prepare') {
        if (!prepareActive.current) return;
        prepareStarted.current = true;
        setPreparing(true);
        setPrepareRows(rows => applyPrepareEvent(rows, event));
        return;
      }
      if (event.kind === 'starting-host') { if (opening.current) setStartingHost(true); return; }
      if (event.run !== runRef.current) return;
      if (event.kind === 'start') {
        modeRef.current = event.mode; setStreamMode(event.mode); setCheckRows(checkRowsStart(event.ids));
        setCheckStreaming(true); setCheckFailed(false); return;
      }
      const mode = modeRef.current;
      if (mode) setCheckRows(rows => checkRowsItem(rows, mode, event));
    });
    return () => { stop?.(); };
  }, [bridge]);

  /** Adopts an in-flight install/upgrade record only when it is this visit's own or names a version this session knows. */
  function adopt(next: NativeProgress | null, known: NativePreflight | undefined) {
    const op = next?.op;
    if (!next || next.busy !== undefined || !op || (op.kind !== 'install' && op.kind !== 'upgrade') ||
        !['waiting', 'running', 'stuck'].includes(next.status)) return;
    if (ownOp.current.started) { ownOp.current = { started: false, id: op.id }; return; }
    if (ownOp.current.id !== undefined) return;
    if (op.kind === 'install' && known && op.to !== undefined &&
        (op.to === known.installed || (known.versions ?? []).some(item => item.version === op.to))) {
      ownOp.current = { started: false, id: op.id };
      ownSince.current = Date.now();
    }
  }

  /** Auto-poll only live work; any busy card, dead-owner and old-version interruption waits for the user's action
   * (「查询操作进度」 polls by hand). */
  function liveProgress(next: NativeProgress | null, known: NativePreflight | undefined): boolean {
    if (next === null || next.busy !== undefined ||
        ['committed', 'failed', 'rolled-back', 'stuck', 'expired', 'blocked'].includes(next.status)) return false;
    return known === undefined || legacyInterrupted(next, known) === undefined;
  }

  async function request(id: string, input: NativeRemoteAction) {
    const result = await settleRemote(() => bridge.action(id, input));
    if (!result.ok) {
      if (!mounted.current || active.current !== id) throw Object.assign(new Error(result.message), { stale: true });
      throw new Error(result.message);
    }
    if (!mounted.current || active.current !== id) throw Object.assign(new Error(manageCopy.failed), { stale: true });
    if (result.check) {
      const next = result.check;
      checkRef.current = next;
      setCheck(next);
      modeRef.current = next.mode;
      setCheckRows(checkRowsAlign(next.checks));
      setCheckFailed(false);
      setCandidate(current => next.versions.some(item => item.version === current && !item.incompatible) ? current
        : next.versions.find(item => !item.incompatible)?.version ?? '');
      if (next.port !== undefined) { setPagePort(String(next.port)); setCheckedPort(next.port); }
      if (next.mode === 'connect' && next.connect) {
        const hostname = next.connect.hostname;
        setName(current => current.trim() !== '' && current !== (target.ok ? target.host : host) ? current : hostname);
      }
      adopt(progressRef.current, next);
      if (progressRef.current !== null) setAuto(liveProgress(progressRef.current, next));
    }
    if (result.progress !== undefined) {
      const next = result.progress;
      setPreparing(false);
      if (next?.status === 'expired') {
        progressRef.current = null;
        setProgress(null);
        ownOp.current = { started: false };
        setAuto(false);
        setNotice(installCopy.expired);
      } else {
        progressRef.current = next;
        setProgress(next);
        setAuto(liveProgress(next, checkRef.current));
        adopt(next, checkRef.current);
      }
    }
    if (result.opened) {
      setOpened(result.opened);
      setPreparing(false);
      setAuto(false);
      if (autoCloseOnOpen) setTimeout(onClose, 0);
    }
    return result;
  }

  function beginStreamCheck(id: string, options: { withPoll?: boolean; reset: boolean; keepMode?: boolean; port?: number;
    defaultName?: string; pending?: { kind: WizardPending; key: string; label: string } }) {
    if (running.current) return;
    setStartingHost(false);
    setRestarting(false);
    const run = newAttemptId();
    runRef.current = run;
    if (options.reset) {
      checkRef.current = undefined; setCheck(undefined); setError(''); action.clearError(); setNotice('');
      prepareActive.current = false; prepareStarted.current = false; opening.current = false; retryAction.current = undefined;
      setPreparing(false); setPrepareRows([]);
      setCheckFailed(false); setCheckStreaming(true);
      setCheckRows(rows => rows.map(row => ({ id: row.id, state: 'checking' })));
      if (!options.keepMode) { modeRef.current = undefined; setStreamMode(undefined); }
    }
    running.current = true;
    if (options.pending) setPendingAction(options.pending);
    void action.run(async () => {
      try {
        if (options.withPoll) {
          try { await request(id, { action: 'poll' }); }
          catch (failed) { setError(failed instanceof Error ? failed.message : manageCopy.failed); }
        }
        try {
          await request(id, { action: 'check', run, ...(options.port !== undefined && { port: options.port }) });
          if (!mounted.current || active.current !== id) return;
          if (options.defaultName !== undefined) setName(current => current.trim() ? current : options.defaultName!);
          if (runRef.current === run) { runRef.current = undefined; setCheckStreaming(false); setCheckFailed(false); }
        } catch (failed) {
          if (!mounted.current || stale(failed) || active.current !== id) return;
          setError(failed instanceof Error ? failed.message : manageCopy.failed);
          if (runRef.current === run) {
            runRef.current = undefined; setCheckRows(checkRowsUnfinished); setCheckStreaming(false); setCheckFailed(true);
          }
        }
      } finally {
        running.current = false;
        if (options.pending && mounted.current) setPendingAction(undefined);
        if (runRef.current === run) runRef.current = undefined;
      }
    }, { key: options.pending?.key ?? 'check', ...(options.pending !== undefined && { slow: options.pending.label }), handled: true });
  }

  function connected(result: SshConnected) {
    active.current = result.session;
    setSession(result.session);
    setHost(result.target.host);
    setPort(String(result.target.port));
    setUser(result.target.user);
    setAddress(current => current.trim() ? current : result.target.host);
    beginStreamCheck(result.session, { withPoll: true, reset: true, defaultName: result.target.host });
  }

  function handOff() {
    if (!session || !onManage) return;
    const rowName = name.trim() !== '' ? name.trim() : host.trim();
    const handed = session;
    active.current = undefined;
    runRef.current = undefined;
    prepareActive.current = false; prepareStarted.current = false; opening.current = false; retryAction.current = undefined;
    setAuto(false); setPreparing(false); setStartingHost(false); setRestarting(false);
    setSession(undefined);
    onManage(rowName, handed);
  }

  function backToConnect() {
    const id = active.current;
    if (id) void ssh?.close(id).catch(() => {});
    active.current = undefined; runRef.current = undefined; setSession(undefined);
    prepareActive.current = false; prepareStarted.current = false; opening.current = false; retryAction.current = undefined;
    checkRef.current = undefined; setCheck(undefined); modeRef.current = undefined; setStreamMode(undefined);
    setCheckRows([]); setCheckStreaming(false); setCheckFailed(false);
    progressRef.current = null;
    setProgress(null);
    setAuto(false);
    setUpgrading(false);
    setPreparing(false);
    setPrepareRows([]);
    setStationLog(undefined);
    setStartingHost(false);
    setRestarting(false);
    setCandidate('');
    setCheckedPort(undefined);
    setPagePort('');
    setNotice('');
    action.clearError();
  }

  // The auto-poll while an operation runs: each turn schedules only the next one.
  useEffect(() => {
    if (!auto || !session || pending) return;
    const timer = setTimeout(() => background('auto', async () => {
      try { await request(session, { action: 'poll' }); }
      catch (failed) { setAuto(false); throw failed; }
    }), 2000);
    return () => clearTimeout(timer);
    // `progress` re-arms the loop even when a fast reply batches the pending flip into one commit.
  }, [auto, session, pending, progress]); // eslint-disable-line react-hooks/exhaustive-deps

  // A failure or a rollback pulls the station service's own log once per outcome (read-only).
  const logPulled = useRef(false);
  useEffect(() => {
    if (!session || pending) return;
    if (!progress || !['failed', 'rolled-back'].includes(progress.status)) {
      if (logPulled.current) { logPulled.current = false; setStationLog(undefined); setLogOpen(false); }
      return;
    }
    if (logPulled.current) return;
    logPulled.current = true;
    setLogOpen(true);
    background('log', async () => { setStationLog((await request(session, { action: 'station-log' })).stationLog ?? ''); });
  }, [session, pending, progress]); // eslint-disable-line react-hooks/exhaustive-deps

  // Waiting over a minute offers 「放弃这条记录」: time starts when this waiting state is first seen.
  const waiting = progress?.status === 'waiting' && progress.busy === undefined;
  useEffect(() => {
    if (!waiting) { waitingSince.current = undefined; return; }
    if (waitingSince.current === undefined) waitingSince.current = Date.now();
  }, [waiting]);
  const now = useNow(1_000, waiting);
  const canAbandon = waiting && waitingSince.current !== undefined && now - waitingSince.current >= 60_000;

  function startFailed(failed: unknown) {
    if (!mounted.current) return;
    if (prepareStarted.current) {
      setPreparing(true);
      setError(failed instanceof Error ? failed.message : manageCopy.failed);
      setPrepareRows(rows => failPrepareRow(rows));
      return;
    }
    setPreparing(false); setPrepareRows([]);
  }

  function start(input: Extract<NativeRemoteAction, { action: 'start' }>) {
    if (!session) return;
    const id = session;
    retryAction.current = () => start(input);
    prepareActive.current = false; prepareStarted.current = false;
    setPrepareRows([]);
    setPreparing(false);
    act('install', wizardCopy.startingInstall, 'installing', async () => {
      setNotice('');
      ownSince.current = Date.now();
      prepareActive.current = true; prepareStarted.current = false;
      try {
        await request(id, input);
        if (!mounted.current || active.current !== id) return;
        ownOp.current.started = true;
      } catch (failed) {
        if (stale(failed) || !mounted.current || active.current !== id) return;
        startFailed(failed);
        throw failed;
      } finally {
        prepareActive.current = false;
        if (mounted.current && active.current === id) setAuto(true);
      }
    });
  }

  function upgradeHost() {
    if (!session) return;
    const id = session;
    const before = check;
    retryAction.current = () => upgradeHost();
    prepareActive.current = false; prepareStarted.current = false;
    setPrepareRows([]);
    setPreparing(false);
    act('upgrade', wizardCopy.pendingUpgrade, 'upgrading', async () => {
      setNotice('');
      try {
        const reply = await request(id, { action: 'check', full: true });
        if (!mounted.current || active.current !== id) return;
        const next = reply.check?.versions.find(item => !item.incompatible);
        if (!next) {
          if (before) {
            checkRef.current = before; setCheck(before);
            setCheckRows(checkRowsAlign(before.checks)); modeRef.current = before.mode;
          }
          throw new Error(wizardCopy.noVersions);
        }
        setUpgrading(true);
        setCandidate(next.version);
        ownSince.current = Date.now();
        prepareActive.current = true; prepareStarted.current = false;
        try {
          await request(id, { action: 'start', start: { kind: 'upgrade', version: next.version } });
        } finally { prepareActive.current = false; }
        if (!mounted.current || active.current !== id) return;
        ownOp.current.started = true;
        setAuto(true);
      } catch (failed) {
        if (stale(failed) || !mounted.current || active.current !== id) return;
        startFailed(failed);
        throw failed;
      }
    });
  }

  function openHost() {
    if (!session) return;
    const bindSaved = savedId !== undefined && checkRef.current?.mode === 'connect';
    const recover = screen === 'connect-existing';
    opening.current = true;
    act('open', wizardCopy.connectingHost, 'opening', async () => {
      setStartingHost(false);
      setRestarting(false);
      setStationLog(undefined);
      try {
        await request(session, { action: 'open', name: name.trim() || checkRef.current?.connect?.hostname || host.trim(),
          ...(bindSaved && { savedId }), ...(recover && { recover: true as const }) });
      } catch (failed) {
        if (stale(failed) || !mounted.current || active.current !== session) return;
        if (failed instanceof Error && failed.message === checkCopy.hostRestarting) { setRestarting(true); return; }
        throw failed;
      } finally {
        opening.current = false;
        if (mounted.current) setStartingHost(false);
      }
    });
  }

  function abandon() {
    if (!session) return;
    act('abandon', wizardCopy.pendingAbandon, undefined, async () => {
      await request(session, { action: 'abandon' });
      progressRef.current = null;
      setProgress(null);
      ownOp.current = { started: false };
      setAuto(false);
      setNotice('');
      await request(session, { action: 'check' });
    });
  }

  /** 「我已清理，重新检查」: drop the host's stale record and this client's saved intent, then re-check. */
  function cleanRecheck() {
    if (!session) return;
    progressRef.current = null;
    setProgress(null);
    setPreparing(false); setPrepareRows([]);
    ownOp.current = { started: false };
    setAuto(false);
    act('recheck', wizardCopy.checking, 'checking', async () => {
      setNotice('');
      await request(session, { action: 'abandon' });
      await request(session, { action: 'check', ...(namedPort !== undefined && portOk && { port: namedPort }) });
    });
  }

  /** 「取消安装」: the request the operation's own target accepts; the outcome arrives with the next poll. */
  function cancelInstall() {
    const targetted = progress?.requestTarget;
    if (!session || !targetted) return;
    act('cancel', wizardCopy.requesting, undefined, async () => {
      setNotice('');
      setProgress(status => status && { ...status, requestTarget: undefined });
      const reply = await request(session, { action: 'request', request: 'cancel', target: targetted });
      setNotice(reply.requested === true ? busyCopy.requested : busyCopy.requestRefused);
      try { await request(session, { action: 'poll' }); }
      catch { setAuto(false); }
    });
  }

  /** 「强制继续」: the request a stuck operation's own target accepts; the outcome arrives with the next poll. */
  function forceContinue() {
    const targetted = progress?.requestTarget;
    if (!session || !targetted) return;
    act('force', wizardCopy.requesting, undefined, async () => {
      setNotice('');
      const reply = await request(session, { action: 'request', request: 'force', target: targetted });
      setNotice(reply.requested === true ? busyCopy.requested : busyCopy.requestRefused);
      try { await request(session, { action: 'poll' }); }
      catch { setAuto(false); }
    });
  }

  /** 「查询操作进度」: one manual poll once the auto one stopped. */
  function refreshProgress() {
    if (!session) return;
    act('refresh', wizardCopy.requesting, undefined, async () => { await request(session, { action: 'poll' }); });
  }

  // The busy card's 「结束这个操作」: the operation being ended is another client's.
  function endBusyOperation() {
    const busy = progress?.busy;
    if (!session || !busy) return;
    act('end', wizardCopy.requesting, undefined, async () => {
      setNotice('');
      const reply = await request(session, { action: 'request', request: 'cancel', target: { id: busy.id, attempt: busy.attempt },
        other: { kind: busy.kind, client: busy.client } });
      setNotice(reply.requested === true ? busyCopy.requested : busyCopy.requestRefused);
      try { await request(session, { action: 'poll' }); }
      catch { setAuto(false); }
    });
  }

  function resumeInterrupted() {
    if (!session) return;
    act('resume', wizardCopy.requesting, undefined, async () => {
      try {
        await request(session, { action: 'resume-interrupted' });
        ownOp.current.started = true;
      } finally { setAuto(true); }
    });
  }

  // A port typed or changed re-runs the preflight with it: a taken pair fails the check instead of being swapped.
  const namedPort = pagePort.trim() === '' ? undefined : Number(pagePort);
  const portOk = namedPort === undefined || (Number.isInteger(namedPort) && namedPort >= 1024 && namedPort <= 65534);
  useEffect(() => {
    if (!session || pending || namedPort === checkedPort || !portOk) return;
    setCheckedPort(namedPort);
    background('recheck', async () => { await request(session, { action: 'check', ...(namedPort !== undefined && { port: namedPort }) }); });
  }, [session, pending, namedPort, checkedPort, portOk]); // eslint-disable-line react-hooks/exhaustive-deps

  // The screens: the derivation is a pure function (install-progress.ts), keyed on the install this visit owns.
  const failedChecks = check ? check.checks.some(row => row.status === 'fail') : false;
  const incompatible = check?.installedIncompatible === true || check?.connect?.incompatible !== undefined;
  const reinstall = check?.installedReinstall === true || check?.connect?.incompatible?.reinstall === true;
  const clientNeed = check?.connect?.incompatible?.clientNeed;
  const clientBlocked = clientNeed !== undefined;
  const clientDev = check?.connect?.incompatible?.clientDev === true;
  const connectable = check?.installed !== undefined && !incompatible;
  const rootBlocked = check?.rootInstall === true && ordinary;
  const nameValid = name.trim() !== '' && nameIssue(name.trim(), []) === undefined;
  const mode = check?.mode ?? streamMode;
  const flow: InstallFlow = mode === 'connect' && !upgrading ? 'connect' : 'install';
  const screen = wizardScreenOf({ connected: session !== undefined, opened: opened !== undefined, progress,
    ...(mode !== undefined && { checkMode: mode }), ...(upgrading && { upgrading }), ...(preparing && { preparing }),
    ...(ownOp.current.id !== undefined && { adopted: ownOp.current.id }) });
  const stage = screen !== 'connect' ? 'connected' : pendingAction ? 'connecting' : 'login';
  useLayoutEffect(() => onStage?.(stage), [stage]); // eslint-disable-line react-hooks/exhaustive-deps
  const barError = (screen === 'checks' || screen === 'connect-existing' ? failedChecks || checkFailed
    : screen === 'install' && progress !== null && ['failed', 'rolled-back'].includes(progress.status)) === true;
  const bar = wizardStepBar({ screen, flow, ...(barError && { error: true }),
    ...(pendingAction !== undefined && { pending: pendingAction.kind }) });
  const installable = !failedChecks && candidate !== '' && address.trim() !== '' && hostOnly.test(address.trim()) && portOk;
  const openable = name.trim() !== '';
  const ownInstall = progress?.op !== undefined && progress.op.id === ownOp.current.id && progress.op.kind === 'install'
    ? progress.op : undefined;
  const installing = candidate !== '' ? candidate : ownInstall?.to ?? '';
  const externalPort = namedPort !== undefined && portOk ? namedPort : check?.port;
  const legacy = legacyInterrupted(progress, check);
  const shownProgress = legacy !== undefined && progress !== null ? { ...progress, busy: legacy, interrupted: true as const } : progress;
  const interruptedChecking = check === undefined && progress !== null &&
    (legacy !== undefined || (progress.interrupted === true && progress.busy !== undefined));
  const ids = useId();
  const connectRows = check === undefined ? checkRows : checkRows.filter(row => row.state !== 'pass');

  /** 「重新检查」: drops the polled record first, then streams a fresh preflight as this screen's current run. */
  function recheck() {
    if (!session) return;
    progressRef.current = null;
    setProgress(null);
    beginStreamCheck(session, { reset: true, keepMode: true,
      ...(namedPort !== undefined && portOk && { port: namedPort }),
      defaultName: target.ok ? target.host : host,
      pending: { kind: 'checking', key: 'recheck', label: wizardCopy.checking } });
  }

  function checkRowList(rows: readonly CheckRow[]) {
    const mark = (state: CheckRow['state']) => state === 'pass' ? installCopy.doneMark : state === 'warn' ? '!'
      : state === 'fail' ? installCopy.failMark : state === 'unfinished' ? '–' : '';
    return <ul className="native-wizard-checks">
      {rows.map(row => <li key={row.id} data-check={row.id} data-status={row.state}>
        <span className="native-wizard-mark" aria-hidden="true">{mark(row.state)}</span>
        <span>{row.message ?? (row.state === 'checking' ? checkCopy.checking : row.state === 'unfinished' ? checkCopy.unfinished : '')}</span>
        {row.state === 'fail' && row.message !== undefined && checkFixes[row.id] &&
          <CommandBlock label={row.message} text={checkFixes[row.id]!(ordinary)} />}
      </li>)}
    </ul>;
  }

  return <>
    <InstallStepBar at={bar.at} error={bar.error} variant={bar.variant} />
    {pendingAction && screen !== 'connect' && <p className="native-wizard-pending" role="status">{pendingAction.label}</p>}
    {screen === 'connect' && <SshLoginPanel ssh={ssh}
      initial={target.ok ? { host: target.host, port: target.port, user: target.user } : initial} chooseAccount={chooseAccount}
      allowPassword={chooseAccount} submitLabel={wizardCopy.connect} trustLabel={wizardCopy.trust}
      cancelLabel={wizardCopy.cancel} onCancel={onClose} backLabel={wizardCopy.back} onBack={() => {}}
      pendingLabel={wizardCopy.connecting} onConnected={connected}
      onPending={label => setPendingAction({ kind: 'checking', key: 'connect', label })}
      onSettled={() => setPendingAction(undefined)} />}
    {screen === 'connect-existing' && <section className="native-wizard-body">
      {notice && <p role="status">{notice}</p>}
      {check?.connect && <dl className="native-wizard-info">
        <div><dt>{wizardCopy.existingVersion}</dt><dd>{check.connect.version}</dd></div>
        <div><dt>{wizardCopy.existingAddress}</dt><dd><code>{check.connect.origin}</code></dd></div>
        <div><dt>{wizardCopy.existingCert}</dt><dd>{check.connect.cert
          ? `${wizardCopy.certPinned} ${check.connect.cert.fingerprint256}${check.connect.cert.validTo !== undefined ? ` · ${wizardCopy.certExpiry(check.connect.cert.validTo)}` : ''}`
          : wizardCopy.certUnpinned}</dd></div>
        <div><dt>{wizardCopy.existingHostname}</dt><dd>
          <input value={name} disabled={pending || checkStreaming} aria-label={wizardCopy.existingHostname}
            onChange={event => setName(event.target.value)} />
        </dd></div>
      </dl>}
      {!check && checkRows.length === 0 && checkStreaming && <p className="desktop-field-hint" role="status">{checkCopy.checking}</p>}
      {connectRows.length > 0 && checkRowList(connectRows)}
      {check && !clientBlocked && (reinstall
        ? <p className="native-wizard-installed off">{wizardCopy.needsReinstall(check.installed ?? check.connect?.version ?? '')}</p>
        : incompatible && <p className="native-wizard-installed off">{wizardCopy.installedIncompatibleLine(check.installed ?? check.connect?.version ?? '')}</p>)}
      {check?.rootInstall && ordinary && <p role="alert">{wizardCopy.rootInstallBlocked}</p>}
      {startingHost && <p role="status">{checkCopy.startingHost}</p>}
      {restarting && <section className="workstation-dialog-card" data-tone="warn">
        <p role="alert">{checkCopy.hostRestarting}</p>
        <Button busy={action.isBusy('log')} disabled={pending} onClick={() => background('log', async () => {
          const reply = await request(session!, { action: 'station-log' });
          setStationLog(reply.stationLog ?? '');
        })}>{checkCopy.viewLog}</Button>
      </section>}
      {restarting && stationLog !== undefined && <details className="native-wizard-log" open>
        <summary>{installCopy.stationLogTitle}</summary>
        <pre className="native-wizard-logtext"><code>{stationLog || installCopy.stationLogEmpty}</code></pre>
      </details>}
      {error && <p role="alert">{error}</p>}
      <footer className="native-wizard-foot">
        {check && <span className="native-wizard-hint">{rootBlocked ? wizardCopy.rootInstallBlocked
          : clientBlocked ? wizardCopy.clientUpdate(clientNeed!, clientDev) : failedChecks ? wizardCopy.connectExistingBlocked
          : !nameValid ? WORKSTATION_COPY.err.name : ''}</span>}
        <ActionFeedback action={action} at="open" />
        <ActionFeedback action={action} at="upgrade" />
        <ActionFeedback action={action} at="recheck" />
        {onManage !== undefined && session !== undefined && <Button disabled={pending || auto || checkStreaming}
          onClick={handOff}>{WORKSTATION_COPY.hostCheck.manage}</Button>}
        <Button onClick={backToConnect} disabled={pending || auto || checkStreaming}>{wizardCopy.back}</Button>
        {(check !== undefined || checkFailed) && <Button busy={action.isBusy('recheck')}
          disabled={pending || auto || checkStreaming} onClick={recheck}>{wizardCopy.recheck}</Button>}
        {check && (clientBlocked
          ? <Button kind="primary" disabled>{wizardCopy.connectExisting}</Button>
          : incompatible
            ? <Button kind="primary" busy={action.isBusy('upgrade')} disabled={pending || failedChecks || rootBlocked || !nameValid || auto || checkStreaming}
              onClick={upgradeHost}>{reinstall ? wizardCopy.reinstallHost : wizardCopy.upgradeHost}</Button>
            : <Button kind="primary" busy={action.isBusy('open')} disabled={pending || failedChecks || !connectable || rootBlocked || !nameValid || auto || checkStreaming}
              onClick={openHost}>{wizardCopy.connectExisting}</Button>)}
      </footer>
    </section>}
    {screen === 'checks' && <section className="native-wizard-body">
      {notice && <p role="status">{notice}</p>}
      {checkRows.length > 0 ? checkRowList(checkRows)
        : checkStreaming && <p className="desktop-field-hint" role="status">{checkCopy.checking}</p>}
      {check && !failedChecks && <>
        {check.installed !== undefined && <p className={incompatible ? 'native-wizard-installed off' : 'native-wizard-installed'}>
          {reinstall ? wizardCopy.needsReinstall(check.installed)
            : incompatible ? wizardCopy.installedIncompatibleLine(check.installed) : wizardCopy.installedLine(check.installed)}</p>}
        <h4>{wizardCopy.externalTitle}</h4>
        <div className="native-wizard-row2">
          <Field label={wizardCopy.externalAddress} hint={wizardCopy.externalAddressHint} className="native-wizard-grow">
            <input value={address} disabled={pending} spellCheck={false} autoComplete="off"
              onChange={event => setAddress(event.target.value)} />
          </Field>
          <Field label={wizardCopy.externalPort} className="native-wizard-port"
            error={namedPort !== undefined && !portOk ? wizardCopy.portRange : undefined}>
            <input inputMode="numeric" value={pagePort} disabled={pending} onChange={event => setPagePort(event.target.value)} />
          </Field>
        </div>
        {externalPort !== undefined && <p className="native-wizard-banner">{checkCopy.firewall(externalPort)}</p>}
        <h4>{wizardCopy.versionTitle}</h4>
        {check.versions.length ? <div className="native-wizard-versions" role="radiogroup" aria-label={wizardCopy.versionTitle}>
          {check.versions.map(item => <label key={item.version}
            className={item.version === candidate && !item.incompatible ? 'on' : undefined}>
            <input type="radio" name={`${ids}-version`} checked={item.version === candidate} disabled={pending || item.incompatible !== undefined}
              onChange={() => setCandidate(item.version)} />
            <b>{item.version}</b>
            <span className="native-wizard-tag">{item.source.channel === 'dev' ? checkCopy.devTag : checkCopy.channelTag(item.source.channel)}</span>
            {item.source.channel === 'dev' && <span className="native-wizard-sub">{checkCopy.devSource}</span>}
            {item.incompatible !== undefined && <span className="native-wizard-sub">{item.incompatible}</span>}
          </label>)}
        </div> : <p className="desktop-field-hint">{wizardCopy.noVersions}</p>}
      </>}
      {error && <p role="alert">{error}</p>}
      <footer className="native-wizard-foot">
        {!installable && check !== undefined && (rootBlocked || failedChecks || candidate === '' && check.versions.length > 0 ||
          address.trim() === '' || !hostOnly.test(address.trim())) && <span className="native-wizard-hint">
          {rootBlocked ? wizardCopy.rootInstallBlocked : failedChecks ? wizardCopy.installBlocked : candidate === '' ? wizardCopy.noVersions
            : wizardCopy.addressBlocked}</span>}
        <ActionFeedback action={action} at="recheck" />
        <ActionFeedback action={action} at="install" />
        <ActionFeedback action={action} at="upgrade" />
        <Button onClick={backToConnect} disabled={pending || auto || checkStreaming}>{wizardCopy.back}</Button>
        <Button busy={action.isBusy('recheck')} disabled={pending || auto || checkStreaming} onClick={recheck}>{wizardCopy.recheck}</Button>
        {check !== undefined && <Button kind="primary" busy={action.isBusy('install')} disabled={pending || auto || checkStreaming || !installable || rootBlocked}
          onClick={() => start({ action: 'start', start: { kind: 'install', version: candidate, address: address.trim(),
            ...(externalPort !== undefined && { port: externalPort }) } satisfies NativeStart })}>
          {wizardCopy.install}</Button>}
      </footer>
    </section>}
    {screen === 'install' && (shownProgress !== null || preparing) && <InstallScreen
      action={action} progress={shownProgress} prepareRows={prepareRows} version={installing} stationLog={stationLog} logOpen={logOpen} onLogOpen={setLogOpen}
      notice={notice} error={error} pending={pending || checkStreaming} auto={auto} hostJson={hostJson}
      ownOpId={ownOp.current.id} ownSince={ownSince.current} canAbandon={canAbandon} onAbandon={abandon}
      resumable={legacy === undefined && progress !== null && progress.busy !== undefined && progress.busy.phase !== 'stuck' &&
        progress.interrupted === true && progress.busy.release !== undefined &&
        ((check?.versions ?? []).some(item => item.version === progress.busy!.release) || check?.installed === progress.busy.release)}
      onEndBusy={endBusyOperation} onResume={resumeInterrupted}
      checking={interruptedChecking || checkStreaming} onCleanRecheck={cleanRecheck}
      onRecheck={recheck} onRefresh={refreshProgress} onForce={forceContinue}
      onManage={onManage !== undefined && session !== undefined ? handOff : undefined}
      onRetry={() => retryAction.current ? retryAction.current() : start({ action: 'start', start: { kind: 'install', version: installing, address: address.trim(),
        ...(externalPort !== undefined && { port: externalPort }) } satisfies NativeStart })}
      onCancel={cancelInstall} onBackground={onClose} />}
    {screen === 'done' && <section aria-labelledby={`${ids}-done`} className="native-wizard-body native-wizard-center">
      <div className="native-wizard-big-ok" aria-hidden="true">✓</div>
      <h3>{flow === 'connect' ? wizardCopy.connectedTitle : wizardCopy.doneTitle}</h3>
      <dl className="native-wizard-info">
        <div><dt>{wizardCopy.rowName}</dt><dd>
          <input className="native-wizard-inline" value={name} disabled={opened !== undefined}
            onChange={event => setName(event.target.value)} aria-label={wizardCopy.rowName} />
        </dd></div>
        <div><dt>{wizardCopy.rowAddress}</dt><dd><b>{opened?.origin ?? check?.connect?.origin ??
          `https://${address.trim()}${externalPort !== undefined ? `:${externalPort}` : ''}`}</b></dd></div>
        <div><dt>{wizardCopy.rowCert}</dt><dd><b>{opened?.cert
          ? `${wizardCopy.certPinned} ${opened.cert.fingerprint256}${opened.cert.validTo !== undefined ? ` · ${wizardCopy.certExpiry(opened.cert.validTo)}` : ''}`
          : wizardCopy.certTBD}</b></dd></div>
        <div><dt>{wizardCopy.rowVersion}</dt><dd><b>{opened?.version ?? check?.installed ?? candidate}</b></dd></div>
      </dl>
      <p className="desktop-field-hint">{wizardCopy.nextStep}</p>
      {error && <p role="alert">{error}</p>}
      <footer className="native-wizard-foot native-wizard-center-foot">
        {opened === undefined && !openable && <span className="native-wizard-hint">{WORKSTATION_COPY.err.name}</span>}
        <ActionFeedback action={action} at="open" />
        {onManage !== undefined && session !== undefined &&
          <Button onClick={handOff}>{wizardCopy.manage}</Button>}
        <Button onClick={onClose}>{wizardCopy.close}</Button>
        {opened !== undefined
          ? <span className="native-wizard-hint">{wizardCopy.openedNote}</span>
          : <Button kind="primary" busy={action.isBusy('open')} disabled={pending || !openable} onClick={openHost}>
            {wizardCopy.open}</Button>}
      </footer>
    </section>}
  </>;
}

/** ③ 安装：its own operation's bar and steps, or another client's busy card or a dead owner's interruption;
 * a failed one gets the reason, the engine's refusal line and the host log, and offers a retry. */
function InstallScreen({ action, progress, prepareRows, version, stationLog, logOpen, onLogOpen, notice, error, pending, auto,
  hostJson, ownOpId, ownSince, canAbandon, onAbandon, resumable, onEndBusy, onResume,
  checking, onCleanRecheck, onRecheck, onRefresh, onForce, onManage, onRetry, onCancel, onBackground }: {
  action: ReturnType<typeof useAction>;
  progress: NativeProgress | null; prepareRows: readonly PrepareRow[];
  version: string; stationLog?: string; logOpen: boolean; onLogOpen(open: boolean): void;
  notice: string; error: string; pending: boolean; auto: boolean; hostJson: string;
  ownOpId?: string; ownSince: number; canAbandon: boolean; onAbandon(): void;
  resumable: boolean; checking: boolean; onEndBusy(): void; onResume(): void; onCleanRecheck(): void;
  onRecheck(): void; onRefresh(): void; onForce(): void;
  onManage?(): void;
  onRetry(): void; onCancel(): void;
  onBackground(): void;
}) {
  const busy = progress?.busy;
  const failed = progress !== null && ['failed', 'rolled-back'].includes(progress.status);
  const done = progress !== null && ['committed', 'rolled-back', 'failed'].includes(progress.status)
    ? progress.status as 'committed' | 'rolled-back' | 'failed' : undefined;
  const rows = progress !== null ? installStepRows(progress.events) : [];
  const now = useNow(1_000, !failed && busy === undefined);
  const elapsed = progress !== null
    ? installElapsedSeconds({ progress, ...(ownOpId !== undefined && { ownOpId }), ownSince, now }) : undefined;
  const engineLine = failed ? engineRefusalLine(stationLog) : undefined;
  const prepareFailed = progress === null && prepareRows.some(row => row.state === 'fail');
  return <>
    {prepareRows.length > 0 && <PrepareStepList rows={prepareRows} />}
    {progress === null
      ? prepareFailed
        ? <section className="workstation-dialog-card" data-tone="danger"><h3>{installCopy.status.failed}</h3></section>
        : <p className="desktop-field-hint" role="status">{installCopy.preparing}</p>
      : busy !== undefined
        ? progress.interrupted
          ? <InterruptedCard busy={busy} hostJson={hostJson} resumable={resumable} checking={checking} disabled={pending}
            onResume={onResume} onRecheck={onCleanRecheck} onAbandon={onAbandon} abandonBusy={action.isBusy('abandon')} />
          : <BusyCard busy={busy} hostJson={hostJson} onCancel={onEndBusy} disabled={pending} />
        : failed
          ? <section className="workstation-dialog-card" data-tone="danger">
            <h3>{progress.reason ?? installCopy.status[progress.status]}</h3>
            {engineLine !== undefined && <>
              <p>{wizardCopy.engineIntro}</p>
              <pre className="native-wizard-quote"><code>{engineLine}</code></pre>
            </>}
            {progress.status === 'rolled-back' && <p className="desktop-field-hint">{wizardCopy.rolledBackNote}</p>}
          </section>
          : <>
            <p className="desktop-field-hint" role="status">{progress.reason ?? installCopy.status[progress.status]}</p>
            <div className="native-wizard-progress"><div style={{ width: `${Math.round(installBarOf(rows, done) * 100)}%` }} /></div>
            <div className="native-wizard-prog-meta">
              <span>{version !== '' ? wizardCopy.installing(version) : installCopy.status[progress.status]}</span>
              <span>{elapsed !== undefined ? wizardCopy.elapsed(elapsed) : ''}</span>
            </div>
          </>}
    {!busy && progress !== null && <InstallStepList events={progress.events} done={done} />}
    {!busy && progress !== null && <details className="native-wizard-log" open={logOpen || failed}
      onToggle={event => onLogOpen(event.currentTarget.open)}>
      <summary>{failed ? installCopy.stationLogTitle : installCopy.logToggle}</summary>
      {failed
        ? <pre className="native-wizard-logtext"><code>{stationLog !== undefined ? stationLog || installCopy.stationLogEmpty
          : dialogCopy.pending}</code></pre>
        : <ol>{progress.events.map((event, i) =>
          <li key={i}>{event.step} · {event.ev}{event.code ? ` · ${event.code}` : ''}{event.detail ? `：${event.detail}` : ''}</li>)}</ol>}
    </details>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    <footer className="native-wizard-foot">
      <ActionFeedback action={action} at="install" />
      <ActionFeedback action={action} at="abandon" />
      <ActionFeedback action={action} at="cancel" />
      <ActionFeedback action={action} at="force" />
      <ActionFeedback action={action} at="refresh" />
      <ActionFeedback action={action} at="recheck" />
      <ActionFeedback action={action} at="resume" />
      <ActionFeedback action={action} at="end" />
      {progress === null
        ? prepareFailed && <Button kind="primary" disabled={pending} onClick={onRetry}>{wizardCopy.retry}</Button>
        : busy !== undefined || failed
          ? <>
            {busy !== undefined && <Button onClick={onBackground}>{wizardCopy.close}</Button>}
            {busy !== undefined && !auto && <Button busy={action.isBusy('refresh')} disabled={pending} onClick={onRefresh}>{manageCopy.pollNow}</Button>}
            {failed && <>
              {onManage !== undefined && <Button disabled={pending} onClick={onManage}>{wizardCopy.manage}</Button>}
              <Button onClick={() => { void copyText([progress.reason ?? installCopy.status[progress.status],
                engineLine, stationLog].filter(Boolean).join('\n')); }}>
                {wizardCopy.copyDiagnostic}</Button>
              <Button busy={action.isBusy('recheck')} disabled={pending || auto} onClick={onRecheck}>{wizardCopy.backToCheck}</Button>
              <Button kind="primary" busy={action.isBusy('install')} disabled={pending || auto} onClick={onRetry}>{wizardCopy.retry}</Button>
            </>}
          </>
          : <>
            <span className="native-wizard-hint">{wizardCopy.backgroundHint}</span>
            {canAbandon && <Button busy={action.isBusy('abandon')} disabled={pending} onClick={onAbandon}>{wizardCopy.abandonRecord}</Button>}
            {!auto && <Button busy={action.isBusy('refresh')} disabled={pending} onClick={onRefresh}>{manageCopy.pollNow}</Button>}
            <Button onClick={onBackground}>{wizardCopy.background}</Button>
            {progress.requestTarget !== undefined &&
              <Button busy={action.isBusy('force')} disabled={pending} onClick={onForce}>{manageCopy.force}</Button>}
            <Button kind="danger" busy={action.isBusy('cancel')} disabled={pending || progress.requestTarget === undefined} onClick={onCancel}>
              {wizardCopy.cancelInstall}</Button>
          </>}
    </footer>
  </>;
}
