// carries: v0.3.0/workstation/kiri/enter-station.sh, v0.3.0/workstation/kiri/Containerfile
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./enter-station.sh', import.meta.url));
const read = name => readFile(new URL(name, import.meta.url), 'utf8');

// The Mac path: Kiri starts the image without --user or PF_STATION_USER, and the Mac app's update runs
// `docker exec ID node bundle.mjs check|upgrade` (client/src/main/local-workstation.ts) without --user, so both
// run as the image's user. Only the Linux installer's override starts the container as root.
test('the image runs as node; the root start is the Linux installer\'s alone', async () => {
  const lines = (await read('./Containerfile')).split('\n').filter(line => /^(USER|ENTRYPOINT|CMD) /.test(line));
  assert.deepEqual(lines.slice(-3), ['USER node', 'ENTRYPOINT ["/opt/polyforge/bootstrap/enter-station.sh"]',
    'CMD ["/opt/polyforge/bootstrap/boot-station.sh"]']);
  assert.doesNotMatch(await read('../compose.linux.yaml'), /^\s*user:/m);
  assert.match(await read('../install-workstation.sh'), /printf '%s\\n' '    user: "0:0"'/);
});

// The entrypoint replaces itself with the command (tini's child stays the bootstrap). As root with PF_STATION_USER it
// would rewrite this machine's /etc/passwd, so that branch is left to the image smokes.
test('without PF_STATION_USER, or started by another user than root, the command runs unchanged in its place', () => {
  const run = env => spawnSync('bash', [script, 'sh', '-c', 'printf "%s %s %s" "$$" "$(id -u)" "$*"', 'sh', 'a b', 'c'],
    { env: { PATH: process.env.PATH, HOME: '/nonexistent', ...env }, encoding: 'utf8' });
  const cases = [{}];
  if (process.getuid?.() !== 0) cases.push({ PF_STATION_USER: '1001:1001' }, { PF_STATION_USER: 'not-a-user' });
  for (const env of cases) {
    const result = run(env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${result.pid} ${process.getuid?.()} a b c`, JSON.stringify(env));
  }
});
