import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

export function gateRepo(t) {
  const root = tempDir(t), state = tempDir(t), bin = join(state, 'bin'), data = join(state, 'data'), records = join(data, 'gate-records');
  const write = (file, body, mode = 0o644) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body, { mode }); };
  const put = (file, body, mode) => write(join(root, file), body, mode);
  cpSync(gateDir, join(root, 'tools/gate'), { recursive: true, filter: (src) => !src.endsWith('/test') });
  cpSync(join(gateDir, '../release/lib'), join(root, 'tools/release/lib'), { recursive: true });
  put('.polyforge/verify-scope.conf', 'env_umask=022\n');
  const { privatePem, publicPem } = keys();
  write(join(state, 'private.pem'), privatePem, 0o600);
  write(join(state, 'public.pem'), publicPem);
  write(join(state, 'release.env'), [`PF_RELEASE_SIGNING_KEY=${state}/private.pem`, `PF_RELEASE_PUBLIC_KEY=${state}/public.pem`,
    `PF_RELEASE_DATA_DIR=${data}`, `PF_RELEASE_MIRROR=${state}/mirror`, `PF_RELEASE_STATE_DIR=${state}/state`, `PF_RELEASE_SCRATCH=${state}/scratch`,
    'PF_RELEASE_DL_ORIGIN=https://dl.example.org', 'PF_RELEASE_SITE_ORIGIN=https://example.org', 'PF_RELEASE_VM_HOST=192.0.2.1',
    'PF_RELEASE_VM_PUB_USER=pub', `PF_RELEASE_VM_PUB_KEY=${state}/ssh`, ''].join('\n'), 0o600);
  write(join(bin, 'unshare'), '#!/bin/sh\nwhile [ "${1#-}" != "$1" ]; do shift; done\nexec "$@"\n', 0o755);
  for (const name of ['mount', 'ip']) write(join(bin, name), '#!/bin/sh\n', 0o755);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  const commit = () => { git('add', '-f', '.'); git('commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD').trim(); };
  const run = (out, ...args) => {
    const r = spawnSync('bash', [join(root, 'tools/gate/gate.sh'), '--out', out, ...args], { cwd: root, encoding: 'utf8', env: {
      ...process.env, NODE_TEST_CONTEXT: undefined, PATH: `${bin}:${process.env.PATH}`, PF_RELEASE_CONFIG: join(state, 'release.env'),
      RELEASE_SCRATCH: undefined, RELEASE_SESSIONS: undefined, RELEASE_GATE_RECORDS: undefined, VERIFY_REUSE: undefined, VERIFY_PARALLEL: '0', STATE: state } });
    return { code: r.status, log: r.stdout + r.stderr };
  };
  const verify = (sha, ...args) => spawnSync(process.execPath, [join(gateDir, 'result.mjs'), 'verify', '--public-key', join(state, 'public.pem'),
    '--commit', sha, ...args, join(records, `${sha}.result`)], { encoding: 'utf8' });
  return { root, state, records, put, commit, run, verify };
}
