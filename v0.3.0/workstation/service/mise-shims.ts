import { closeSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

// mise's shims for the owner's commands (plan-v2 §7.1, F10/F11): a terminal's Bash and an agent's tools find the
// toolchains Settings → 开发环境 installed (host-env.ts) through `$MISE_DATA_DIR/shims` first on PATH; no
// `mise activate`. The station itself, the launcher and pf keep the image's PATH, and the harnesses run on the station's
// own Node by its absolute path (adapters/pi.ts), so a Node the owner installed never runs them. A shim is mise itself
// and reads its directories from MISE_*_DIR, which base image B sets; they go along explicitly because the station's
// XDG_CONFIG_HOME (pf's configuration) would otherwise move mise's configuration directory. An image without mise
// (dev.22–25) has no shims directory: the entry finds nothing. MISE_TRUSTED_CONFIG_PATHS names the workspace root
// (PF_STATION_WORKSPACE, as config.ts reads it): a workspace's own .mise.toml applies in its terminals and agents
// without a `mise trust` prompt, which no tool call could answer; the daemon gets the same (launcher/common.mjs).

const names = { MISE_CONFIG_DIR: ['.config', 'mise'], MISE_DATA_DIR: ['.local', 'share', 'mise'],
  MISE_CACHE_DIR: ['.cache', 'mise'], MISE_STATE_DIR: ['.local', 'state', 'mise'] } as const;

/** mise's four directories: the image's MISE_*_DIR, else HOME's XDG places (host-env.ts reads them the same way). */
function miseDirs(env: NodeJS.ProcessEnv = process.env, home = env.HOME || homedir()): Record<keyof typeof names, string> {
  return Object.fromEntries(Object.entries(names).map(([key, parts]) => {
    const value = env[key];
    return [key, value && isAbsolute(value) ? value : join(home, ...parts)];
  })) as Record<keyof typeof names, string>;
}

/** mise's four directories and the trusted workspace root, as terminals, agents and the daemon get them. */
export function miseEnv(env: NodeJS.ProcessEnv = process.env, home = env.HOME || homedir(),
  workspace = env.PF_STATION_WORKSPACE || '/workspace'): Record<keyof typeof names | 'MISE_TRUSTED_CONFIG_PATHS', string> {
  return { ...miseDirs(env, home), MISE_TRUSTED_CONFIG_PATHS: workspace };
}

/** `path` with the shims directory first (once). */
export function shimmedPath(path: string, shims: string): string {
  return [shims, ...path.split(delimiter).filter(entry => entry && entry !== shims)].join(delimiter);
}

/** An agent's environment from `env`: the shims first on PATH, mise's directories named and the workspace root trusted. */
export function withMiseShims(env: NodeJS.ProcessEnv, home = env.HOME || homedir()): NodeJS.ProcessEnv {
  const dirs = miseEnv(env, home);
  return { ...env, ...dirs, PATH: shimmedPath(env.PATH ?? '/usr/local/bin:/usr/bin:/bin', join(dirs.MISE_DATA_DIR, 'shims')) };
}

/**
 * How to start a harness (plan-v2 F10): npm's Pi is a Node script (`#!/usr/bin/env node`), which would run on whichever
 * node PATH finds first — with mise's shims there, the owner's. A Node script runs as `<station's Node> <script> …args`
 * instead; anything else (Claude Code's native binary, a Bun-compiled Pi) runs as it is.
 */
export function harnessLaunch(binary: string, args: string[]): { command: string; args: string[] } {
  let head = '';
  try {
    const fd = openSync(binary, 'r');
    try {
      const buffer = Buffer.alloc(256);
      head = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString('latin1');
    } finally { closeSync(fd); }
  } catch { /* unreadable: the spawn reports it */ }
  const shebang = head.startsWith('#!') ? head.slice(2).split('\n', 1)[0] : '';
  return /(?:^|[\s/])node(?:\s|$)/.test(shebang) ? { command: process.execPath, args: [binary, ...args] } : { command: binary, args };
}
