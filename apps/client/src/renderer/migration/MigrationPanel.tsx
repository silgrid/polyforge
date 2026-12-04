// The sidebar's 「数据迁移」 page (design lanes/D29/MIGX-DESIGN/design.md §8, order D1): ① download the export tool
// from the target host and export in the old environment, ② the target host and workspace, ③ the source machine, its
// login, container and package, ④ the transfer the target host runs, ⑤ the import conversation. A job belongs to its
// target host, which keeps it going whatever this page does; the page reads it again from every host it reaches
// (GET /api/migrations) when it shows, and every second while a transfer moves and the page is visible.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MIGRATION_COPY as copy } from '../../shared/migration-copy.ts';
import type { SshTarget } from '../../shared/client-app-bridge.ts';
import { clientApp } from '../client-workstations.ts';
import type { ClientHosts } from '../client-workstations.ts';
import { copyText } from '../clipboard.ts';
import { Button, Field, toast } from '../ui/index.ts';
import { bridgeError, downloadKit, migrationApi, migrationBridge, MigrationError, relayRequest, sameOriginRequest } from './migration-api.ts';
import type { ImportResult, JobView, MigrationApi, MigrationContainer, MigrationPackage, MigrationWorkspace, StartedSession } from './migration-api.ts';
import { bytes, duration, failureText, mergeHistory, moving, removable, stage, transferLine } from './migration-model.ts';
import type { HistoryRead } from './migration-model.ts';
import './migration.css';

/** A host the page can move a package to: its own (same origin), or in the Mac app another one through the relay. */
type Target = { key: string; id?: string; name: string; label: string; current: boolean; local: boolean; online: boolean; api: MigrationApi };
type HostRead = { jobs?: JobView[]; workspaces?: MigrationWorkspace[]; error?: string; loading: boolean };
type Active = { key: string; job: JobView };
type Step = 'export' | 'target' | 'source' | 'transfer' | 'import';
type Failure = { step: Step; text: string };
type SourceChoice = '' | 'this-machine' | 'other' | 'mac-local' | `saved:${string}`;
type Listing<T> = { rows?: T[]; error?: string; loading?: boolean };
type LocalEngine = { id: string; label: string };

const pollMs = 1_000;
/** A job the page picks up again by itself when it opens: one that moves, waits for the Mac app, for a login or for the import. */
const resumable = (job: JobView) => moving(job.status) || job.status === 'importable' || job.status === 'needs-auth';
const fileName = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path;
const timeText = (mtime: number | string) => {
  const at = typeof mtime === 'number' ? new Date(mtime < 1e12 ? mtime * 1000 : mtime) : new Date(mtime);
  if (Number.isNaN(at.getTime())) return '';
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
};
const percent = (done: number, total: number) => total > 0 ? Math.min(100, Math.floor(done / total * 100)) : 0;

export type MigrationPanelProps = {
  /** The Mac app's hosts; undefined in a browser, where the target is this host only. */
  hosts?: ClientHosts;
  /** This host's name as the page shows it. */
  station: string;
  /** This host is the Mac's own (Kiri): there is no machine of its own to log in to. */
  localStation: boolean;
  /** This host's address: 「本主机所在的机器」 logs in to its hostname. */
  origin: string;
  /** This host's workspaces (the sidebar's), until its own answer names them with their free space. */
  workspaces: readonly { path: string; name: string }[];
  /** Where this host's workspaces live on its machine; set on a Linux install only (「本主机所在的机器」). */
  hostRoot: string | null;
  /** 「⋯ → 导入」 of a workspace: this host and that workspace; `serial` makes each choice count. */
  preset?: { workspace: string; serial: number };
  /** The page is shown: it reads and polls only then. */
  visible: boolean;
  /** Why the panel cannot work now (no login). */
  blocked?: string;
  /** 「打开对话」 of a job on this host. */
  onOpenSession(session: StartedSession): void;
};

