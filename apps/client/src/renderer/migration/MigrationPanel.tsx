// The 「数据迁移」 page (design lanes/D29/MIGX-DESIGN/design.md §8; dev.30: opened from a workspace's 「⋯ → 导入」 or
// 添加工作空间's 「从旧环境导入数据」, which fix where the package goes — this host and that workspace, shown above the
// steps): ① the source machine, its login, container (or the machine itself) and package — the export tool goes straight
// into the chosen container or machine, worded per source, its manual download only a fallback (polyforge#319: no export
// step of its own) —, ② the transfer the target host runs, ③ the import conversation. A job belongs to its target host, which keeps it going whatever this page does; the page reads
// it again from every host it reaches (GET /api/migrations) when it shows, and every second while a transfer moves and
// the page is visible. In the Mac app the other hosts are reached through the main process: their jobs in the history,
// opened and acted on there.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MIGRATION_COPY as copy } from '../../shared/migration-copy.ts';
import type { SshTarget } from '../../shared/client-app-bridge.ts';
import { clientApp } from '../client-workstations.ts';
import type { ClientHosts } from '../client-workstations.ts';
import { copyText } from '../clipboard.ts';
import { dateMinute, formatBytes } from '../format.ts';
import { usePoll } from '../poll.ts';
import { Button, Field, toast } from '../ui/index.ts';
import {
  bridgeError, downloadKit, migrationApi, migrationBridge, MigrationError, relayAnswer, relayRequest, sameOriginRequest, settleBridge,
} from './migration-api.ts';
import type {
  ImportResult, MigrationJob, LocalEngine, LocalSourceKind, MacLocalSource, MigrationApi, MigrationContainer, MigrationKit, MigrationPackage,
  MigrationWorkspace, StartedSession,
} from './migration-api.ts';
import {
  duration, failureText, kitFailureText, madeJob, mergeHistory, moving, packageRows, pumpable, removable, sourceAddress, sshLabel, stage, transferLine,
} from './migration-model.ts';
import type { FailureContext, HistoryRead, PackageRow } from './migration-model.ts';
import './migration.css';

/** A host whose jobs the page shows: its own (same origin, the one new jobs go to), or in the Mac app another one through the relay. */
type Target = { key: string; id?: string; name: string; current: boolean; local: boolean; online: boolean; api: MigrationApi };
type HostRead = { jobs?: MigrationJob[]; kit?: MigrationKit | null; workspaces?: MigrationWorkspace[]; imported?: string[]; error?: string; loading: boolean };
type Active = { key: string; job: MigrationJob };
type Step = 'target' | 'source' | 'transfer' | 'import';
type Failure = { step: Step; text: string };
type SourceChoice = '' | 'this-machine' | 'other' | 'mac-local' | `saved:${string}`;
type Listing<T> = { rows?: T[]; error?: string; loading?: boolean };
/** A mac-local job this page started: what pumpLocal needs to go on (the job's own source has no engine). */
type Pump = { jobId: string; engine: LocalSourceKind; container?: string; path: string };
/** The export tool into one container or machine of one search (`key`): where it went, or why it did not. */
type KitInstall = { key: string; installed?: string[]; error?: string };
/**
 * Where the export tool would go, as the page words it: an old container (running or not), another v0.3 host's container
 * (nothing to install: its own 「⋯ → 导出」), the source machine itself as the login user, or this Mac itself.
 */
type KitPlace = { kind: 'container'; name: string; running: boolean } | { kind: 'v03'; name: string }
  | { kind: 'machine'; name: string; user: string } | { kind: 'mac' };

const pollMs = 1_000;
/** A job the page picks up again by itself when it opens: one that moves, waits for the Mac app, for a login or for the import. */
const resumable = (job: MigrationJob) => moving(job.status) || job.status === 'importable' || job.status === 'needs-auth';
const fileName = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path;
const timeText = (at: number) => dateMinute(at < 1e12 ? at * 1000 : at);
const percent = (done: number, total: number) => total > 0 ? Math.min(100, Math.floor(done / total * 100)) : 0;
const ended = (status: MigrationJob['status']) => status === 'importable' || status === 'imported' || status === 'canceled';
/**
 * A refusal after which the job is not what the page shows (MIGX-SVC handoff U3, U10): after the login the source refused
 * the job's key (409 auth-failed: the host moved it to needs-auth; a login's own 401 leaves it as it was), the job moved
 * on (state), or no answer came while the host may have acted (status 0).
 */
const stale = (error: unknown) => error instanceof MigrationError
  && ((error.code === 'auth-failed' && error.status === 409) || error.code === 'state' || error.status === 0);
/** Who a refusal about a job's source names: its target host, and the source machine it logs in to. */
const about = (name: string, one?: MigrationJob): FailureContext => ({ name, address: one?.source.host, port: one?.source.port });

export type MigrationPanelProps = {
  /** The Mac app's hosts; undefined in a browser, where the target is this host only. */
  hosts?: ClientHosts;
  /** This host's name as the page shows it. */
  station: string;
  /** This host is the Mac's own (Kiri): there is no machine of its own to log in to. */
  localStation: boolean;
  /** This host's address: 「本主机所在的机器」 logs in to its hostname. */
  origin: string;
  /** This host's workspaces (the sidebar's, the disabled ones left out). */
  workspaces: readonly MigrationWorkspace[];
  /** Where this host's workspaces live on its machine; set on a Linux install only (「本主机所在的机器」). */
  hostRoot: string | null;
  /** The workspace the packages go to: the tab's (its 「⋯ → 导入」, or a workspace just added to import into). */
  workspace: string;
  /** The page is shown: it reads and polls only then. */
  visible: boolean;
  /** Why the panel cannot work now (no login). */
  blocked?: string;
  /** 「打开对话」 of a job on this host. */
  onOpenSession(session: StartedSession): void;
};

