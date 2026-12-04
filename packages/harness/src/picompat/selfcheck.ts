// selfcheck.ts — V: apps/workstation/service/pi-extensions.ts selfCheck, createPiExtensions (the reference, cut-list
// O3/M3); Go: internal/polyforge/runtime/picompat.go (the cache key's resource digest, the refusal classes, the
// shared flight), picompat_probe.go (polyforge#286 dev.29 HX2).
//
// The Pi extension self-check, one module for both extension sets: the workstation's native sessions pass the
// Bundle's extensions (bg-tasks, subagents), the station's pi steps pass the step agent's (subagent, guard). Pi exits
// when any extension fails to load, so each Pi installation is checked once against a set before the set is used:
// a Pi started with only these extensions (`-e` each, a private HOME, a clean environment, no session, offline) must
// report every handshake the set expects before it answers its first RPC command (Pi runs session_start before it
// reads stdin). An extension without a handshake is proven by Pi loading it and answering.
//
// The verdict is cached per installation (the executable's resolved path, inode and times) AND the set's tree
// digest (Go piEmbeddedResourceDigest), so replacing Pi or changing any file of the set checks again; concurrent
// callers share one check. A timeout is not cached (it may be load, not the extensions). A failed check means the
// set is not loaded: a session starts without it, a step dispatch is refused with the verdict's class.

import type { Frame } from '../parse/index.ts';

/** The host protocol version an extension's handshake must speak (V pi-extensions.ts `protocol`). */
export const PiExtensionProtocol = 2;

/** One extension of a set. */
export interface PiExtension {
  /** Its id: the handshake's `polyforgeExtension`. */
  id: string;
  /** The tools it registers: what a launch's --tools allowlist names, and what its handshake must list exactly. */
  tools: readonly string[];
  /** Its entry file, relative to the set's root (default `<id>/index.ts`). */
  entry?: string;
  /** Whether it announces itself with the host handshake (default true). */
  handshake?: boolean;
}

/** The extensions a self-check proves together. */
export interface PiExtensionSet {
  /** The directory that holds the set; its whole file tree is the set's digest. */
  root: string;
  extensions: readonly PiExtension[];
  /** The set's name in a missing-directory reason (default: the root's base name). */
  label?: string;
}

/** What a launch with the set adds: `-e <entry>` for each extension, and the tools its --tools allowlist must name. */
export interface PiExtensionLaunch {
  args: string[];
  tools: string[];
}

/** The class of a failed check (Go PiDispatchReason values; D1c refuses a dispatch with it). */
export type PiCheckFailure = 'pi_resources' | 'pi_version' | 'pi_api' | 'pi_tool_registration' | 'pi_timeout';

/** One check's verdict: the launch, or why not (reason: V's Settings wording). */
export type PiCheckVerdict = { launch: PiExtensionLaunch } | { reason: string; kind: PiCheckFailure };

/** The set's state for an installation (V Settings → Harness → piExtensions). */
export type PiExtensionStatus = { state: 'enabled' | 'pending' } | { state: 'degraded'; reason: string };

export interface PiSelfCheckOptions {
  set: PiExtensionSet;
  /** The whole check's bound, Pi's shutdown included (default 15 s, V; Go's step gate used 10 s). */
  timeoutMs?: number;
  /** The extension ids the owner turned off, read at each launch: they stay in the check, out of the launch. */
  disabled?: () => readonly string[];
}

export interface PiSelfCheck {
  /** The verdict for bin (the caller's executable path or name — fakepi injectable), checking at most once per key. */
  check(bin: string, signal?: AbortSignal): Promise<PiCheckVerdict>;
  /** check, then the launch without the disabled extensions; undefined when the check failed. */
  launch(bin: string, signal?: AbortSignal): Promise<PiExtensionLaunch | undefined>;
  /**
   * Whether a real start with the set died loading one of its extensions (its error names the entry after
   * "Failed to load extension"); if so the installation goes without the set from now on.
   */
  startFailed(bin: string, error: unknown): Promise<boolean>;
  /** The state for bin's current installation and set: pending before a check (or while it runs); never starts one. */
  status(bin: string): Promise<PiExtensionStatus>;
}

export function createPiSelfCheck(o: PiSelfCheckOptions): PiSelfCheck {
  void o;
  throw new Error('unimplemented: createPiSelfCheck');
}

/** The handshake an extension sends from session_start: a notify whose text is `{polyforgeExtension, protocol, version, tools}`. */
export function piExtensionHandshake(event: Frame): { id: string; protocol: unknown; tools: unknown } | undefined {
  void event;
  throw new Error('unimplemented: piExtensionHandshake');
}

/**
 * The installation identity of bin (V `installation`): its resolved path (a bare name looked up on PATH), inode and
 * modification and change times; bin itself when it cannot be resolved.
 */
export function piInstallation(bin: string): Promise<string> {
  void bin;
  throw new Error('unimplemented: piInstallation');
}
