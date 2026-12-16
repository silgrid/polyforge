import { availableParallelism, totalmem } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { durationNanos } from '@polyforge/kernel';
import type { HostConfig } from '../model/config-file.ts';
import { configEnv, type Env } from './env.ts';

export const DefaultLanguage = 'en';

export function userHomeDir(env: Env = configEnv()): string {
  return env.HOME ?? '';
}

export function dataDir(home: string, env: Env = configEnv()): string {
  return env.POLYFORGE_DATA_DIR || join(home, '.local', 'share', 'polyforge');
}

export function defaultDaemonSocket(env: Env = configEnv()): string {
  return join(dataDir(userHomeDir(env), env), 'daemon.sock');
}

export function defaultConfigPath(env: Env = configEnv()): string {
  // POLYFORGE_CONFIG_DIR points straight at polyforge's own config directory (the native host's <state>/config),
  // so a host never reads the account's ~/.config/polyforge; XDG_CONFIG_HOME keeps serving an interactive account.
  if (env.POLYFORGE_CONFIG_DIR) return join(env.POLYFORGE_CONFIG_DIR, 'config.toml');
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && isAbsolute(xdg) ? xdg : join(userHomeDir(env), '.config');
  return join(base, 'polyforge', 'config.toml');
}

export interface HostResources {
  cpus: number;
  memoryMiB: number;
}

export function hostResources(): HostResources {
  const total = totalmem();
  const limit = process.constrainedMemory();
  const bytes = limit > 0 && limit < total ? limit : total;
  return { cpus: availableParallelism(), memoryMiB: Math.floor(bytes / (1024 * 1024)) };
}

// Reserve two CPUs for the station and UI and 2.5 GiB per job for its agents.
export function defaultMaxConcurrentJobs(r: HostResources = hostResources()): number {
  return Math.max(1, Math.min(r.cpus - 2, Math.floor(r.memoryMiB / 2560)));
}

export function defaultMaxConcurrentBars(r: HostResources = hostResources()): number {
  return Math.max(1, Math.floor(r.cpus / 16));
}

export function defaultBarLoadThreshold(r: HostResources = hostResources()): number {
  return Math.max(r.cpus - 4, 1);
}

export function resolveContainerEngine(configured: string): string {
  return configured || 'docker';
}

export function durationMs(value: string): number {
  const ns = durationNanos(value);
  if (ns === null) throw new Error('Invalid duration');
  return Number(ns / 1_000_000n);
}

export function resolveHost(host: HostConfig, env: Env = configEnv()): Required<HostConfig> {
  const home = userHomeDir(env);
  const expand = (path: string) => path.startsWith('~/') ? join(home, path.slice(2)) : path;
  const resources = hostResources();
  return {
    socket: expand(host.socket ?? defaultDaemonSocket(env)),
    max_jobs: host.max_jobs ?? defaultMaxConcurrentJobs(resources),
    max_tasks: host.max_tasks ?? 2,
    heavy_slots: host.heavy_slots ?? defaultMaxConcurrentBars(resources),
    heavy_load_threshold: host.heavy_load_threshold ?? defaultBarLoadThreshold(resources),
    default_models: host.default_models ?? [],
    step_timeout: host.step_timeout ?? '3h',
    stall_window: host.stall_window ?? '30m',
    command_path: host.command_path ?? ['/usr/local/bin', '/usr/bin', '/bin'],
    claude_bin: expand(host.claude_bin ?? 'claude'),
    agent_language: host.agent_language ?? DefaultLanguage,
    harness_root: expand(host.harness_root ?? join(dataDir(home, env), 'harness')),
    operator_agent_dir: expand(host.operator_agent_dir ?? join(home, '.pi', 'agent')),
    transient_error_patterns: host.transient_error_patterns ?? [],
    model_error_patterns: host.model_error_patterns ?? [],
    slow_model_median: host.slow_model_median ?? '60s',
    slow_model_p90: host.slow_model_p90 ?? '180s',
    container_engine: host.container_engine ?? 'docker',
  };
}
