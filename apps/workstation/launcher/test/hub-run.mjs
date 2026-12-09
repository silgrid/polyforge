// hubRun: one plan of driver steps against a temporary image and state volume inside a private network and mount
// namespace (shared by supervise.test.mjs with the stage 0 stand-in and two-stage.test.mjs with the real bootloader).
import { execFileSync } from 'node:child_process';
import { copyFile, readFile, rename, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { join } from 'node:path';
import { channelKey, committedVolume, dev30LauncherDir, directory, fixturePf, here, inNamespace, installEngine, installTailscale, jsonl,
  makeImage, publish, readSelection, releaseTree, writeChannel } from './fixtures.mjs';
import { fixturePf28, releaseTree28 } from './fixtures-dev28.mjs';
import { distribute } from './delivery-fixture.mjs';

/**
 * A volume seeded with 0.3.0-dev.2 (pf v0.2.4, schema v0.3.0) and a channel offering 0.3.0-dev.3 (pf v0.2.5, which
 * embeds v0.3.1 too unless nextSchema says otherwise), with tailscaled installed when `tailscale` says how. `seed`
 * replaces the image's seed ({version, files}) and `volume` pre-commits a release ({version, files}) so the seed is
 * offered; `nextLauncher` breaks the candidate's stage 1; `from28` makes 0.3.0-dev.2 a dev.28 release (fixtures-dev28.mjs:
 * the Go-era pf and station and the dev.28 stage 1), the release that upgrades to this launcher's shape. With the real (seedless) stage 0 the "seed" is a channel
 * release: the empty volume's first boot downloads it (driver.mjs serves manifest-first.json until there is a
 * selection), and with `seed` given the channel serves it instead of 0.3.0-dev.3 (a legacy volume's candidate). Returns the steps' outcomes, the hub commands each pf ran, the
 * fake tailscaled's events, the requests the fake station and daemon saw, and the state directory.
 */
export async function hubRun(t, { plan, env = {}, nextHealthy = true, nextSchema = ['v0.3.0', 'v0.3.1'], tailscale, seed, volume,
  nextLauncher, stage0File, initialVersion = '0.3.0-dev.2', nextVersion = '0.3.0-dev.3', devVersion, wrongDevSignature, omitDevPin,
  nextMutate, from28 = false, from30 = false, engine } = {}) {
  const root = await directory(t);
  // from30: 0.3.0-dev.2 carries the dev.30 stage 1 (fixtures/dev30-launcher), the release a dev.31 one reverts to.
  const seedFiles = seed?.files ?? (from28 ? await releaseTree28('old', fixturePf28('v0.2.4'))
    : await releaseTree('old', fixturePf('v0.2.4'), true, from30 ? { dir: dev30LauncherDir } : {}));
  let loginModule;
  if (devVersion) {
    const { outputFiles } = await build({ entryPoints: [join(here, 'fixture-dev-login.ts')], bundle: true, write: false,
      platform: 'node', format: 'esm', conditions: ['source'],
      banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' } });
    loginModule = outputFiles[0].text;
    seedFiles['station/fixture-dev-login.mjs'] = [loginModule, 0o100644];
  }
  const seedVersion = seed?.version ?? initialVersion;
  const image = await makeImage(root, { seedFiles, seedVersion, ...(stage0File && { stage0File }) });
  const { bootstrap, state } = image;
  const signer = devVersion ? channelKey('dev', '/channels/dev', 'test') : channelKey();
  const first = stage0File && await publish(root, signer, seedVersion, seedFiles);
  if (tailscale) await installTailscale(state, tailscale);
  // Kiri (container-engine.mjs): its versions and switch; the image's gate unless `gate: 'absent'` (an image before
  // dev.31), the driver starting it unless `gate: 'stopped'` (a container that is not privileged).
  if (engine) await installEngine(state, engine);
  if (engine && engine.gate !== 'absent') await copyFile(join(here, '..', '..', 'kiri', 'engine-gate.mjs'), join(bootstrap, 'engine-gate.mjs'));
  const before = volume ? await committedVolume(state, volume.version, volume.files) : undefined;
  const files = join(root, 'channel');
  const next = await publish(root, signer, nextVersion,
    await releaseTree('new', fixturePf('v0.2.5', 'v0.2.5', nextSchema), nextHealthy, nextLauncher ? { broken: nextLauncher } : {}),
    { mutate: nextMutate });
  if (first) {
    await writeChannel(files, first);
    if (!seed) await rename(join(files, 'manifest.json'), join(files, 'manifest-first.json'));
  }
  if (!first || !seed) await writeChannel(files, next);
  await writeFile(join(files, 'channel-base.json'), JSON.stringify({ channel: signer.channel, root: signer.root, keyId: signer.keyId,
    publicKeyPem: signer.publicKeyPem }));
  const dev = {};
  let delivery;
  if (devVersion) {
    const pinned = channelKey('dev', '/channels/development-test', 'devbundle');
    const tree = await releaseTree('development', fixturePf('v0.2.5'));
    tree['station/fixture-dev-login.mjs'] = [loginModule, 0o100644];
    delivery = await distribute(root, pinned, devVersion, tree);
    await writeFile(join(files, 'delivery-path'), delivery.output);
    if (wrongDevSignature) {
      const signing = { ...pinned, key: channelKey().key };
      const bad = await publish(root, signing, devVersion, tree);
      await writeFile(join(files, 'invalid-dev-manifest.json'), bad.envelope);
    }
    await writeFile(join(files, 'development.json'), pinned.channelJson([]));
    if (omitDevPin) dev.FIXTURE_OMIT_DEV_PIN = '1';
    const cert = join(files, 'fixture-cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-days', '1',
      '-keyout', join(files, 'fixture-key.pem'), '-out', cert], { stdio: 'ignore' });
    dev.NODE_EXTRA_CA_CERTS = cert;
  }
  const log = join(root, 'requests.jsonl');
  const output = await inNamespace(join(here, 'driver.mjs'), [bootstrap, files, state, JSON.stringify(plan)],
    { FIXTURE_LOG: log, ...(stage0File && { DRIVER_LOCK: '1', PF_BOOT_TEST_SCALE: '0.2' }),
      ...(engine && !engine.gate && { DRIVER_GATE: join(root, 'gate') }), ...dev, ...env }, { mount: true });
  const entries = await jsonl(log);
  // Stage 0 stops the whole process group (CONTRACT §I1.20): a station signalled once more ends its engine's shutdown.
  const twice = entries.filter(entry => entry.event === 'second-sigterm');
  if (twice.length) throw new Error(`a station got a second SIGTERM: ${JSON.stringify(twice)}\n${output.diagnostics}`);
  const ts = join(state, 'tailscale');
  const containers = join(state, 'containers');
  return { ...output, delivery, root, state, before, hub: join(state, 'aihub'), entries, ts, tsEvents: await jsonl(join(ts, 'events.jsonl')),
    containers, engineEvents: await jsonl(join(containers, 'events.jsonl')),
    pf: entries.filter(entry => entry.from === 'pf').map(({ from, ...entry }) => entry),
    selection: await readSelection(state).catch(() => null),
    bootState: JSON.parse(await readFile(join(state, 'components/boot-state.json'), 'utf8').catch(() => 'null')) };
}

// The hub commands in order, one word each: init, serve, check, migrate, snapshot, restore, quickcheck (`pf aihub check`,
// dev.31), config, rotate (by version; a dev.28 release's pf and a dev.29 release's AIHub and hub-key log alike). The
// 401 probe (dev.31: a hub-key library call 5 s after a start's binding, then every 10 minutes) is left out: whether a
// run lasts long enough for one is timing; recovery.test.mjs reads run.pf for it.
export const commands = run => run.pf.filter(entry => !entry.probe).map(entry => `${Object.keys(entry)
  .find(key => key !== 'version' && key !== 'aside').replace('migrate', entry.migrate === 'check' ? 'check' : 'migrate')}@${entry.version}`);