export function MigrationPanel({ hosts, station, localStation, origin, workspaces: ownWorkspaces, hostRoot, workspace, visible, blocked, onOpenSession }: MigrationPanelProps) {
  const [bridge] = useState(migrationBridge);
  const rows = bridge ? hosts?.rows : undefined;
  const ownId = hosts?.current?.id;
  const targets = useMemo<Target[]>(() => {
    const own: Target = { key: 'self', id: ownId, name: station, current: true, local: localStation, online: true, api: migrationApi(sameOriginRequest) };
    if (!bridge || !rows) return [own];
    return [own, ...rows.filter(row => !row.current).map(row => ({
      key: row.id, id: row.id, name: row.name, current: false, local: row.local,
      online: row.status === 'online', api: migrationApi(relayRequest(bridge, row.id, row.name)),
    }))];
  }, [bridge, rows, ownId, station, localStation]);
  const byKey = (key: string | undefined) => targets.find(target => target.key === key);

  /** New jobs go to this host: the entry fixed it (design §1.1's other targets are no longer chosen). */
  const target = targets[0];
  const [reads, setReads] = useState<Record<string, HostRead>>({});
  const [free, setFree] = useState<{ key: string; path: string; bytes: number }>();
  /** 「下载导出工具，手动装」: being fetched, or where it went and its sha256. */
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
  /** The chosen container's id; '' the machine's own directories (this Mac's, for 本机 Docker). */
  const [container, setContainer] = useState<string>();
  const [packages, setPackages] = useState<Listing<MigrationPackage>>({});
  const [chosenPackage, setChosenPackage] = useState<string>();
  const [showTests, setShowTests] = useState(false);
  const [manual, setManual] = useState<{ open: boolean; path: string; error?: string }>({ open: false, path: '' });
  // 本机 Docker 里的旧容器 (Mac app): the engine its containers run on, and the pump this page started.
  const [engines, setEngines] = useState<Listing<LocalEngine>>({});
  const [engine, setEngine] = useState<LocalEngine['id']>();
  const [pump, setPump] = useState<Pump>();
  const [kitInstall, setKitInstall] = useState<KitInstall>();
  /** Bumped by 「重新查找」: the chosen container's packages are searched again (an export ran there meanwhile). */
  const [searchSerial, setSearchSerial] = useState(0);
  const [session, setSession] = useState<ImportResult['session']>();
  const [pollError, setPollError] = useState<string>();
  const resumed = useRef(false);
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);

  const activeTarget = active ? byKey(active.key) : undefined;
  const job = active?.job;
  const jobStage = job ? stage(job) : undefined;
  const take = (key: string, next: MigrationJob) => { if (live.current) setActive({ key, job: next }); };
  /** Reads a job again after a refusal that may have moved it on; the page may have gone on to another job meanwhile. */
  const reread = (at: Target, id: string) => at.api.get(id).then(next => {
    if (live.current) setActive(current => current?.key === at.key && current.job.id === id ? { key: at.key, job: next } : current);
  }, () => undefined);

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

  const entry = workspace;
  /**
   * Reads every host the page reaches (offline ones are not asked) and, the first time, picks up this host's job into the
   * tab's workspace still under way (after a reload too); any other stays in the history.
   */
  const readAll = useCallback(async () => {
    const asked = targets.filter(one => one.online || one.current);
    const found = await Promise.all(asked.map(async one => ({ one, jobs: await readHost(one) })));
    if (resumed.current || !live.current) return;
    resumed.current = true;
    const candidates = found.flatMap(({ one, jobs }) => one.current ? (jobs ?? []).filter(row => resumable(row) && row.workspace.path === entry)
      .map(row => ({ key: one.key, job: row })) : []).sort((a, b) => b.job.createdAt - a.job.createdAt);
    if (candidates[0]) setActive(current => current ?? candidates[0]);
  }, [targets, readHost, entry]);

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

  const targetRead = reads[target.key];
  const workspaceRows: readonly MigrationWorkspace[] = targetRead?.workspaces ?? ownWorkspaces;
  /** The entry's workspace while the host still takes packages into it; none: the page says where to open it from. */
  const chosenWorkspace = workspaceRows.find(row => row.path === workspace) ?? ownWorkspaces.find(row => row.path === workspace);

  // 迁到: the entry's workspace's free bytes, as its host says (GET /api/migrations?workspace=).
  useEffect(() => {
    if (!visible || blocked || !chosenWorkspace || job) return;
    let current = true;
    const { key, api } = target;
    const path = chosenWorkspace.path;
    api.list(path).then(read => { if (current && typeof read.free === 'number') setFree({ key, path, bytes: read.free }); }, () => undefined);
    return () => { current = false; };
  }, [visible, blocked, target.key, chosenWorkspace?.path, Boolean(job)]); // eslint-disable-line react-hooks/exhaustive-deps
  const freeBytes = free && free.key === target.key && free.path === chosenWorkspace?.path ? free.bytes : undefined;
  /** The entry's workspace lost its directory (polyforge#319 e): said at 迁到 with the fix; nothing is connected or started until it is back. */
  const dirMissing = !job && Boolean(chosenWorkspace?.missing);

  // The sources this target can take.
  const savedSources = (rows ?? []).filter(row => !row.local && saved[row.id]);
  const ownSaved = Boolean(ownId && saved[ownId]);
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
    setContainers({});
    setContainer(undefined);
    setPackages({});
    setChosenPackage(undefined);
    setManual({ open: false, path: '' });
    if (value === 'this-machine') {
      let host = '';
      try { host = sourceAddress(new URL(origin).hostname); } catch { /* the field stays empty */ }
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
    setShowTests(false);
    setManual({ open: false, path: '' });
    setSession(undefined);
    setPollError(undefined);
    setSourceChoice('');
  }

  /** One action at a time; a refusal shows at its step (one about the workspace — no space, gone, disabled — at 迁到). */
  async function run(name: string, step: Step, action: () => Promise<void>, at: Target = activeTarget ?? target) {
    if (busy) return;
    setBusy(name);
    setFailure(undefined);
    try { await action(); }
    catch (error) {
      if (!live.current) return;
      const where = error instanceof MigrationError && (error.code === 'no-space' || error.code?.startsWith('workspace-')) ? 'target' : step;
      const source = job?.source ?? (sourceChoice === 'other' || sourceChoice === 'this-machine' ? { host: sourceAddress(ssh.host), port: Number(ssh.port) } : {});
      setFailure({ step: where, text: failureText(error, { name: at.name, address: source.host, port: source.port }) });
      if (job && activeTarget?.key === at.key && stale(error)) void reread(at, job.id);
    } finally { if (live.current) setBusy(undefined); }
  }

  // ③ Connecting: an SSH source gets a job waiting for its login; a saved host logs in through the Mac app.
  function connect() {
    const workspace = chosenWorkspace?.path;
    if (!workspace || dirMissing) return;
    const at = target;
    if (sourceChoice.startsWith('saved:')) {
      const source = sourceChoice.slice('saved:'.length);
      const id = at.current ? ownId : at.id;
      void run('connect', 'source', async () => {
        if (!bridge || !id) throw new MigrationError(0, copy.failure.network);
        const result = await settleBridge(() => bridge.connectSaved({ target: id, source, workspace }));
        if (result.ok) return take(at.key, result.job as MigrationJob);
        // A job made before a later step failed: shown, to cancel or retry.
        if (result.jobId) await at.api.get(result.jobId).then(made => take(at.key, made), () => undefined);
        throw bridgeError(result, at.name);
      }, at);
      return;
    }
    const host = sourceAddress(ssh.host);
    const user = ssh.user.trim();
    const port = Number(ssh.port);
    if (!host || !user || !Number.isInteger(port) || port < 1 || port > 65535) return;
    void run('connect', 'source', async () => {
      const created = await at.api.create({ workspace, source: { kind: 'ssh', host, port, user, label: sshLabel(user, host) } });
      setHostConfirmed(false);
      setLoginMethod('password');
      take(at.key, created);
    }, at);
  }

  function login(method: 'password' | 'installed') {
    if (!job || !activeTarget) return;
    const { api, key } = activeTarget;
    const id = job.id;
    const secret = password;
    void run('login', 'source', async () => {
      try {
        take(key, await api.login(id, method === 'password' ? { method, password: secret, confirmHostKey: true } : { method, confirmHostKey: true }));
      } finally {
        // The password is used once and kept nowhere.
        if (live.current) setPassword('');
      }
    });
  }

  // ③ After the login: the containers, then the packages of the chosen one. A job logged in again after a lost key
  // keeps its container and package (the transfer goes on from the bytes it has).
  const readyId = job?.status === 'ready' && job.source.kind === 'ssh' ? job.id : undefined;
  useEffect(() => {
    if (!readyId || !activeTarget || !job) return;
    let current = true;
    const kept = job.source;
    setContainers({ loading: true });
    setFailure(undefined);
    setManual({ open: false, path: '' });
    activeTarget.api.containers(readyId).then(rows => {
      if (!current) return;
      setContainers({ rows });
      const running = rows.filter(row => row.state === 'running');
      const keptRow = kept.path ? rows.find(row => row.id === kept.container) : undefined;
      setContainer(kept.path && !kept.container ? '' : (keptRow ?? running.find(row => row.candidate) ?? running[0] ?? rows[0])?.id ?? '');
    }, error => {
      if (!current) return;
      setContainers({ rows: [], error: failureText(error, about(activeTarget.name, job)) });
      setContainer('');
      if (stale(error)) void reread(activeTarget, readyId);
    });
    return () => { current = false; };
  }, [readyId, activeTarget?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  // A job that leaves 'ready' (its start, a refused key) drops the container it was choosing: after the next login the
  // containers are listed again before any package search.
  useEffect(() => {
    if (!readyId && !(!job && sourceChoice === 'mac-local')) { setContainers({}); setContainer(undefined); }
  }, [readyId]); // eslint-disable-line react-hooks/exhaustive-deps

  const localMode = !job && sourceChoice === 'mac-local';
  /** The packages of the chosen container (or a typed path): the target host's search, or the Mac app's for 本机 Docker. */
  const findPackages = (path?: string): Promise<MigrationPackage[]> => {
    if (localMode) {
      if (!bridge || !engine) return Promise.resolve([]);
      const input = container ? { engine, container, ...(path ? { path } : {}) } : { engine: 'mac' as const, path };
      return settleBridge(() => bridge.localPackages(input)).then(result => {
        if (!result.ok) throw bridgeError(result, station);
        return result.packages;
      });
    }
    if (!job || !activeTarget) return Promise.resolve([]);
    return activeTarget.api.packages(job.id, container || undefined, path);
  };
  const searchKey = readyId ?? (localMode && engine ? `local:${engine}` : undefined);
  useEffect(() => {
    if (!searchKey || container === undefined) return;
    let current = true;
    setChosenPackage(undefined);
    setManual(value => ({ ...value, error: undefined }));
    // This Mac's own files are a typed path only (no search of its home: that asks for the system's file permission).
    if (localMode && container === '') {
      setPackages({ rows: [] });
      setManual(value => ({ ...value, open: true }));
      return;
    }
    setPackages({ loading: true });
    const kept = job?.source.path;
    findPackages().then(rows => {
      if (!current) return;
      setPackages(rows.length ? { rows } : { rows, error: copy.source.notFound });
      // Nothing is chosen for the owner: only the path a job kept (a login again after a lost key) stays.
      setChosenPackage(rows.some(row => row.path === kept) ? kept : undefined);
      if (!rows.length) setManual(value => ({ ...value, open: true }));
    }, error => {
      if (!current) return;
      setPackages({ rows: [], error: failureText(error, about(activeTarget?.name ?? station, job)) });
      setManual(value => ({ ...value, open: true }));
      if (job && activeTarget && stale(error)) void reread(activeTarget, job.id);
    });
    return () => { current = false; };
  }, [searchKey, container, searchSerial]); // eslint-disable-line react-hooks/exhaustive-deps

  function checkManual() {
    const path = manual.path.trim();
    if (!path) return;
    void run('manual', 'source', async () => {
      try {
        const [found] = await findPackages(path);
        if (!found) throw new MigrationError(422, copy.source.notPackage, 'not-package');
        setPackages(current => ({ rows: [...(current.rows ?? []).filter(row => row.path !== found.path), found] }));
        setChosenPackage(found.path);
        setManual(value => ({ ...value, error: undefined }));
      } catch (error) {
        setManual(value => ({ ...value, error: failureText(error, about(activeTarget?.name ?? station, job)) }));
        if (job && activeTarget && stale(error)) void reread(activeTarget, job.id);
      }
    });
  }

  // ① The export tool, from the target host's kit, into what was chosen: an old container — through the target host's
  // ssh to the source (any SSH source with docker), or for 本机 Docker by the Mac app —, the source machine itself as the
  // login user (a bare-metal pf), or this Mac itself by the Mac app; another v0.3 host takes none (its own 「⋯ → 导出」).
  // A Mac app of dev.29 has no installKit: then neither 本机 Docker nor a host reached through its relay (which refuses the
  // route) offers it. Where it cannot go, or did not, the kit's manual download is the fallback.
  const appInstalls = typeof bridge?.installKit === 'function';
  const chosenContainer = container ? containers.rows?.find(row => row.id === container) : undefined;
  const installKey = searchKey && container !== undefined ? `${searchKey}:${container}` : undefined;
  const kitHost = localMode ? target : activeTarget;
  const hostKit = kitHost ? reads[kitHost.key]?.kit : undefined;
  const kitPlace: KitPlace | undefined = !installKey ? undefined
    : chosenContainer ? chosenContainer.host ? { kind: 'v03', name: chosenContainer.name || chosenContainer.id.slice(0, 12) }
      : { kind: 'container', name: chosenContainer.name || chosenContainer.id.slice(0, 12), running: chosenContainer.state === 'running' }
    : container !== '' ? undefined
    : localMode ? { kind: 'mac' }
    : job?.source.kind === 'ssh' ? { kind: 'machine', name: job.source.label, user: job.source.user ?? '' } : undefined;
  const kitOffered = Boolean(kitPlace && kitPlace.kind !== 'v03' && kitHost && hostKit !== null
    && (localMode ? appInstalls && Boolean(engine) : readyId && (kitHost.current || appInstalls)));
  /** The manual download: this host's kit in a browser, any host's through the Mac app. */
  const kitDownloads = Boolean(kitHost && hostKit && (bridge || kitHost.current));
  const kitState = kitInstall?.key === installKey ? kitInstall : undefined;

  function installKit() {
    if (busy || !kitOffered || !kitPlace || kitPlace.kind === 'v03' || !installKey || !kitHost) return;
    const key = installKey;
    const at = kitHost;
    const one = job;
    const id = kitPlace.kind === 'container' ? container : undefined;
    setBusy('kit');
    setKitInstall({ key });
    void (async () => {
      try {
        let installed: string[];
        if (localMode) {
          if (!bridge || !engine) throw new MigrationError(0, copy.failure.network);
          const result = await settleBridge(() => bridge.installKit(id ? { engine, container: id } : { engine: 'mac' }));
          if (!result.ok) {
            // This Mac itself: a Mac app of dev.30–dev.31 takes a container only; the script's own reason on this Mac.
            if (!id && result.code === 'refused') throw new MigrationError(0, copy.kit.appOld, 'refused');
            if (!id && result.code === 'install-failed') throw new MigrationError(0, copy.kit.cannotMac(result.detail ?? ''), 'install-failed');
            throw bridgeError(result, at.name);
          }
          installed = result.installed;
        } else {
          if (!one) throw new MigrationError(0, copy.failure.state, 'state');
          installed = await at.api.installKit(one.id, id);
        }
        if (live.current) setKitInstall({ key, installed });
      } catch (error) {
        if (!live.current) return;
        setKitInstall({ key, error: kitFailureText(error, about(at.name, one), !id) });
        if (one && !localMode && stale(error)) void reread(at, one.id);
      } finally { if (live.current) setBusy(undefined); }
    })();
  }

  /** 「下载导出工具，手动装」: the Mac app saves the kit host's itself, a browser downloads this host's. */
  function saveKit() {
    const at = kitHost;
    if (!at) return;
    void run('kit-save', 'source', async () => {
      setKit({ busy: true });
      try {
        if (bridge) {
          const id = at.current ? ownId : at.id;
          if (!id) throw new MigrationError(0, copy.failure.network);
          const result = await settleBridge(() => bridge.saveKit(id));
          if (!result.ok) {
            if (result.code === 'cancelled') return setKit({});
            throw bridgeError(result, at.name);
          }
          setKit({ file: result.file, sha256: result.sha256, saved: true });
        } else {
          const downloaded = await downloadKit();
          setKit({ file: downloaded.file, sha256: downloaded.sha256 || hostKit?.sha256, saved: false });
        }
      } catch (error) {
        setKit({});
        throw error;
      }
    }, at);
  }

  const kitBlock = kitPlace && hostKit !== null && (kitOffered || kitDownloads || kitPlace.kind === 'v03')
    ? <KitInstallRow place={kitPlace} state={kitState} offered={kitOffered} downloads={kitDownloads} download={kit}
      busy={Boolean(busy)} installing={busy === 'kit'} onInstall={installKit} onDownload={saveKit}
      onResearch={() => setSearchSerial(value => value + 1)} /> : null;
  /** The target host has no export kit: said once in ①, before a login and with the containers (not over the login's own refusals). */
  const kitMissing = (kitHost ? hostKit : targetRead?.kit) === null && (!job || Boolean(readyId));

  function startTransfer() {
    if (!job || !activeTarget || !chosenPackage) return;
    const { api, key } = activeTarget;
    void run('start', 'source', async () => take(key, await api.start(job.id, { ...(container ? { container } : {}), path: chosenPackage })));
  }

  // 本机 Docker 里的旧容器: the Mac app lists engines, containers and packages, and pumps the bytes itself.
  async function loadEngines() {
    if (!bridge) return;
    setEngines({ loading: true });
    const result = await settleBridge(() => bridge.localEngines());
    if (!live.current) return;
    if (!result.ok) return setEngines({ rows: [], error: failureText(bridgeError(result, station), { name: station }) });
    setEngines(result.engines.length ? { rows: result.engines } : { rows: [], error: copy.source.noEngine });
    setEngine(result.engines[0]?.id);
  }
  useEffect(() => {
    if (!localMode || !bridge || !engine) return;
    let current = true;
    setContainers({ loading: true });
    setContainer(undefined);
    void settleBridge(() => bridge.localContainers(engine)).then(result => {
      if (!current) return;
      if (!result.ok) {
        setContainers({ rows: [], error: failureText(bridgeError(result, station), { name: station }) });
        setContainer('');
        return;
      }
      const rows = result.containers;
      setContainers({ rows });
      setContainer((rows.find(row => row.state === 'running' && row.candidate) ?? rows.find(row => row.state === 'running') ?? rows[0])?.id ?? '');
    });
    return () => { current = false; };
  }, [localMode, engine]); // eslint-disable-line react-hooks/exhaustive-deps

  function startLocal() {
    const found = packages.rows?.find(row => row.path === chosenPackage);
    // The host checks the bytes against the package's .sha256 (MIGX-SVC handoff U4): one without it cannot go.
    const workspace = chosenWorkspace?.path;
    if (!bridge || !engine || container === undefined || !found?.sha256 || !workspace) return;
    const at = target;
    const source: LocalSourceKind = container ? engine : 'mac';
    const input: { workspace: string; source: MacLocalSource } = { workspace, source: { kind: 'mac-local', engine: source,
      ...(container ? { container } : {}), path: found.path, size: found.size, sha256: found.sha256 } };
    void run('start', 'source', async () => {
      let created: MigrationJob;
      try { created = await at.api.create(input); }
      catch (error) {
        // No answer (the host hashing a package already in place outlasts the main process's wait): the job it made goes on.
        const made = error instanceof MigrationError && error.status === 0
          ? await at.api.list().then(read => madeJob(read.jobs, input), () => undefined) : undefined;
        if (!made) throw error;
        created = made;
      }
      take(at.key, created);
      // A package the host already holds is importable at once: nothing to move (U5).
      if (!pumpable(created.status)) return;
      const started: Pump = { jobId: created.id, engine: source, ...(container ? { container } : {}), path: found.path };
      setPump(started);
      const pumped = await settleBridge(() => bridge.pumpLocal(started));
      if (!pumped.ok) throw bridgeError(pumped, at.name);
    }, at);
  }

  /**
   * What pumpLocal needs for a mac-local job: the pump this page started, else (the app quit since) the engine that runs
   * the job's container, or this Mac's own files when it has none (design §6 「继续」).
   */
  async function pumpOf(one: MigrationJob): Promise<Pump> {
    if (pump?.jobId === one.id) return pump;
    const { container: id, path } = one.source;
    if (!bridge || !path) throw new MigrationError(0, copy.failure.state, 'state');
    if (!id) return { jobId: one.id, engine: 'mac', path };
    const listed = await settleBridge(() => bridge.localEngines());
    if (!listed.ok) throw bridgeError(listed, station);
    if (!listed.engines.length) throw new MigrationError(0, copy.source.noEngine, 'engine-missing');
    for (const { id: engineId } of listed.engines) {
      const found = await settleBridge(() => bridge.localContainers(engineId));
      if (found.ok && found.containers.some(row => row.id === id)) return { jobId: one.id, engine: engineId, container: id, path };
    }
    throw new MigrationError(0, copy.failure.containerMissing, 'container-missing');
  }

  function resumePump() {
    if (!bridge || !job || !activeTarget) return;
    const one = job;
    void run('resume', 'transfer', async () => {
      const started = await pumpOf(one);
      setPump(started);
      const pumped = await settleBridge(() => bridge.pumpLocal(started));
      if (!pumped.ok) throw bridgeError(pumped, activeTarget.name);
    });
  }

  // ④ While a transfer moves and the page shows: its job every second.
  const pollKey = job && activeTarget && visible && moving(job.status) ? `${activeTarget.key}:${job.id}` : undefined;
  usePoll(async signal => {
    if (!activeTarget || !job) return;
    const { api, key, name } = activeTarget;
    try {
      const next = await api.get(job.id);
      if (!signal.aborted) { setPollError(undefined); take(key, next); }
    } catch (error) {
      if (!signal.aborted) setPollError(copy.transfer.pollFailed(failureText(error, { name })));
    }
  }, pollKey ? pollMs : undefined, [pollKey], false);

  function cancel() {
    if (!job || !activeTarget) return;
    const { api, key, name } = activeTarget;
    const id = job.id;
    void run('cancel', 'transfer', async () => {
      // The Mac app stops its pump before this Mac's host drops the part file, and forwards the cancel itself.
      if (job.source.kind === 'mac-local' && bridge && activeTarget.local) {
        const body = relayAnswer(await settleBridge(() => bridge.cancelLocal(id)), name);
        take(key, body.job as MigrationJob);
      } else take(key, await api.cancel(id));
    });
  }

  function retry() {
    if (!job || !activeTarget) return;
    const { api, key } = activeTarget;
    void run('retry', 'transfer', async () => {
      const next = await api.retry(job.id);
      if (next.status === 'login') { setHostConfirmed(false); setPassword(''); setLoginMethod('password'); }
      take(key, next);
      // A mac-local job starts again from 0 on the host, but its bytes come from this Mac's app only (MIGX-SVC handoff U6).
      if (next.source.kind === 'mac-local' && bridge && activeTarget.local && pumpable(next.status)) {
        const started = await pumpOf(next);
        setPump(started);
        const pumped = await settleBridge(() => bridge.pumpLocal(started));
        if (!pumped.ok) throw bridgeError(pumped, activeTarget.name);
      }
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
      onOpenSession({ id: imported.sessionId, title: imported.title ?? job.package?.name ?? '', harness, cwd: job.workspace.path });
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
  const noHarness = Boolean(job?.import && !job.import.sessionId) || Boolean(session && 'error' in session);
  const localNoSha = localMode && Boolean(chosenPackage) && !packages.rows?.find(row => row.path === chosenPackage)?.sha256;
  /** What the host the package goes to imported already: marked in the list. */
  const importedHere = reads[(localMode ? target : activeTarget ?? target).key]?.imported ?? [];
  const tests = { shown: showTests, onToggle: () => setShowTests(value => !value) };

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
        {(job || sourceChoice) && <Button size="small" onClick={startOver}>{copy.restart}</Button>}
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
          <small>{copy.history.row(host.current ? row.host || host.name : host.name, row.workspace.name)} · {timeText(row.createdAt)} · {row.source.label}</small></span>
        <span className="migration-status" data-status={row.status}>{copy.status[row.status] ?? row.status}</span>
        <Button size="small" onClick={() => { startOver(); setActive({ key: host.key, job: row }); setHistoryOpen(false); }}>{copy.history.view}</Button>
        {removable(row.status) && <Button size="small" kind="plain" onClick={() => void removeJob(host.key, row.id)}>{copy.history.remove}</Button>}
      </li>)}</ul> : <p className="migration-muted">{Object.values(reads).some(read => read.loading) ? copy.history.reading : copy.history.empty}</p>}
    </section>}

    <section className="migration-card migration-target" aria-labelledby="migration-step-target">
      <h2 id="migration-step-target">{copy.steps.target}</h2>
      {job ? <p>{copy.target.chosen(activeTarget?.current ? copy.target.current : activeTarget?.name ?? job.host, job.workspace.name)}</p>
        : chosenWorkspace ? <p>{copy.target.chosen(copy.target.current, chosenWorkspace.name)}
          {freeBytes !== undefined && !dirMissing && <small className="migration-muted"> · {copy.target.free(formatBytes(freeBytes))}</small>}</p>
        : <p className="migration-muted" role="status">{workspaceRows.length ? copy.target.pick : copy.target.noWorkspace}</p>}
      {dirMissing && chosenWorkspace && failure?.step !== 'target'
        && <p className="migration-error" role="alert">{copy.target.missingDir(chosenWorkspace.name, chosenWorkspace.path)}</p>}
      {failureAt('target')}
    </section>

    <section className="migration-card" aria-labelledby="migration-step-source">
      <h2 id="migration-step-source">{copy.steps.source}</h2>
      {kitMissing && <p className="migration-error" role="alert">{copy.kit.missing}</p>}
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
          <Button type="submit" kind="primary" disabled={!sshReady || !chosenWorkspace || dirMissing || Boolean(busy)}>
            {busy === 'connect' ? copy.source.connecting : copy.source.connect}</Button>
        </form>}
        {sourceChoice.startsWith('saved:') && <div className="migration-row">
          <span className="migration-muted">{copy.source.login}：{copy.source.auto}</span>
          <Button kind="primary" disabled={!chosenWorkspace || dirMissing || Boolean(busy)} onClick={connect}>{busy === 'connect' ? copy.source.connecting : copy.source.connect}</Button>
        </div>}
        {localMode && <>
          {engines.loading && <p className="migration-muted" role="status">{copy.source.searching}</p>}
          {engines.rows && engines.rows.length > 1 && <Field label={copy.source.engine}>
            <select aria-label={copy.source.engine} value={engine ?? ''} onChange={event => setEngine(event.target.value as LocalEngine['id'])}>
              {engines.rows.map(row => <option key={row.id} value={row.id}>{copy.source.engines[row.id] ?? row.id}</option>)}
            </select>
          </Field>}
          {engines.error && <p className="migration-error" role="alert">{engines.error}</p>}
          {engine && <ContainerChoice listing={containers} value={container} onChange={setContainer} machine={copy.source.macDir} />}
          {kitBlock}
          {container !== undefined && <PackageChoice listing={packages} value={chosenPackage} onChange={setChosenPackage} imported={importedHere} tests={tests}
            note={localNoSha ? copy.source.noSha : undefined} />}
          {container !== undefined && !packages.loading && <ManualPath manual={manual} busy={Boolean(busy)} onChange={setManual} onCheck={checkManual} />}
          <div className="migration-row"><Button kind="primary" disabled={!chosenPackage || localNoSha || dirMissing || Boolean(busy)} onClick={startLocal}>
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
        <ContainerChoice listing={containers} value={container} onChange={value => { setContainer(value); setFailure(undefined); }} machine={copy.source.machineDir} />
        {kitBlock}
        {container !== undefined && <PackageChoice listing={packages} value={chosenPackage} onChange={setChosenPackage} imported={importedHere} tests={tests} />}
        {container !== undefined && !packages.loading && <ManualPath manual={manual} busy={Boolean(busy)} onChange={setManual} onCheck={checkManual} />}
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
        {!ended(job.status) && <Button disabled={Boolean(busy)} onClick={cancel}>{busy === 'cancel' ? copy.transfer.canceling : copy.transfer.cancel}</Button>}
        {job.status === 'failed' && <Button kind="primary" disabled={Boolean(busy)} onClick={retry}>{copy.transfer.retry}</Button>}
        {job.status === 'needs-auth' && <Button kind="primary" disabled={Boolean(busy)} onClick={retry}>{copy.transfer.relogin}</Button>}
        {job.status === 'waiting-pump' && bridge && job.source.kind === 'mac-local' && activeTarget?.local &&
          <Button kind="primary" disabled={Boolean(busy)} onClick={resumePump}>{copy.transfer.resume}</Button>}
      </div>}
      {failureAt('transfer')}
    </section>

    <section className="migration-card" aria-labelledby="migration-step-import">
      <h2 id="migration-step-import">{copy.steps.import}</h2>
      {jobStage === 'import' && job ? <>
        <div className="migration-row">
          <Button kind="primary" disabled={Boolean(busy)} onClick={runImport}>{busy === 'import' ? copy.import.running : copy.import.run}</Button>
          {job.import?.sessionId && <>
            <span role="status">{copy.import.opened(activeTarget?.current ? job.host || station : activeTarget?.name ?? job.host,
              job.import.title ?? '')}</span>
            <Button onClick={openConversation}>{copy.import.open}</Button>
          </>}
        </div>
        {noHarness && <p className="migration-error" role="alert">{copy.import.noHarness}</p>}
      </> : <p className="migration-muted">{copy.import.waiting}</p>}
      {failureAt('import')}
    </section>
  </main>;
}

