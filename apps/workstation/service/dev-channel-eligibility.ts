import { officialDevChannelHub, sameHub, type EngineHost } from '@polyforge/pf-station/engine';
import { readRegistry } from './cells.ts';
import { profileName } from './data-scope.ts';
import { record } from './http.ts';
import type { Pf } from './station-pf.ts';

/** Host-only injection: verify the selected connection's effective address before a single authenticated
 * whoami exchange. Refuse every redirect before a second request and return true only for a valid login
 * response from that exchange. Do not adapt the general-purpose, redirect-following pf transport. */
export type VerifyOfficialWhoami = (connection: { profile: string; server: string; signal: AbortSignal }) => Promise<boolean>;

type Eligibility = {
  /** A trusted host policy value, never from a registry row or a UI request. Undefined leaves dev disabled. */
  official: string | undefined;
  readRegistry: () => Promise<unknown>;
  verifyWhoami: VerifyOfficialWhoami;
  timeoutMs?: number;
};

function isHttpsPin(address: string | undefined): address is string {
  if (!address || !/^https:\/\/[^/]/.test(address) || /[\s\x00-\x1f\x7f\\?#]/.test(address)) return false;
  if (address.slice('https://'.length).split('/', 1)[0]?.includes('@')) return false;
  try {
    const url = new URL(address);
    return url.protocol === 'https:' && Boolean(url.hostname);
  } catch { return false; }
}

function matchingProfiles(doc: unknown, official: string): string[] {
  const rows = record(doc)?.profiles;
  if (!Array.isArray(rows)) return [];
  const matches = new Map<string, boolean>();
  for (const raw of rows) {
    const row = record(raw);
    const profile = row?.profile;
    if (typeof profile !== 'string' || !profileName.test(profile)) continue;
    // An ambiguous profile must not resolve to a different connection during verification.
    matches.set(profile, !matches.has(profile) && typeof row?.server === 'string' && sameHub(row.server, official));
  }
  return [...matches].flatMap(([profile, match]) => match ? [profile] : []);
}

/** This decision only controls preference/visibility in the product, never download access. */
export async function devChannelEligible({ official, readRegistry: read, verifyWhoami, timeoutMs = 12_000 }: Eligibility): Promise<boolean> {
  if (!isHttpsPin(official)) return false;
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<false>(resolve => {
    timer = setTimeout(() => { stop.abort(); resolve(false); }, timeoutMs);
  });
  try {
    return await Promise.race([deadline, (async () => {
      const doc = await read();
      if (stop.signal.aborted) return false;
      const profiles = matchingProfiles(doc, official);
      if (!profiles.length) return false;
      return Promise.any(profiles.map(async profile => {
        if (await verifyWhoami({ profile, server: official, signal: stop.signal }) === true && !stop.signal.aborted) return true;
        throw new Error('login not verified');
      }));
    })()]);
  } catch { return false; }
  finally { clearTimeout(timer); stop.abort(); }
}

/** The registry is local metadata; knowing a configured address is not proof of a live login. */
export function hostDevChannelEligible(pf: Pf, cwd: string, options: Omit<Eligibility, 'readRegistry'>): Promise<boolean> {
  return devChannelEligible({ ...options, readRegistry: () => readRegistry(pf, cwd, true) });
}

/** Host-only decision; callers outside the service must receive only the boolean. */
export async function checkHostDevChannelLogin(pf: Pf, cwd: string,
  currentEngine: () => Pick<EngineHost, 'verifyDevChannelLogin'> | undefined): Promise<boolean> {
  const engine = currentEngine();
  if (!engine) return false;
  const eligible = await hostDevChannelEligible(pf, cwd, {
    official: officialDevChannelHub,
    verifyWhoami: ({ profile, signal }) => currentEngine() === engine
      ? engine.verifyDevChannelLogin(profile, signal) : Promise.resolve(false),
  });
  return eligible && currentEngine() === engine;
}
