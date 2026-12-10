// Mutation checks for the Go stage 0 (internal/bootloader). Each mutation replaces one exact snippet of one source
// file through `go build -overlay` (the source tree is never edited), and both test files run against that binary
// (PF_BOOTLOADER_BIN, see test/harness.mjs) inside `unshare -n` with lo up. Every mutation must turn the tests red.
// Usage: node test/mutate.mjs [name-substring]   (prints a JSON summary; exit 1 if a mutation survived)
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const boot = join(dirname(fileURLToPath(import.meta.url)), '..');
const repo = join(boot, '..', '..', '..');
const source = join(repo, 'internal', 'bootloader');
const mutations = {
  'download: skip the signature check': ['verify.go', '!ed25519.Verify(img.key, body, signature)', 'false'],
  'download: accept another key id': ['verify.go', '|| key != img.keyID {', '|| key == "\\x00" {'],
  'download: accept another channel': ['verify.go', '!slices.Contains(allowed, channel) ||', '!slices.Contains(append(allowed, channel), channel) ||'],
  'install: skip the tree digests (light verification only)': ['install.go', 'verifyRelease(tree, release.payload.version, true)',
    'verifyRelease(tree, release.payload.version, false)'],
  'install: no fsync of releases/ after the rename': ['install.go', ' || fsyncPath(releases) != nil {', ' {'],
  'PF_BOOT_ABI 2': ['proc.go', '"PF_BOOT_ABI": "1"', '"PF_BOOT_ABI": "2"'],
  'PF_*TEST* variables reach stage 1': ['proc.go', 'if testVariable.MatchString(k) &&', 'if false &&'],
  'stage 1 runs on another Node than the release\'s': ['bootloader.go', 'return filepath.Join(dir, runtimeNode)',
    `return ${JSON.stringify(process.execPath)}`],
  'no runtime component': ['bootloader.go', '{"runtime", "runtime"}, ', ''],
  'remove watchdog': ['supervise.go', 'if now-c.lastLine >= T.watchdog {', 'if false {'],
  'remove READY cap': ['supervise.go', 'if !c.ready && now-c.start >= T.readyCap {', 'if false {'],
  'no fallback (crash loop always holds)': ['supervise.go', 'if p := tryFallback(why); p != nil {', 'if p := (*plan)(nil); p != nil {'],
  'remove tree digest comparison': ['verify.go', 'if trees[c.name] != signed[c.name] {', 'if trees[c.name] == "" {'],
  'rename before fsync in W': ['state.go', '\t\t\terr = f.Sync()\n\t\t\ttrace("fsync", temp)\n', '\t\t\terr = nil\n'],
  'no directory fsync in W': ['state.go', '\t\treturn fsyncPath(C)\n\t}()', '\t\treturn nil\n\t}()'],
  'transition trial before selection pending (X4 order)': ['supervise.go',
    '\t\tsaveSelection(&Selection{Current: sel.Current, Previous: sel.Previous, Pending: copyRef(t.To)})\n\t\tnext = writeTransition(t, map[string]any{"phase": "trial", "trialStartedAt": iso()})',
    '\t\tnext = writeTransition(t, map[string]any{"phase": "trial", "trialStartedAt": iso()})\n\t\tsaveSelection(&Selection{Current: sel.Current, Previous: sel.Previous, Pending: copyRef(t.To)})'],
  'commit: transition committed before selection (X7 order)': ['supervise.go',
    '\t\tsaveSelection(next)\n\t}\n\tnext := writeTransition(t, map[string]any{"phase": "committed"})',
    '\t\tdefer saveSelection(next)\n\t}\n\tnext := writeTransition(t, map[string]any{"phase": "committed"})'],
  'remove pgid kill (signal the leader only)': ['proc.go', 'syscall.Kill(-pid, syscall.SIGTERM)', 'syscall.Kill(pid, syscall.SIGTERM)'],
};
const only = process.argv[2];
const work = mkdtempSync(join(tmpdir(), 'pf-boot-mutate-'));
const build = overlay => {
  const config = join(work, 'overlay.json');
  writeFileSync(config, JSON.stringify({ Replace: overlay }));
  const r = spawnSync('go', ['build', '-overlay', config, '-o', join(work, 'bootloader'), './cmd/bootloader'],
    { cwd: repo, encoding: 'utf8', env: { ...process.env, GOWORK: 'off', CGO_ENABLED: '0' } });
  if (r.status !== 0) throw new Error(`go build failed: ${r.stderr}`);
};
const tests = () => spawnSync('unshare', ['-n', 'sh', '-c', 'ip link set lo up && exec "$@"', 'sh', process.execPath, '--test',
  '--test-concurrency=4', 'bootloader.test.mjs', 'bootloader.powerloss.test.mjs'], { cwd: boot, encoding: 'utf8', timeout: 2400000,
  env: { ...process.env, PF_BOOTLOADER_BIN: join(work, 'bootloader') } });
const summary = {};
let survived = false;
try {
  for (const [name, [file, from, to]] of Object.entries(mutations)) {
    if (only && !name.includes(only)) continue;
    const original = readFileSync(join(source, file), 'utf8');
    if (original.split(from).length !== 2) throw new Error(`mutation "${name}" does not match exactly once`);
    const mutated = join(work, file);
    writeFileSync(mutated, original.replace(from, to));
    build({ [join(source, file)]: mutated });
    const r = tests();
    const failing = [...new Set(r.stdout.split('\n').filter(l => /^\s*✖ /.test(l) && !/failing tests/.test(l))
      .map(l => l.replace(/^\s*✖ /, '').replace(/ \(\d+(\.\d+)?ms\)$/, '')))];
    summary[name] = { exit: r.status, failingCount: failing.length, failing: failing.slice(0, 6) };
    if (r.status === 0) survived = true;
    process.stderr.write(`${name}: exit ${r.status}, ${failing.length} failing\n`);
  }
  build({});
  summary['(unmutated build)'] = { exit: tests().status };
} finally { rmSync(work, { recursive: true, force: true }); }
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
process.exitCode = survived || summary['(unmutated build)']?.exit !== 0 ? 1 : 0;