function TransferView({ job }: { job: MigrationJob }) {
  const progress = job.progress;
  const size = progress?.size || job.package?.size || 0;
  const received = job.status === 'importable' || job.status === 'imported' ? size : progress?.received ?? 0;
  const showBar = size > 0 && job.status !== 'canceled';
  const tone = job.status === 'failed' || job.status === 'needs-auth' ? 'error' : undefined;
  const flowing = job.status === 'transferring' && progress && progress.rate > 0;
  return <div className="migration-transfer">
    <p className={tone ? 'migration-error' : undefined} role={tone ? 'alert' : 'status'}>{transferLine(job)}</p>
    {showBar && <>
      <progress max={size} value={received} aria-label={copy.transfer.progress} />
      <p className="migration-progress-text">
        <span>{percent(received, size)}%</span>
        <span>{formatBytes(received)} / {formatBytes(size)}</span>
        {flowing && <span>{copy.transfer.rate(formatBytes(progress.rate))}</span>}
        {flowing && progress.eta ? <span>{copy.transfer.eta(duration(progress.eta))}</span> : null}
      </p>
    </>}
  </div>;
}

/** The containers to look in, and the machine's own directories (`machine`, its label). */
function ContainerChoice({ listing, value, onChange, machine }: {
  listing: Listing<MigrationContainer>; value?: string; onChange: (value: string) => void; machine: string;
}) {
  if (listing.loading) return <p className="migration-muted" role="status">{copy.source.searching}</p>;
  return <fieldset className="migration-options">
    <legend>{copy.source.container}</legend>
    {listing.error && <p className="migration-error" role="alert">{listing.error}</p>}
    {(listing.rows ?? []).map(row => <label key={row.id}><input type="radio" name="migration-container" checked={value === row.id}
      onChange={() => onChange(row.id)} />{copy.source.containerOption(row.name, row.state === 'running', row.candidate)}</label>)}
    <label><input type="radio" name="migration-container" checked={value === ''} onChange={() => onChange('')} />{machine}</label>
  </fieldset>;
}

