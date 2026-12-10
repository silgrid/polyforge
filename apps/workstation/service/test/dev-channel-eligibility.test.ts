// carries: apps/workstation/service/dev-channel-eligibility.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { officialDevChannelHub } from '@polyforge/pf-station/engine';
import { checkHostDevChannelLogin, devChannelEligible, hostDevChannelEligible, type VerifyOfficialWhoami } from '../dev-channel-eligibility.ts';
import type { Pf } from '../station-pf.ts';

const official = 'https://official.example.invalid/aihub';
const another = 'https://another.example.invalid/aihub';
const timeout = 5_000;
const cell = (profile: string, server: unknown, state = 'serving') => ({ profile, server, state, workspaces: [] });
const registry = (...profiles: unknown[]) => async () => ({ profiles });

test('the exact official address works after a rename, regardless of state and workspace mapping', { timeout }, async () => {
  const checked: string[] = [];
  const verifyWhoami: VerifyOfficialWhoami = async ({ profile, server }) => {
    assert.equal(server, official);
    checked.push(profile);
    return true;
  };
  for (const profile of ['old-name', 'new-name']) {
    assert.equal(await devChannelEligible({ official, readRegistry: registry(cell(profile, official, 'degraded')), verifyWhoami }), true);
  }
  assert.deepEqual(checked, ['old-name', 'new-name']);
});

test('the official address with or without the default port is the same address (a Cell keeps it as configured)', { timeout }, async () => {
  const verifyWhoami: VerifyOfficialWhoami = async ({ server }) => { assert.equal(server, official); return true; };
  assert.equal(await devChannelEligible({ official, readRegistry: registry(cell('alias-port', official.replace('/aihub', ':443/aihub'))), verifyWhoami }), true);
  const pinned = 'https://official.example.invalid:443';
  assert.equal(await devChannelEligible({ official: pinned, readRegistry: registry(cell('polyforge', 'https://official.example.invalid')),
    verifyWhoami: async () => true }), true);
});

test('nonofficial names and URL lookalikes are skipped without a probe', { timeout }, async () => {
  let probes = 0;
  const verifyWhoami = async () => { probes++; return true; };
  const readRegistry = registry(cell('polyforge', another), cell('http', official.replace('https:', 'http:')),
    cell('same-origin', 'https://official.example.invalid'),
    cell('suffix', `${official}/`), cell('fragment', `${official}#`), cell('query', `${official}?`), cell('space', `${official} `),
    cell('duplicate', official), cell('duplicate', another));
  assert.equal(await devChannelEligible({ official, readRegistry, verifyWhoami }), false);
  assert.equal(await devChannelEligible({ official, readRegistry: registry(), verifyWhoami }), false);
  assert.equal(probes, 0);
});

test('a missing, insecure or malformed trusted address does not even read the registry', { timeout }, async () => {
  let reads = 0;
  const readRegistry = async () => { reads++; return { profiles: [] }; };
  for (const pin of [undefined, '', official.replace('https:', 'http:'), `${official}?`, `${official}#`,
    'https://name@official.example.invalid/aihub', 'https://official.example.invalid\\aihub', 'https:///official.example.invalid']) {
    assert.equal(await devChannelEligible({ official: pin, readRegistry, verifyWhoami: async () => true }), false);
  }
  assert.equal(reads, 0);
});

test('only the matching connections are checked and a working one wins even if another hangs', { timeout }, async () => {
  const checked: string[] = [];
  let stopped = false;
  const result = await devChannelEligible({ official, readRegistry: registry(cell('polyforge', another),
    cell('slow', official), cell('denied', official), cell('working', official, 'pending')), verifyWhoami: async ({ profile, signal }) => {
    checked.push(profile);
    if (profile === 'denied') throw new Error('synthetic refusal');
    if (profile === 'working') return true;
    return new Promise<boolean>(resolve => signal.addEventListener('abort', () => { stopped = true; resolve(false); }, { once: true }));
  } });
  assert.equal(result, true);
  assert.deepEqual(checked, ['slow', 'denied', 'working']);
  assert.equal(stopped, true);
});

test('host eligibility requests a fresh Cell registry and leaves whoami to the injected probe', { timeout }, async () => {
  const calls: string[] = [];
  let releaseRead!: (value: unknown) => void;
  const pf: Pf = {
    local<R>(op: string, at: { cwd: string }) {
      calls.push(op);
      assert.equal(at.cwd, '/synthetic-workspace');
      if (calls.length === 1) return new Promise<R>(resolve => { releaseRead = doc => resolve(doc as R); });
      return Promise.resolve({ profiles: [cell('new-name', official)] } as R);
    },
    async cell() { assert.fail('the public pf transport is not a verifier'); },
    engineDown: () => undefined,
  };
  const options = { official, verifyWhoami: async ({ profile }: Parameters<VerifyOfficialWhoami>[0]) => profile === 'new-name' };
  const obsolete = hostDevChannelEligible(pf, '/synthetic-workspace', options);
  assert.equal(await hostDevChannelEligible(pf, '/synthetic-workspace', options), true);
  releaseRead({ profiles: [cell('old-name', another)] });
  assert.equal(await obsolete, false);
  assert.deepEqual(calls, ['cell list', 'cell list']);
});

test('the host decision uses the in-process engine and discards a result from an engine that was replaced', { timeout }, async () => {
  let reads = 0;
  let replace = false;
  const checked: string[] = [];
  const pf: Pf = {
    async local<R>(op: string) {
      assert.equal(op, 'cell list');
      reads++;
      return { profiles: [cell('unrelated', another), cell('renamed', officialDevChannelHub)] } as R;
    },
    async cell() { assert.fail('not through the ordinary pf business transport'); },
    engineDown: () => undefined,
  };
  const original = { async verifyDevChannelLogin(profile: string) {
    checked.push(profile);
    if (replace) engine = undefined;
    return true;
  } };
  let engine: typeof original | undefined;
  const check = () => checkHostDevChannelLogin(pf, '/synthetic-workspace', () => engine);
  assert.equal(await check(), false);
  assert.equal(reads, 0);
  engine = original;
  assert.equal(await check(), true);
  replace = true;
  assert.equal(await check(), false);
  assert.deepEqual(checked, ['renamed', 'renamed']);
});

test('failure, timeout, and a late answer do not select dev', { timeout }, async () => {
  const readRegistry = registry(cell('official', official));
  assert.equal(await devChannelEligible({ official, readRegistry, verifyWhoami: async () => false }), false);
  assert.equal(await devChannelEligible({ official, readRegistry, verifyWhoami: async () => { throw new Error('synthetic offline'); } }), false);
  let lateSignal: AbortSignal | undefined;
  let resolveLate: ((ok: boolean) => void) | undefined;
  assert.equal(await devChannelEligible({ official, readRegistry, timeoutMs: 15, verifyWhoami: ({ signal }) => {
    lateSignal = signal;
    return new Promise(resolve => { resolveLate = resolve; });
  } }), false);
  assert.equal(lateSignal?.aborted, true);
  resolveLate?.(true);
  let probes = 0;
  const verifyWhoami = async () => { probes++; return true; };
  assert.equal(await devChannelEligible({ official, readRegistry: async () => { throw new Error('unavailable registry'); }, verifyWhoami }), false);
  let finishRead: ((doc: unknown) => void) | undefined;
  assert.equal(await devChannelEligible({ official, readRegistry: () => new Promise(resolve => { finishRead = resolve; }),
    verifyWhoami, timeoutMs: 15 }), false);
  finishRead?.(await readRegistry());
  await Promise.resolve();
  assert.equal(probes, 0);
});
