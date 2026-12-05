// Mutation checks for bootloader.mjs (附录 B6; the dev.26 set is lanes/D26-dist/MS0/mutate.mjs). Each mutation writes a
// mutated copy to a temporary file and runs both test files against it (PF_BOOT_TEST_BOOTLOADER, see test/harness.mjs)
// inside `unshare -n` with lo up; bootloader.mjs itself is never edited. Every mutation must turn the tests red.
// Usage: node test/mutate.mjs [name-substring]   (prints a JSON summary; exit 1 if a mutation survived)
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const boot = join(dirname(fileURLToPath(import.meta.url)), '..');
const original = readFileSync(join(boot, 'bootloader.mjs'), 'utf8');
const mutations = {
  'download: skip the signature check': ['if (signature.length !== 64 || !verify(null, bytes, img.key, signature)) fail', 'if (signature.length !== 64) fail'],
  'download: accept another key id': ["!keysAre(envelope, 'key', 'payload', 'signature') ||\n      envelope.key !== img.keyId) fail", "!keysAre(envelope, 'key', 'payload', 'signature')) fail"],
  'download: accept another channel': ['p.kind !== \'bundle\' || p.channel !== img.channel ||', 'p.kind !== \'bundle\' ||'],
  'install: skip the tree digests (light verification only)': ['try { verifyRelease(img, tree, payload.version); }', 'try { verifyRelease(img, tree, payload.version, { full: false }); }'],
  'candidate: accept a downgrade (older channel version replaces it)': ['if (cand && !newer(info.payload.version, cand.version)) return true;', 'if (cand && info.payload.version === cand.version) return true;'],
  'offer: offer a candidate that is not newer': ['const offer = legacy && mode === \'normal\' && !t && newer(cand.version, r.version) &&', 'const offer = legacy && mode === \'normal\' && !t &&'],
  'foster: no candidate refresh for a legacy release': ['if (legacy && (!refreshed || !bs.seedCandidate)) {', 'if (false) {'],
  'foster: a switch to a legacy release keeps no foster': ['const fosterPatch = t => isLegacy(t.to) &&', 'const fosterPatch = t => false &&'],
  'B4: no rejection of the version left for a legacy release': ['if (back && isLegacy(t.to)) rejectSeed(t.from.version, patch);', ''],
  'install: no fsync of releases/ after the rename': ['    renameSync(tree, join(RELEASES, id));\n    fsyncPath(RELEASES);', '    renameSync(tree, join(RELEASES, id));'],
  'B1: PF_BOOT_ABI 2': ["PF_BOOT_ABI: '1',", "PF_BOOT_ABI: '2',"],
  'B8: PF_*TEST* variables reach stage 1': ["filter(([k]) => !/^PF_\\w*TEST/.test(k) || own(k))", 'filter(() => true)'],
  'B4: offline revert keeps an unverified FROM as the foster': ["      try { verifyRelease(img, dirOf(from), from.version); } catch (error) { if (!(error instanceof Failure)) throw error; return refuse('revert-target-invalid'); }\n", ''],
  // The dev.26 set (lanes/D26-dist/MS0/mutate.mjs), unchanged:
  'remove signature check': ['if (signature.length !== 64 || !verify(null, bytes, img.key, signature)) fail', 'if (signature.length !== 64) fail'],
  'remove watchdog': ["if (now - c.lastLine >= T.watchdog) { c.reason = 'watchdog'; break; }", ''],
  'rename before fsync in W': [
    "try { writeSync(fd, `${JSON.stringify(value)}\\n`); fsyncSync(fd); trace('fsync', temp); } finally { closeSync(fd); }\n    step(`before ${name} ${value.phase ?? ''}`);\n    renameSync(temp, at(`${name}.json`));\n    trace('rename', at(`${name}.json`));",
    "try { writeSync(fd, `${JSON.stringify(value)}\\n`); } finally { closeSync(fd); }\n    step(`before ${name} ${value.phase ?? ''}`);\n    renameSync(temp, at(`${name}.json`));\n    trace('rename', at(`${name}.json`));\n    fsyncPath(at(`${name}.json`));"],
  'no directory fsync in W': ["    trace('rename', at(`${name}.json`));\n    fsyncPath(C);", "    trace('rename', at(`${name}.json`));"],
  'transition trial before selection pending (X4 order)': [
    "    saveSelection({ ...sel, pending: ref(t.to) });\n    next = writeTransition(t, { phase: 'trial', trialStartedAt: iso() });",
    "    next = writeTransition(t, { phase: 'trial', trialStartedAt: iso() });\n    saveSelection({ ...sel, pending: ref(t.to) });"],
  'commit: transition committed before selection (X7 order)': [
    "  if (!selectionDone) saveSelection({ current: ref(t.to), previous: back ? null : ref(t.from), pending: null });\n  const next = writeTransition(t, { phase: 'committed' });",
    "  const next = writeTransition(t, { phase: 'committed' });\n  if (!selectionDone) saveSelection({ current: ref(t.to), previous: back ? null : ref(t.from), pending: null });"],
  'remove pgid kill (signal the leader only)': [
    "const groupGone = pgid => { try { process.kill(-pgid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };\nconst signal = (pgid, name) => { try { process.kill(-pgid, name); } catch { /* already gone */ } };",
    "const groupGone = pgid => { try { process.kill(pgid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };\nconst signal = (pgid, name) => { try { process.kill(pgid, name); } catch { /* already gone */ } };"],
  'remove legacy allowlist': ['if (id && legacy.includes(id) && pf?.isFile() && pf.size > 0) return { legacy: true };', 'if (id && pf?.isFile() && pf.size > 0) return { legacy: true };'],
  'remove tree digest comparison': ["if (Object.keys(ROOTS).some(c => trees[c] !== signed[c])) fail('release-tree-mismatch');", ''],
  'remove READY cap': ["if (!c.ready && now - c.start >= T.readyCap) { c.reason = 'ready-timeout'; break; }", ''],
  'no fallback (crash loop always holds)': ["const plan = tryFallback(reason === 'verify' ? 'release-rejected' : 'crash-loop');", 'const plan = null;'],
};
const only = process.argv[2];
const work = mkdtempSync(join(tmpdir(), 'pf-boot-mutate-'));
const tests = () => spawnSync('unshare', ['-n', 'sh', '-c', 'ip link set lo up && exec "$@"', 'sh', process.execPath, '--test',
  '--test-concurrency=4', 'bootloader.test.mjs', 'bootloader.powerloss.test.mjs'], { cwd: boot, encoding: 'utf8', timeout: 1800000,
  env: { ...process.env, PF_BOOT_TEST_BOOTLOADER: join(work, 'bootloader.mjs') } });
const summary = {};
let survived = false;
try {
  for (const [name, [from, to]] of Object.entries(mutations)) {
    if (only && !name.includes(only)) continue;
    if (original.split(from).length !== 2) throw new Error(`mutation "${name}" does not match exactly once`);
    writeFileSync(join(work, 'bootloader.mjs'), original.replace(from, to));
    const r = tests();
    const failing = [...new Set(r.stdout.split('\n').filter(l => /^\s*✖ /.test(l) && !/failing tests/.test(l))
      .map(l => l.replace(/^\s*✖ /, '').replace(/ \(\d+(\.\d+)?ms\)$/, '')))];
    summary[name] = { exit: r.status, failingCount: failing.length, failing: failing.slice(0, 6) };
    if (r.status === 0) survived = true;
    process.stderr.write(`${name}: exit ${r.status}, ${failing.length} failing\n`);
  }
  writeFileSync(join(work, 'bootloader.mjs'), original);
  summary['(unmutated copy)'] = { exit: tests().status };
} finally { rmSync(work, { recursive: true, force: true }); }
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
process.exitCode = survived || summary['(unmutated copy)']?.exit !== 0 ? 1 : 0;