export function MigrationPanel({ hosts, station, localStation, origin, workspaces: ownWorkspaces, hostRoot, preset, visible, blocked, onOpenSession }: MigrationPanelProps) {
  const [bridge] = useState(migrationBridge);
  const rows = bridge ? hosts?.rows : undefined;
  const targets = useMemo<Target[]>(() => {
    const own: Target = { key: 'self', id: hosts?.current?.id, name: station, label: copy.target.current, current: true, local: localStation,
      online: true, api: migrationApi(sameOriginRequest) };
    if (!bridge || !rows) return [own];
    return [own, ...rows.filter(row => !row.current).map(row => ({
      key: row.id, id: row.id, name: row.name, label: copy.target.option(row.name, row.status === 'online'), current: false, local: row.local,
      online: row.status === 'online', api: migrationApi(relayRequest(bridge, row.id, row.name)),
    }))];
  }, [bridge, rows, hosts?.current?.id, station, localStation]);
  const byKey = (key: string | undefined) => targets.find(target => target.key === key);

  const [targetKey, setTargetKey] = useState('self');
  const target = byKey(targetKey) ?? targets[0];
  const [workspace, setWorkspace] = useState<string>();
  const [reads, setReads] = useState<Record<string, HostRead>>({});
  const [exported, setExported] = useState(false);
  const [kit, setKit] = useState<{ busy?: boolean; file?: string; sha256?: string; saved?: boolean }>({});
  const [active, setActive] = useState<Active>();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [failure, setFailure] = useState<Failure>();
  const [busy, setBusy] = useState<string>();
  // ③ before a job: the source and its address.
  const [sourceChoice, setSourceChoice] = useState<SourceChoice>('');
  const [ssh, setSsh] = useState({ host: '', port: '22', user: 'root' });
  const [saved, setSaved] = useState<Record<string, SshTarget>>({});
  // ③ with a job: its login, then the container and the package.
  const [loginMethod, setLoginMethod] = useState<'password' | 'installed'>('password');
  const [password, setPassword] = useState('');
  const [hostConfirmed, setHostConfirmed] = useState(false);
  const [containers, setContainers] = useState<Listing<MigrationContainer>>({});
  const [container, setContainer] = useState<string>();
  const [packages, setPackages] = useState<Listing<MigrationPackage>>({});
  const [chosenPackage, setChosenPackage] = useState<string>();
  const [manual, setManual] = useState<{ open: boolean; path: string; error?: string }>({ open: false, path: '' });
  // 本机 Docker 里的旧容器 (Mac app): the engine its containers run on.
  const [engines, setEngines] = useState<Listing<LocalEngine>>({});
  const [engine, setEngine] = useState<string>();
  const [session, setSession] = useState<ImportResult['session']>();
  const [pollError, setPollError] = useState<string>();
  const resumed = useRef(false);
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);

  const activeTarget = active ? byKey(active.key) : undefined;
  const job = active?.job;
  const jobStage = job ? stage(job) : undefined;
  const fail = (step: Step, error: unknown, at = activeTarget ?? target) => {
    const source = job?.source ?? (sourceChoice === 'other' || sourceChoice === 'this-machine' ? { host: ssh.host, port: Number(ssh.port) } : {});
    setFailure({ step, text: failureText(error, { name: at.name, address: source.host, port: source.port }) });
  };

  const readHost = useCallback(async (one: Target) => {
    setReads(current => ({ ...current, [one.key]: { ...current[one.key], loading: true } }));
    try {
      const read = await one.api.list();
      if (live.current) setReads(current => ({ ...current, [one.key]: { ...read, loading: false } }));
      return read.jobs;
    } catch (error) {
      if (live.current) setReads(current => ({ ...current, [one.key]: { error: failureText(error, { name: one.name }), loading: false } }));
      return undefined;
    }
  }, []);

  /** Reads every host the page reaches (offline ones are not asked) and, the first time, picks up a job still under way. */
  const readAll = useCallback(async () => {
    const asked = targets.filter(one => one.online || one.key === targetKey);
    const found = await Promise.all(asked.map(async one => ({ one, jobs: await readHost(one) })));
    if (resumed.current || !live.current) return;
    resumed.current = true;
    const candidates = found.flatMap(({ one, jobs }) => (jobs ?? []).filter(resumable).map(row => ({ key: one.key, job: row })))
      .sort((a, b) => Date.parse(b.job.createdAt) - Date.parse(a.job.createdAt));
    if (candidates[0]) setActive(current => current ?? candidates[0]);
  }, [targets, targetKey, readHost]);

  useEffect(() => {
    if (!visible || blocked) return;
    void readAll();
    const shown = () => { if (document.visibilityState === 'visible') void readAll(); };
    document.addEventListener('visibilitychange', shown);
    return () => document.removeEventListener('visibilitychange', shown);
    // Each time the page shows, and when the Mac app's list changes.
  }, [visible, blocked, targets]); // eslint-disable-line react-hooks/exhaustive-deps

  // The Mac app's saved SSH targets: the hosts it installed or connected over SSH are sources it logs in to by itself.
  useEffect(() => {
    const read = (clientApp()?.remoteInstall as { targets?: () => Promise<Record<string, SshTarget>> } | undefined)?.targets;
    if (!bridge || typeof read !== 'function') return;
    read().then(value => { if (live.current) setSaved(value ?? {}); }, () => undefined);
  }, [bridge]);

  // 「⋯ → 导入」: this host and the workspace, a new migration.
  useEffect(() => {
    if (!preset) return;
    setTargetKey('self');
    setWorkspace(preset.workspace);
    startOver();
  }, [preset?.serial]); // eslint-disable-line react-hooks/exhaustive-deps

  const targetRead = reads[target.key];
  const workspaceRows: readonly MigrationWorkspace[] = targetRead?.workspaces ?? (target.current ? ownWorkspaces : []);
  useEffect(() => {
    if (workspaceRows.length) setWorkspace(current => workspaceRows.some(row => row.path === current) ? current : workspaceRows[0].path);
  }, [workspaceRows]);
  const chosenWorkspace = workspaceRows.find(row => row.path === workspace);

  // The sources this target can take.
  const savedSources = (rows ?? []).filter(row => !row.local && saved[row.id]);
  const ownSaved = Boolean(hosts?.current && saved[hosts.current.id]);
  const thisMachine = target.current && !localStation && Boolean(hostRoot) && !ownSaved;
  const sourceOptions: { value: SourceChoice; label: string; disabled?: boolean }[] = [
    ...savedSources.map(row => ({ value: `saved:${row.id}` as const, label: copy.source.saved(row.name, `${saved[row.id].user}@${saved[row.id].host}`) })),
    ...(thisMachine ? [{ value: 'this-machine' as const, label: copy.source.thisMachine }] : []),
    ...(bridge ? [{ value: 'mac-local' as const, label: copy.source.macLocal, disabled: !target.local }] : []),
    { value: 'other', label: copy.source.other },
  ];
  useEffect(() => {
    if (sourceChoice && !sourceOptions.some(option => option.value === sourceChoice && !option.disabled)) setSourceChoice('');
  });

  function chooseSource(value: SourceChoice) {
    setSourceChoice(value);
    setFailure(undefined);
    if (value === 'this-machine') {
      let host = '';
      try { host = new URL(origin).hostname; } catch { /* the field stays empty */ }
      setSsh({ host, port: '22', user: 'root' });
    } else if (value === 'other') setSsh({ host: '', port: '22', user: 'root' });
    if (value === 'mac-local') void loadEngines();
  }

  /** Clears the job and everything chosen for it; the target and workspace stay. */
  function startOver() {
    setActive(undefined);
    setFailure(undefined);
    setPassword('');
    setHostConfirmed(false);
    setLoginMethod('password');
    setContainers({});
    setContainer(undefined);
    setPackages({});
    setChosenPackage(undefined);
    setManual({ open: false, path: '' });
    setSession(undefined);
    setPollError(undefined);
  }

  async function run(name: string, step: Step, action: () => Promise<void>, at?: Target) {
    if (busy) return;
    setBusy(name);
    setFailure(undefined);
    try { await action(); }
    catch (error) {
      // A refusal about the workspace (no space, gone, disabled) belongs to ②.
      const about = error instanceof MigrationError && (error.code === 'no-space' || error.code?.startsWith('workspace-')) ? 'target' : step;
      if (live.current) fail(about, error, at);
    }
    finally { if (live.current) setBusy(undefined); }
  }

  const take = (key: string, next: JobView) => { if (live.current) setActive({ key, job: next }); };

  // ① The export tool of the target host.
  function saveKit() {
    void run('kit', 'export', async () => {
      setKit({ busy: true });
      try {
        if (bridge) {
          const id = target.current ? hosts?.current?.id : target.id;
          if (!id) throw new Error(copy.failure.network);
          const result = await bridge.saveKit(id);
          if (!result.ok) {
            if (result.code === 'cancelled') return setKit({});
            throw bridgeError(result, target.name);
          }
          setKit({ file: result.file, sha256: result.sha256, saved: true });
        } else {
          const result = await downloadKit();
          setKit({ ...result, saved: false });
        }
      } catch (error) {
        setKit({});
        throw error;
      }
    });
  }

  // ③ Connecting: an SSH source gets a job waiting for its login; a saved host logs in through the Mac app.
  function connect() {
    if (!workspace) return;
    const at = target;
    if (sourceChoice.startsWith('saved:')) {
      const source = sourceChoice.slice('saved:'.length);
      const id = at.current ? hosts?.current?.id : at.id;
      void run('connect', 'source', async () => {
        if (!bridge || !id) throw new Error(copy.failure.network);
        const result = await bridge.connectSaved({ target: id, source, workspace });
        if (!result.ok) throw bridgeError(result, at.name);
        take(at.key, result.job);
      }, at);
      return;
    }
    const host = ssh.host.trim();
    const user = ssh.user.trim();
    const port = Number(ssh.port);
    if (!host || !user || !Number.isInteger(port) || port < 1 || port > 65535) return;
    void run('connect', 'source', async () => {
      const created = await at.api.create({ workspace, source: { kind: 'ssh', host, port, user, label: `${user}@${host}` } });
      setHostConfirmed(false);
      setLoginMethod('password');
      take(at.key, created);
    }, at);
  }

  function login(method: 'password' | 'installed') {
    if (!job || !activeTarget) return;
    const { api } = activeTarget;
    const id = job.id;
    const secret = password;
    void run('login', 'source', async () => {
      try {
        take(activeTarget.key, await api.login(id, method === 'password'
          ? { method, password: secret, confirmHostKey: true } : { method: 'installed', confirmHostKey: true }));
      } finally {
        // The password is used once and kept nowhere.
        if (live.current) setPassword('');
      }
    });
  }

  // ③ After the login: the containers, then the packages of the chosen one.
  const readyId = job?.status === 'ready' && job.source.kind === 'ssh' ? job.id : undefined;
  useEffect(() => {
    if (!readyId || !activeTarget) return;
    let current = true;
    setContainers({ loading: true });
    setFailure(undefined);
    activeTarget.api.containers(readyId).then(rows => {
      if (!current) return;
      setContainers({ rows });
      const running = rows.filter(row => row.state === 'running');
      setContainer((running.find(row => row.candidate) ?? running[0] ?? rows[0])?.id ?? '');
    }, error => {
      if (!current) return;
      setContainers({ rows: [], error: failureText(error, { name: activeTarget.name }) });
      setContainer('');
    });
    return () => { current = false; };
  }, [readyId, activeTarget?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!readyId || !activeTarget || container === undefined) return;
    let current = true;
    setPackages({ loading: true });
    setChosenPackage(undefined);
    setManual(value => ({ ...value, error: undefined }));
    activeTarget.api.packages(readyId, container || undefined).then(rows => {
      if (!current) return;
      setPackages(rows.length ? { rows } : { rows, error: copy.source.notFound });
      setChosenPackage(rows[0]?.path);
      if (!rows.length) setManual(value => ({ ...value, open: true }));
    }, error => {
      if (!current) return;
      setPackages({ rows: [], error: failureText(error, { name: activeTarget.name }) });
      setManual(value => ({ ...value, open: true }));
    });
    return () => { current = false; };
  }, [readyId, container, activeTarget?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  function checkManual() {
    const path = manual.path.trim();
    if (!job || !activeTarget || !path) return;
    const { api } = activeTarget;
    void run('manual', 'source', async () => {
      try {
        const [found] = await api.packages(job.id, container || undefined, path);
        if (!found) throw new Error(copy.source.notPackage);
        setPackages(current => ({ rows: [...(current.rows ?? []).filter(row => row.path !== found.path), found] }));
        setChosenPackage(found.path);
        setManual(value => ({ ...value, error: undefined }));
      } catch (error) {
        setManual(value => ({ ...value, error: failureText(error, { name: activeTarget.name }) }));
      }
    });
  }

  function startTransfer() {
    if (!job || !activeTarget || !chosenPackage) return;
    const { api, key } = activeTarget;
    void run('start', 'source', async () => take(key, await api.start(job.id, { ...(container ? { container } : {}), path: chosenPackage })));
  }

  // 本机 Docker 里的旧容器: the Mac app lists engines, containers and packages, and pumps the bytes itself.
  async function loadEngines() {
    if (!bridge) return;
    setEngines({ loading: true });
    try {
      const rows = await bridge.localEngines();
      if (!live.current) return;
      setEngines(rows.length ? { rows } : { rows, error: copy.source.noEngine });
      setEngine(rows[0]?.id);
    } catch (error) { if (live.current) setEngines({ rows: [], error: failureText(error, { name: station }) }); }
  }
  const localMode = !job && sourceChoice === 'mac-local';
  useEffect(() => {
    if (!localMode || !bridge || !engine) return;
    let current = true;
    setContainers({ loading: true });
    bridge.localContainers(engine).then(rows => {
      if (!current) return;
      if (!Array.isArray(rows)) throw bridgeError(rows, station);
      setContainers({ rows });
      setContainer((rows.find(row => row.state === 'running' && row.candidate) ?? rows.find(row => row.state === 'running'))?.id);
    }).catch(error => { if (current) setContainers({ rows: [], error: failureText(error, { name: station }) }); });
    return () => { current = false; };
  }, [localMode, engine]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!localMode || !bridge || !engine || !container) return;
    let current = true;
    setPackages({ loading: true });
    bridge.localPackages(engine, container).then(rows => {
      if (!current) return;
      if (!Array.isArray(rows)) throw bridgeError(rows, station);
      setPackages(rows.length ? { rows } : { rows, error: copy.source.notFound });
      setChosenPackage(rows[0]?.path);
    }).catch(error => { if (current) setPackages({ rows: [], error: failureText(error, { name: station }) }); });
    return () => { current = false; };
  }, [localMode, engine, container]); // eslint-disable-line react-hooks/exhaustive-deps

  function startLocal() {
    const found = packages.rows?.find(row => row.path === chosenPackage);
    if (!bridge || !engine || !container || !found || !workspace) return;
    const at = target;
    void run('start', 'source', async () => {
      const created = await at.api.create({ workspace, source: { kind: 'mac-local', engine, container, path: found.path, size: found.size,
        sha256: found.sha256 ?? '' } });
      take(at.key, created);
      const pumped = await bridge.pumpLocal({ jobId: created.id, engine, container, path: found.path });
      if (!pumped.ok) throw bridgeError(pumped, at.name);
    }, at);
  }

  function resumePump() {
    if (!bridge || !job || !activeTarget) return;
    const source = job.source as JobView['source'] & { engine?: string };
    void run('resume', 'transfer', async () => {
      const pumped = await bridge.pumpLocal({ jobId: job.id, engine: source.engine ?? '', container: source.container ?? '', path: source.path ?? '' });
      if (!pumped.ok) throw bridgeError(pumped, activeTarget.name);
    });
  }

  // ④ While a transfer moves and the page shows: its job every second.
  const pollKey = job && activeTarget && visible && moving(job.status) ? `${activeTarget.key}:${job.id}` : undefined;
  useEffect(() => {
    if (!pollKey || !activeTarget || !job) return;
    let current = true;
    let reading = false;
    const { api, key } = activeTarget;
    const id = job.id;
    const tick = async () => {
      if (reading || document.visibilityState !== 'visible') return;
      reading = true;
      try {
        const next = await api.get(id);
        if (current) { setPollError(undefined); take(key, next); }
      } catch (error) {
        if (current) setPollError(copy.transfer.pollFailed(failureText(error, { name: activeTarget.name })));
      } finally { reading = false; }
    };
    const timer = window.setInterval(() => void tick(), pollMs);
    const shown = () => { if (document.visibilityState === 'visible') void tick(); };
    document.addEventListener('visibilitychange', shown);
    return () => { current = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', shown); };
  }, [pollKey]); // eslint-disable-line react-hooks/exhaustive-deps

  function cancel() {
    if (!job || !activeTarget) return;
    const { api, key } = activeTarget;
    void run('cancel', 'transfer', async () => {
      if (job.source.kind === 'mac-local' && bridge) await bridge.cancelLocal(job.id).catch(() => undefined);
      take(key, await api.cancel(job.id));
    });
  }

  function retry() {
    if (!job || !activeTarget) return;
    const { api, key } = activeTarget;
    void run('retry', 'transfer', async () => {
      const next = await api.retry(job.id);
      if (next.status === 'login') { setHostConfirmed(false); setPassword(''); }
      take(key, next);
    });
  }

  // ⑤ The import conversation.
  function runImport() {
    if (!job || !activeTarget) return;
    const { api, key } = activeTarget;
    void run('import', 'import', async () => {
      const result = await api.importJob(job.id);
      take(key, result.job);
      setSession(result.session);
    });
  }

  function openConversation() {
    const imported = job?.import;
    if (!job || !imported?.sessionId || !activeTarget) return;
    if (activeTarget.current) {
      const harness = session && 'id' in session && session.id === imported.sessionId ? session.harness : 'pi';
      onOpenSession({ id: imported.sessionId, title: imported.title, harness, cwd: job.workspace.path });
      return;
    }
    // Another host's conversation is in that host's list: the window switches to it.
    const row = hosts?.rows?.find(item => item.id === activeTarget.id);
    if (row && hosts) void hosts.open(row).then(result => { if (result && !result.ok) toast(result.message, { tone: 'error' }); });
  }

  async function removeJob(key: string, id: string) {
    const one = byKey(key);
    if (!one) return;
    try {
      await one.api.remove(id);
      if (active?.job.id === id) startOver();
    } catch (error) { toast(failureText(error, { name: one.name }), { tone: 'error' }); }
    void readHost(one);
  }

  const history = mergeHistory(targets.flatMap((one): HistoryRead<Target>[] => {
    const read = reads[one.key];
    if (!one.online && !one.current) return [{ host: one, error: 'offline' }];
    return read && (read.jobs || read.error) ? [{ host: one, jobs: read.jobs, error: read.error }] : [];
  }));
  const failureAt = (step: Step) => failure?.step === step ? <p className="migration-error" role="alert">{failure.text}</p> : null;
  const sshReady = ssh.host.trim() && ssh.user.trim() && /^\d{1,5}$/.test(ssh.port);

  if (blocked) {
    return <main className="migration-page" aria-label={copy.title}>
      <header className="migration-head"><h1>{copy.title}</h1></header>
      <p className="migration-muted" role="status">{blocked}</p>
    </main>;
  }

  return <main className="migration-page" aria-label={copy.title}>
    <header className="migration-head">
      <h1>{copy.title}</h1>
      <div className="migration-head-tools">
        {job && <Button size="small" onClick={startOver}>{copy.restart}</Button>}
        <Button size="small" aria-expanded={historyOpen} aria-controls="migration-history"
          onClick={() => { if (!historyOpen) void readAll(); setHistoryOpen(!historyOpen); }}>{copy.history.toggle}</Button>
      </div>
    </header>
    <p className="migration-muted">{copy.intro}</p>
    {historyOpen && <section id="migration-history" className="migration-card migration-history" aria-label={copy.history.heading}>
      <h2>{copy.history.heading}</h2>
      {history.unreachable.map(name => <p key={name} className="migration-error">{copy.history.unreachable(name)}</p>)}
      {history.rows.length ? <ul>{history.rows.map(({ host, job: row }) => <li key={`${host.key}:${row.id}`}
        data-current={active?.job.id === row.id || undefined}>
        <span className="migration-history-main"><strong>{row.package?.name ?? row.source.label}</strong>
          <small>{copy.history.row(row.host || host.name, row.workspace.name)} · {timeText(row.createdAt)} · {row.source.label}</small></span>
        <span className="migration-status" data-status={row.status}>{copy.status[row.status] ?? row.status}</span>
        <Button size="small" onClick={() => { startOver(); setActive({ key: host.key, job: row }); setHistoryOpen(false); }}>{copy.history.view}</Button>
        {removable(row.status) && <Button size="small" kind="plain" onClick={() => void removeJob(host.key, row.id)}>{copy.history.remove}</Button>}
      </li>)}</ul> : <p className="migration-muted">{Object.values(reads).some(read => read.loading) ? copy.history.reading : copy.history.empty}</p>}
    </section>}

    <section className="migration-card" aria-labelledby="migration-step-export" data-done={exported || undefined}>
      <h2 id="migration-step-export">{copy.steps.export}</h2>
      <div className="migration-row">
        <Button onClick={saveKit} disabled={kit.busy || Boolean(busy)}>{kit.busy ? copy.export.downloading : copy.export.download}</Button>
        <small className="migration-muted">{copy.export.from(target.name)}</small>
      </div>
      {kit.file && <p className="migration-kit" role="status">{kit.saved ? copy.export.saved(kit.file) : copy.export.downloaded(kit.file)}
        {kit.sha256 && <> · {copy.export.sha} <code>{kit.sha256}</code></>}</p>}
      {failureAt('export')}
      <p>{copy.export.guide}</p>
      {!exported && <Button kind="primary" onClick={() => {
        setExported(true);
        document.getElementById('migration-step-target')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      }}>{copy.export.done}</Button>}
    </section>

    <section className="migration-card" aria-labelledby="migration-step-target">
      <h2 id="migration-step-target">{copy.steps.target}</h2>
      {job ? <p>{copy.target.chosen(activeTarget?.current ? copy.target.current : job.host || activeTarget?.name || '', job.workspace.name)}</p> : <>
        <div className="migration-grid">
          <Field label={copy.target.host}>
            <select aria-label={copy.target.host} value={target.key} onChange={event => { setTargetKey(event.target.value); setFailure(undefined); }}>
              {targets.map(one => <option key={one.key} value={one.key}>{one.label}</option>)}
            </select>
          </Field>
          <Field label={copy.target.workspace} hint={chosenWorkspace?.free !== undefined ? copy.target.free(bytes(chosenWorkspace.free)) : undefined}>
            <select aria-label={copy.target.workspace} value={workspace ?? ''} disabled={!workspaceRows.length} onChange={event => setWorkspace(event.target.value)}>
              {workspaceRows.map(row => <option key={row.path} value={row.path}>{row.name}</option>)}
            </select>
          </Field>
        </div>
        {!bridge && <p className="migration-muted">{copy.target.webOnly}</p>}
        {targetRead?.error && !target.current && <p className="migration-error" role="alert">{copy.target.hostUnreachable(target.name)}</p>}
        {!workspaceRows.length && targetRead && !targetRead.loading && !targetRead.error && <p className="migration-muted">{copy.target.noWorkspace}</p>}
      </>}
      {failureAt('target')}
    </section>

    <section className="migration-card" aria-labelledby="migration-step-source">
      <h2 id="migration-step-source">{copy.steps.source}</h2>
      {!job && <>
        <Field label={copy.source.label}>
          <select aria-label={copy.source.label} value={sourceChoice} onChange={event => chooseSource(event.target.value as SourceChoice)}>
            <option value="" disabled>{copy.source.choose}</option>
            {sourceOptions.map(option => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
          </select>
        </Field>
        {bridge && !target.local && <p className="migration-muted">{copy.source.macLocalRemote}</p>}
        {(sourceChoice === 'this-machine' || sourceChoice === 'other') && <form className="migration-ssh" onSubmit={event => { event.preventDefault(); connect(); }}>
          <Field label={copy.source.address}><input value={ssh.host} autoComplete="off" spellCheck={false}
            onChange={event => setSsh({ ...ssh, host: event.target.value })} /></Field>
          <Field label={copy.source.port}><input value={ssh.port} inputMode="numeric" onChange={event => setSsh({ ...ssh, port: event.target.value })} /></Field>
          <Field label={copy.source.user}><input value={ssh.user} autoComplete="off" spellCheck={false}
            onChange={event => setSsh({ ...ssh, user: event.target.value })} /></Field>
          <Button type="submit" kind="primary" disabled={!sshReady || !workspace || Boolean(busy)}>
            {busy === 'connect' ? copy.source.connecting : copy.source.connect}</Button>
        </form>}
        {sourceChoice.startsWith('saved:') && <div className="migration-row">
          <span className="migration-muted">{copy.source.login}：{copy.source.auto}</span>
          <Button kind="primary" disabled={!workspace || Boolean(busy)} onClick={connect}>{busy === 'connect' ? copy.source.connecting : copy.source.connect}</Button>
        </div>}
        {localMode && <>
          {engines.rows && engines.rows.length > 1 && <Field label={copy.source.engine}>
            <select aria-label={copy.source.engine} value={engine ?? ''} onChange={event => setEngine(event.target.value)}>
              {engines.rows.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
            </select>
          </Field>}
          {engines.error && <p className="migration-error" role="alert">{engines.error}</p>}
          {engine && <ContainerChoice listing={containers} value={container} onChange={setContainer} machine={false} />}
          {container && <PackageChoice listing={packages} value={chosenPackage} onChange={setChosenPackage} />}
          <div className="migration-row"><Button kind="primary" disabled={!chosenPackage || Boolean(busy)} onClick={startLocal}>
            {busy === 'start' ? copy.source.starting : copy.source.start}</Button></div>
        </>}
      </>}
      {job && <p className="migration-muted">{job.source.label}{job.package ? ` · ${job.package.name}` : ''}</p>}
      {job?.status === 'login' && <div className="migration-login">
        {job.hostKey && <label className="migration-check"><input type="checkbox" checked={hostConfirmed}
          onChange={event => setHostConfirmed(event.target.checked)} />
          <span>{copy.source.firstConnect(job.source.host ?? job.source.label, job.hostKey.fingerprint)}<strong>{copy.source.confirmHost}</strong></span></label>}
        <fieldset className="migration-options">
          <legend>{copy.source.login}</legend>
          <label><input type="radio" name="migration-login" checked={loginMethod === 'password'} onChange={() => setLoginMethod('password')} />{copy.source.password}</label>
          <label><input type="radio" name="migration-login" checked={loginMethod === 'installed'} onChange={() => setLoginMethod('installed')} />{copy.source.oneLiner}</label>
        </fieldset>
        {loginMethod === 'password' ? <form className="migration-row" onSubmit={event => { event.preventDefault(); login('password'); }}>
          <Field label={copy.source.passwordField}><input type="password" value={password} autoComplete="off"
            onChange={event => setPassword(event.target.value)} /></Field>
          <Button type="submit" kind="primary" disabled={!password || (Boolean(job.hostKey) && !hostConfirmed) || Boolean(busy)}>{copy.source.signIn}</Button>
        </form> : <div className="migration-oneliner">
          {job.oneLiner && <code>{job.oneLiner}</code>}
          <div className="migration-row">
            <Button size="small" disabled={!job.oneLiner} onClick={() => void copyText(job.oneLiner ?? '').then(() => toast(copy.source.copied),
              () => toast(copy.source.copyFailed, { tone: 'error' }))}>{copy.source.copy}</Button>
            <Button kind="primary" disabled={(Boolean(job.hostKey) && !hostConfirmed) || Boolean(busy)} onClick={() => login('installed')}>{copy.source.executed}</Button>
          </div>
        </div>}
      </div>}
      {job?.status === 'ready' && job.source.kind === 'ssh' && <>
        <p role="status">{copy.source.signedIn(job.source.label)}</p>
        <ContainerChoice listing={containers} value={container} onChange={value => { setContainer(value); setFailure(undefined); }} machine />
        {container !== undefined && <PackageChoice listing={packages} value={chosenPackage} onChange={setChosenPackage} />}
        {container !== undefined && !packages.loading && <div className="migration-manual">
          {!manual.open ? <Button size="small" kind="plain" onClick={() => setManual({ ...manual, open: true })}>{copy.source.manual}</Button>
            : <form className="migration-row" onSubmit={event => { event.preventDefault(); checkManual(); }}>
              <Field label={copy.source.path} error={manual.error}><input value={manual.path} spellCheck={false} autoComplete="off"
                placeholder="/workspace/pf-v02-export-….tar.gz" onChange={event => setManual({ ...manual, path: event.target.value, error: undefined })} /></Field>
              <Button type="submit" disabled={!manual.path.trim() || Boolean(busy)}>{copy.source.check}</Button>
            </form>}
        </div>}
        <div className="migration-row"><Button kind="primary" disabled={!chosenPackage || Boolean(busy)} onClick={startTransfer}>
          {busy === 'start' ? copy.source.starting : copy.source.start}</Button></div>
      </>}
      {failureAt('source')}
    </section>

    <section className="migration-card" aria-labelledby="migration-step-transfer">
      <h2 id="migration-step-transfer">{copy.steps.transfer}</h2>
      {job && (jobStage === 'transfer' || jobStage === 'import') ? <TransferView job={job} /> : <p className="migration-muted">{copy.transfer.idle}</p>}
      {pollError && job && moving(job.status) && <p className="migration-error" role="alert">{pollError}</p>}
      {job && <div className="migration-row">
        {!['importable', 'imported', 'canceled', 'failed'].includes(job.status) &&
          <Button disabled={Boolean(busy)} onClick={cancel}>{busy === 'cancel' ? copy.transfer.canceling : copy.transfer.cancel}</Button>}
        {job.status === 'failed' && <Button kind="primary" disabled={Boolean(busy)} onClick={retry}>{copy.transfer.retry}</Button>}
        {job.status === 'needs-auth' && <Button kind="primary" disabled={Boolean(busy)} onClick={retry}>{copy.transfer.relogin}</Button>}
        {job.status === 'waiting-pump' && bridge && <Button kind="primary" disabled={Boolean(busy)} onClick={resumePump}>{copy.transfer.resume}</Button>}
      </div>}
      {failureAt('transfer')}
    </section>

    <section className="migration-card" aria-labelledby="migration-step-import">
      <h2 id="migration-step-import">{copy.steps.import}</h2>
      {jobStage === 'import' && job ? <>
        <div className="migration-row">
          <Button kind="primary" disabled={Boolean(busy)} onClick={runImport}>{busy === 'import' ? copy.import.running : copy.import.run}</Button>
          {job.import?.sessionId && <>
            <span role="status">{copy.import.opened(activeTarget?.current ? job.host || station : activeTarget?.name ?? job.host, job.import.title)}</span>
            <Button onClick={openConversation}>{copy.import.open}</Button>
          </>}
        </div>
        {session && 'error' in session && <p className="migration-error" role="alert">{copy.import.noHarness}</p>}
      </> : <p className="migration-muted">{copy.import.waiting}</p>}
      {failureAt('import')}
    </section>
  </main>;
}

function TransferView({ job }: { job: JobView }) {
  const progress = job.progress;
  const size = progress?.size || job.package?.size || 0;
  const received = job.status === 'importable' || job.status === 'imported' ? size : progress?.received ?? 0;
  const showBar = size > 0 && job.status !== 'canceled';
  const line = transferLine(job);
  const tone = job.status === 'failed' || job.status === 'needs-auth' ? 'error' : undefined;
  return <div className="migration-transfer">
    <p className={tone ? 'migration-error' : undefined} role={tone ? 'alert' : 'status'}>{line}</p>
    {showBar && <>
      <progress max={size} value={received} aria-label={copy.transfer.progress} />
      <p className="migration-progress-text">
        <span>{percent(received, size)}%</span>
        <span>{bytes(received)} / {bytes(size)}</span>
        {job.status === 'transferring' && progress && progress.rate > 0 && <span>{copy.transfer.rate(bytes(progress.rate))}</span>}
        {job.status === 'transferring' && progress && progress.rate > 0 && progress.eta > 0 && <span>{copy.transfer.eta(duration(progress.eta))}</span>}
      </p>
    </>}
  </div>;
}

function ContainerChoice({ listing, value, onChange, machine }: {
  listing: Listing<MigrationContainer>; value?: string; onChange: (value: string) => void; machine: boolean;
}) {
  if (listing.loading) return <p className="migration-muted" role="status">{copy.source.searching}</p>;
  return <fieldset className="migration-options">
    <legend>{copy.source.container}</legend>
    {listing.error && <p className="migration-error" role="alert">{listing.error}</p>}
    {(listing.rows ?? []).map(row => <label key={row.id}><input type="radio" name="migration-container" checked={value === row.id}
      onChange={() => onChange(row.id)} />{copy.source.containerOption(row.name, row.state === 'running', row.candidate)}</label>)}
    {machine && <label><input type="radio" name="migration-container" checked={value === ''} onChange={() => onChange('')} />{copy.source.machineDir}</label>}
  </fieldset>;
}

function PackageChoice({ listing, value, onChange }: { listing: Listing<MigrationPackage>; value?: string; onChange: (value: string) => void }) {
  if (listing.loading) return <p className="migration-muted" role="status">{copy.source.searching}</p>;
  return <fieldset className="migration-options migration-packages">
    <legend>{copy.source.packages}</legend>
    {listing.error && <p className="migration-error" role="alert">{listing.error}</p>}
    {(listing.rows ?? []).map(row => <label key={row.path} title={row.path}><input type="radio" name="migration-package" checked={value === row.path}
      onChange={() => onChange(row.path)} /><span className="migration-package-name">{fileName(row.path)}</span>
      <small>{bytes(row.size)} · {timeText(row.mtime)}</small></label>)}
  </fieldset>;
}