/**
 * The export tool under the chosen container or machine: the install button worded for it (a stopped container cannot
 * take it), then where the kit went, what to do there next and how long the package stays, with 「重新查找」 (not for
 * this Mac's own files: a typed path, the field below); or why it
 * did not (the button stays: pressing it again is the retry). The manual download shows where the install is not
 * offered, cannot go, or failed. Another v0.3 host's container: only where its export starts.
 */
function KitInstallRow({ place, state, offered, downloads, download, busy, installing, onInstall, onDownload, onResearch }: {
  place: KitPlace; state?: KitInstall; offered: boolean; downloads: boolean; download: { busy?: boolean; file?: string; sha256?: string; saved?: boolean };
  busy: boolean; installing: boolean; onInstall: () => void; onDownload: () => void; onResearch: () => void;
}) {
  if (place.kind === 'v03') return <div className="migration-kit-install"><p className="migration-muted">{copy.kit.v03(place.name)}{copy.kit.keep}</p></div>;
  const stopped = place.kind === 'container' && !place.running;
  const label = place.kind === 'container' ? copy.kit.install : place.kind === 'machine' ? copy.kit.installMachine : copy.kit.installMac;
  const hint = place.kind === 'container' ? place.running ? copy.kit.hint : copy.kit.stopped
    : place.kind === 'machine' ? copy.kit.hintMachine(place.user) : copy.kit.hintMac;
  const name = place.kind === 'mac' ? copy.kit.thisMac : place.name;
  const manual = downloads && (!offered || stopped || Boolean(state?.error) || Boolean(download.file));
  return <div className="migration-kit-install">
    {offered && <div className="migration-row">
      <Button size="small" disabled={stopped || busy} onClick={onInstall}>{installing ? copy.kit.installing : label}</Button>
      <small className="migration-muted">{hint}</small>
    </div>}
    {state?.installed && <div className="migration-row">
      <p className="migration-kit" role="status">{copy.kit.installed(name, state.installed.join('、'))}
        {place.kind === 'container' ? copy.kit.nextContainer : place.kind === 'machine' ? copy.kit.nextMachine : copy.kit.nextMac}{copy.kit.keep}</p>
      {/* This Mac's own files are a typed path only: nothing to search again there. */}
      {place.kind !== 'mac' && <Button size="small" disabled={busy} onClick={onResearch}>{copy.kit.research}</Button>}
    </div>}
    {state?.error && <p className="migration-error" role="alert">{state.error}</p>}
    {manual && <div className="migration-row">
      <Button size="small" kind="plain" disabled={busy} onClick={onDownload}>{download.busy ? copy.kit.downloading : copy.kit.manual}</Button>
      {download.file && <small className="migration-kit" role="status">
        {download.saved ? copy.kit.saved(download.file, download.sha256 ?? '') : copy.kit.downloaded(download.file, download.sha256 ?? '')}</small>}
    </div>}
  </div>;
}

