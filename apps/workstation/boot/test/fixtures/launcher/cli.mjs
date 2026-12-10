// Fake stage 1 CLI (bootloader.test.mjs): records the release Node that ran it (FAKE_NODE), argv, env, cwd, uid and umask, prints one line, exits $FAKE_CLI_EXIT.
// `revert` answers in the §I1.18.3 format with mode "online", as the real cli.mjs must.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const env = process.env;
appendFileSync(join(env.FAKE_DIR, 'cli.jsonl'), `${JSON.stringify({ node: env.FAKE_NODE ?? null, argv: process.argv, cwd: process.cwd(), uid: process.getuid(),
  umask: /^Umask:\s*(\d+)$/m.exec(readFileSync('/proc/self/status', 'utf8'))[1],
  env: Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('PF_BOOT_') || /^PF_\w*TEST/.test(k) || k === 'PF_STATION_LAUNCHER')) })}\n`);
if (process.argv[2] === 'revert') {
  process.stdout.write(`${JSON.stringify({ status: 'reverted', mode: 'online', reason: null,
    current: { version: env.FAKE_REVERT_VERSION ?? '0.0.0', id: process.argv[process.argv.indexOf('--to') + 1] } })}\n`);
} else process.stdout.write('fake-cli\n');
process.exitCode = Number(env.FAKE_CLI_EXIT ?? 0);
