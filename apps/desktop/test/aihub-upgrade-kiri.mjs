// Upgrades a TEST AIHub from the app's own AihubUpgrader over a real SSH login, with the real server scripts. Run by hand:
// it needs Docker and a prepared server, never a shared or public one. Only the channel pointer is local, signed with a
// one-time key. Exits 0 when every run ended ok; upgrade drills first, as the upgrader requires.
//   node test/aihub-upgrade-kiri.mjs drill|upgrade
//   KIRI_HOST, KIRI_PORT   the server's sshd (user root, key KIRI_KEY; its host key fingerprint KIRI_FP is trusted)
//   KIRI_FILES             a directory with the release step's aihub archive, its .json description and the deploy package
//   KIRI_ORIGIN            where the server downloads them: <origin>/channels/rc/aihub/amd64/<file>
//   KIRI_VERSION           the version to offer (SemVer without the v)
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { aihubSource } from '../src/main/aihub-source.ts';
import { AihubUpgrader } from '../src/main/aihub-upgrade.ts';
import { login } from '../src/main/ssh-session.ts';
import { planPrune } from '../src/shared/aihub-upgrade.ts';
import { testChannel } from './fixtures/channel-keys.ts';

const env = name => process.env[name] || (() => { throw new Error(`${name} is not set`); })();
const action = process.argv[2];
if (action !== 'drill' && action !== 'upgrade') throw new Error('usage: aihub-upgrade-kiri.mjs drill|upgrade');
const version = env('KIRI_VERSION'), files = env('KIRI_FILES');
const target = { host: env('KIRI_HOST'), port: Number(env('KIRI_PORT')), user: 'root' };
const privateKey = readFileSync(env('KIRI_KEY'), 'utf8');
const trust = env('KIRI_FP');

const { channel, envelope } = testChannel('kiri');
channel.origin = env('KIRI_ORIGIN');
const fileInfo = name => {
  const bytes = readFileSync(join(files, name));
  return { size: statSync(join(files, name)).size, sha256: createHash('sha256').update(bytes).digest('hex') };
};
const archive = `polyforge-aihub-${version}-amd64.tar.zst`, kit = `polyforge-aihub-deploy-${version}.tar.gz`;
const described = JSON.parse(readFileSync(join(files, `polyforge-aihub-${version}-amd64.json`), 'utf8'));
const payload = {
  schema: 2, kind: 'aihub', channel: 'rc', version, published: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
  platform: 'linux/amd64', imageId: described.imageId, manifestDigest: described.manifestDigest, aihub: described.aihub,
  file: archive, ...fileInfo(archive), deploy: { file: kit, ...fileInfo(kit) },
};
const pointer = `${channel.origin}${channel.root}/aihub/amd64/manifest.json`;
const fetch = async url => url === pointer ? { status: 200, body: envelope(payload) } : { status: 404, body: Buffer.alloc(0) };

let lastPhase = '';
const upgrader = new AihubUpgrader({
  target: async () => target,
  login: async t => {
    const result = await login(t, { privateKey }, { trust });
    return result.ok ? { ok: true, connection: result.connection } : result;
  },
  source: arch => aihubSource(fetch, arch, channel),
  notify: (_aihub, job) => {
    if (job && job.phase !== lastPhase) { lastPhase = job.phase; console.log(`  phase: ${job.kind} ${job.phase}`); }
  },
});
const aihub = 'https://aihub.kiri.test';

async function finished(kind) {
  const deadline = Date.now() + 25 * 60_000;
  for (;;) {
    const job = upgrader.job(aihub);
    if (job?.kind === kind && job.result) return job;
    if (Date.now() > deadline) throw new Error(`${kind}: no outcome in 25 minutes`);
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

async function runOnce(input) {
  lastPhase = '';
  const started = await upgrader.start(aihub, input);
  if (!started.ok) { console.log(`${input.kind}: refused`, JSON.stringify(started)); return undefined; }
  const job = await finished(input.kind);
  console.log(`${input.kind}: ${JSON.stringify(job.result)}`);
  console.log(`${input.kind} plan: ${JSON.stringify(job.plan)}`);
  console.log(`${input.kind} last lines:\n    ${job.lines.slice(-12).join('\n    ')}`);
  upgrader.dismiss(aihub);
  return job;
}

const check = await upgrader.check(aihub);
console.log(`check: ${JSON.stringify(check)}`);
if (!check.ok) process.exit(1);
const drill = await runOnce({ kind: 'drill', version });
let ok = Boolean(drill?.result?.ok);
if (ok && action === 'upgrade') {
  const upgrade = await runOnce({ kind: 'upgrade', version, confirmPrune: planPrune(drill.plan) });
  ok = Boolean(upgrade?.result?.ok);
}
process.exit(ok ? 0 : 1);
