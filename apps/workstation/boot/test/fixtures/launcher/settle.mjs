// Fake stage 1 settle (bootloader.test.mjs): records how it was started, then follows
// $FAKE_DIR/settle-<PF_BOOT_VERSION>.json {"exit":CODE} or {"hang":true}; default exit 0. Never writes stdout.
import { appendFileSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

const env = process.env;
const stat = readFileSync('/proc/self/stat', 'utf8').split(') ')[1].split(' ');
appendFileSync(join(env.FAKE_DIR, 'settle.jsonl'), `${JSON.stringify({ node: env.FAKE_NODE ?? null, pid: process.pid, pgid: Number(stat[2]), argv: process.argv,
  umask: /^Umask:\s*(\d+)$/m.exec(readFileSync('/proc/self/status', 'utf8'))[1],
  cwd: process.cwd(), fd0: readlinkSync('/proc/self/fd/0'), fd3: (() => { try { return readlinkSync('/proc/self/fd/3'); } catch { return null; } })(),
  env: Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('PF_BOOT_') || /^PF_\w*TEST/.test(k) || k === 'PF_STATION_LAUNCHER')) })}\n`);
let plan = { exit: 0 };
try { plan = JSON.parse(readFileSync(join(env.FAKE_DIR, `settle-${env.PF_BOOT_VERSION}.json`), 'utf8')); } catch { /* default */ }
if (plan.hang) { process.on('SIGTERM', () => {}); setInterval(() => {}, 1 << 30); }
else process.exitCode = plan.exit;
