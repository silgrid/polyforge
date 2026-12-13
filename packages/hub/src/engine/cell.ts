import { setTimeout as sleep } from 'node:timers/promises';
import type { Hub } from '@polyforge/contract/host';
import { PfError, errorText } from '@polyforge/kernel';
import type { Config, Plan } from '@polyforge/settings';
import { AihubClient, type HubTransport } from '../aihub/index.ts';
import { DefaultProfile, normalizeServer } from '../config/cellcfg.ts';
import { LiveState } from '../config/liveconfig.ts';
import {
  HubCore, HostCapabilities, executionDisabled, heartbeatLoop, initialFace, loadOrCreateMachineKey,
  maybeSwitchConnection, readChosenRole, rotationTick, setMachineKey, startRotation, type HubPorts,
} from '../cells/index.ts';
import { execDisabledNoWorkspace, type HubConfig } from './cellconfig.ts';

/** Activity belongs to the host. A connection only observes it and applies reloads. */
export type HubActivity = Pick<HubPorts,
  'jobs' | 'queue' | 'runningSlots' | 'runningTasks' | 'tasksHeld' | 'heartbeatMode' | 'hostSlots' |
  'setVerifyLimits' | 'hostPauseRefusal' | 'reportUserLanes' | 'laneExclusive' | 'liveJobs' | 'liveSlots' |
  'startQueries' | 'reverifyHeld' | 'publish'>;

export interface HostServices {
  hubTransport: HubTransport;
  ports(profile: string): HubActivity;
  defaultLive(): LiveState | null;
  hubTargets(): readonly { profile: string; server: string }[];
  reinstallHub(profile: string, cause: string): void;
  crossHubConflict(profile: string, proposed: Plan): string;
  loadFile(profile: string): Config;
  env: Readonly<Record<string, string | undefined>>;
  log(line: string): void;
  now(): Date;
}

export class NeedsOperatorError extends Error {
  override readonly name = 'NeedsOperatorError';
}

export class HubEngine implements Hub {
  readonly profile: string;
  readonly cfg: HubConfig;
  readonly host: HostServices;
  readonly hub: AihubClient;
  readonly live: LiveState;
  readonly core: HubCore;
  readonly capabilities: HostCapabilities;
  readonly runCtl = new AbortController();
  readonly #stop = Promise.withResolvers<void>();
  readonly stopped = this.#stop.promise;
  #ready = false;
  #loops?: Promise<unknown>;

  static async assemble(cfg: HubConfig, host: HostServices): Promise<HubEngine> {
    if ((!cfg.mapping || cfg.mapping.isEmpty()) && !cfg.executionDisabled) {
      cfg = { ...cfg, executionDisabled: execDisabledNoWorkspace };
    }
    return new HubEngine(cfg, host, await readChosenRole(cfg.dataDir));
  }

  private constructor(cfg: HubConfig, host: HostServices, chosenRole: string) {
    this.profile = cfg.profile;
    this.cfg = cfg;
    this.host = host;
    const { profile, configPath, dataDir, server, machineID, launcher, heartbeatEveryMs, workflowsDir,
      flagPinned, startupFile, apiKey, pendingAPIKey, pendingServer, fileAPIKey, hubMaxConcurrentJobs } = cfg;
    const log = (line: string) => host.log(line);
    const transport: HubTransport = {
      send: request => host.hubTransport.send({ ...request, signal: AbortSignal.any([request.signal, this.runCtl.signal]) }),
    };
    const newHub = (url: string, key: string, timeoutMs?: number) => new AihubClient(url, key, { transport, timeoutMs });
    this.hub = newHub(server, apiKey);
    this.capabilities = new HostCapabilities(host.env, log, () => host.now().getTime());
    const ns = (ms: number) => BigInt(Math.round(ms * 1e6));
    const live = new LiveState(cfg.mapping, cfg.claudeBin, ns(cfg.supervision.stepTimeoutMs), ns(cfg.supervision.stallWindowMs));
    const { daemon } = startupFile;
    live.setAgentLanguage(daemon.agentLanguage);
    live.setTransientErrorPatterns(daemon.transientErrorPatterns);
    live.setModelErrorPatterns(daemon.modelErrorPatterns);
    live.setSlowModelMedianLatency(daemon.slowModelMedianLatency);
    live.setSlowModelP90Latency(daemon.slowModelP90Latency);
    if (profile !== DefaultProfile) live.setAgentLanguageFallback(() => host.defaultLive()?.getAgentLanguage() ?? '');
    live.setMemoryPolicy(startupFile.memoryPolicy);
    live.setStepTiers(startupFile.stepTiers);
    this.live = live;
    this.core = new HubCore({
      profile, configPath, dataDir, server, machineID, launcher, heartbeatEveryMs, workflowsDir, flagPinned, startupFile,
      apiKey, pendingAPIKey, pendingServer: pendingServer ?? '', fileAPIKey, hubMaxConcurrentJobs,
      execDisabled: cfg.executionDisabled, maxConfigured: cfg.maxConcurrent, commandPath: daemon.commandPath,
      face: initialFace(chosenRole, launcher),
      ports: {
        ...host.ports(profile), hub: this.hub, newHub, live, log,
        liveCapabilities: () => this.capabilities.all(),
        loadFile: () => host.loadFile(profile),
        crossHubConflict: plan => host.crossHubConflict(profile, plan),
        reinstall: cause => host.reinstallHub(profile, cause),
        serverHolder: address => {
          for (const target of host.hubTargets()) {
            if (target.profile === profile) continue;
            try {
              if (normalizeServer(target.server) === address) return target.profile;
            } catch { /* An invalid address holds no server. */ }
          }
          return '';
        },
      },
    });
  }

  hostLive(): LiveState {
    return this.profile === DefaultProfile ? this.live : this.host.defaultLive() ?? this.live;
  }

  plan(): Plan { return this.live.getMapping(); }
  liveJobs() { return this.core.ports.liveJobs(); }
  liveSlots() { return this.core.ports.liveSlots(); }
  executionDisabled(): string { return executionDisabled(this.core); }
  execDisabledRefusal(): Error | null {
    const why = this.executionDisabled();
    return why ? new PfError('DAEMON-409', `execution is disabled on this Cell: ${why} — nothing was started; queries, cancel and running work go on`) : null;
  }
  ready(): boolean { return this.#ready; }

  async run(recover: () => Promise<void>): Promise<void> {
    const { signal } = this.runCtl;
    try {
      const key = await loadOrCreateMachineKey(this.cfg.dataDir).catch(err => {
        throw new NeedsOperatorError(errorText(err), { cause: err });
      });
      setMachineKey(this.core, key);
      // A forced rotation must precede recovery, but an idle switch must see the recovered work.
      await startRotation(this.core);
      if (signal.aborted) return;
      this.core.ports.reportUserLanes();
      await recover();
      if (signal.aborted) return;
      this.#ready = true;
      this.#loops = Promise.all([
        heartbeatLoop(this.core, signal).catch(err => this.host.log(`daemon: heartbeat loop: ${errorText(err)}`)),
        this.#connections(signal),
      ]);
    } catch (err) {
      await this.shutdown('start failed');
      throw err;
    }
  }

  async #connections(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await sleep(200, undefined, { signal });
        await Promise.all([rotationTick(this.core), maybeSwitchConnection(this.core)]);
      } catch (err) {
        if (!signal.aborted) this.host.log(`daemon: connection change: ${errorText(err)}`);
      }
    }
  }

  async shutdown(cause: string): Promise<void> {
    this.#ready = false;
    this.runCtl.abort(cause);
    await this.#loops;
    this.#stop.resolve();
  }
}