/**
 * The packages found, one row per sha256 with every place in its tooltip, where each was exported, those this host
 * imported marked; a test run's packages folded under one line until shown. Nothing is chosen until the owner picks.
 * `note`: what stops the chosen one.
 */
function PackageChoice({ listing, value, onChange, note, imported, tests }: {
  listing: Listing<MigrationPackage>; value?: string; onChange: (value: string) => void; note?: string; imported: readonly string[];
  tests: { shown: boolean; onToggle: () => void };
}) {
  if (listing.loading) return <p className="migration-muted" role="status">{copy.source.searching}</p>;
  if (!listing.rows?.length && !listing.error) return null;
  const { rows, tests: testRows } = packageRows(listing.rows ?? [], imported);
  // A test package the job itself kept shows, whatever the fold says.
  const testsShown = tests.shown || testRows.some(row => value !== undefined && row.paths.includes(value));
  const option = (row: PackageRow) => {
    const checked = value !== undefined && row.paths.includes(value);
    const source = [row.workspace ?? copy.source.unknownSource, row.environment,
      row.createdAt !== undefined ? copy.source.exportedAt(timeText(row.createdAt)) : undefined].filter(Boolean).join(' · ');
    const file = [fileName(row.path), formatBytes(row.size), timeText(row.mtime), row.paths.length > 1 ? copy.source.places(row.paths.length) : undefined]
      .filter(Boolean).join(' · ');
    return <label key={row.path} title={row.paths.join('\n')} data-test={row.test ? true : undefined}>
      <input type="radio" name="migration-package" checked={checked} onChange={() => onChange(row.path)} />
      <span className="migration-package-main"><span className="migration-package-name">{source}</span>
        {row.imported && <span className="migration-package-mark">{copy.source.importedMark}</span>}
        {row.test && <span className="migration-package-mark" data-kind="test">{copy.source.testMark}</span>}
        <small>{file}</small></span>
    </label>;
  };
  return <fieldset className="migration-options migration-packages">
    <legend>{copy.source.packages}</legend>
    {listing.error && <p className="migration-error" role="alert">{listing.error}</p>}
    {note && !listing.error && <p className="migration-error" role="alert">{note}</p>}
    {rows.map(option)}
    {testRows.length > 0 && <>
      <div className="migration-row migration-tests">
        <small className="migration-muted">{copy.source.testsHidden(testRows.length)}</small>
        <Button size="small" kind="plain" aria-expanded={testsShown} onClick={tests.onToggle}>{testsShown ? copy.source.hideTests : copy.source.showTests}</Button>
      </div>
      {testsShown && testRows.map(option)}
    </>}
  </fieldset>;
}

type Manual = { open: boolean; path: string; error?: string };
/** 「手动输入路径…」: the path the export gave, checked by the same search. */
function ManualPath({ manual, busy, onChange, onCheck }: { manual: Manual; busy: boolean; onChange: (value: Manual) => void; onCheck: () => void }) {
  return <div className="migration-manual">
    {!manual.open ? <Button size="small" kind="plain" onClick={() => onChange({ ...manual, open: true })}>{copy.source.manual}</Button>
      : <form className="migration-row" onSubmit={event => { event.preventDefault(); onCheck(); }}>
        <Field label={copy.source.path} error={manual.error}><input value={manual.path} spellCheck={false} autoComplete="off"
          placeholder="/workspace/pf-v02-export-….tar.gz" onChange={event => onChange({ ...manual, path: event.target.value, error: undefined })} /></Field>
        <Button type="submit" disabled={!manual.path.trim() || busy}>{copy.source.check}</Button>
      </form>}
  </div>;
}
