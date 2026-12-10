// helpers.mjs: what the gate's tests share — a throwaway Ed25519 pair, a gate record of every group groups.tsv lists
// and its signed result.
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { payloadOf, signPayload } from '../result.mjs';

export const gateDir = join(dirname(fileURLToPath(import.meta.url)), '..');
export const groupsTsv = readFileSync(join(gateDir, 'groups.tsv'), 'utf8');
export const allGroups = groupsTsv.split('\n').map((l) => l.split('\t')).filter((f) => f[0] === 'group' && f[1] !== 'prep').map((f) => f[1]);

export function keys() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }), publicPem: publicKey.export({ type: 'spki', format: 'pem' }) };
}

export function tempDir(t) {
  const d = mkdtempSync(join(tmpdir(), 'pf-gate-test-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** A gate record of COMMIT: every group of groups.tsv (or GROUPS), one item each with RC (or RCS[group]). */
export function record(commit, { rc = '0', rcs = {}, groups = allGroups, release = 'yes', tools } = {}) {
  const lines = [`commit\t${commit}`, ...(tools ?? ['lock\tabc', 'node\tv24.22.2', 'npm\t11.19.1', 'go\tgo version go1.26.11 linux/amd64',
    'playwright\t1.61.1 chromium-1', 'env.umask\t0022', 'env.tool.node\t/somewhere/private/bin/node']),
  'recorded\t2026-12-10T00:00:00Z', 'work\t/somewhere/private/gate', `release\t${release}`];
  for (const g of groups) lines.push(`group\t${g}\tfp${g}\trun`);
  for (const g of groups) lines.push(`item\t${g}.x\t${rcs[g] ?? rc}\t/somewhere/private/${g}.log\trun`);
  return lines.join('\n') + '\n';
}

export const signed = (commit, privatePem, opts) => signPayload(payloadOf(record(commit, opts)), privatePem);
export const C1 = '1'.repeat(40);
export const C2 = '2'.repeat(40);
