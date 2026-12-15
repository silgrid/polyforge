// carries: apps/desktop/test/tsnode-login-main.cjs
// Runs the real-Electron proxy-login check (tsnode-login-main.cjs) against a local Electron binary: a loopback stub
// proxy, one hidden window, nothing outside this machine. Prints the fixture's FINDINGS line; its exit code is this
// script's. Electron's GUI needs a display, so on a headless Linux this runs under xvfb-run.
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const executable = process.env.CLIENT_FIXTURE_ELECTRON;
if (!executable) { console.error('Set CLIENT_FIXTURE_ELECTRON to a local Electron binary (loopback-only test).'); process.exit(2); }
const main = fileURLToPath(new URL('./tsnode-login-main.cjs', import.meta.url));
const headless = process.platform === 'linux' && !process.env.DISPLAY;
const command = headless ? 'xvfb-run' : executable;
const args = headless ? ['-a', executable, '--no-sandbox', main] : [main];
const child = execFile(command, args, { timeout: 90_000 }, (error, stdout, stderr) => {
  for (const line of stdout.split('\n')) if (line.startsWith('FINDINGS ') || line.startsWith('fixture:')) console.log(line);
  for (const line of stderr.split('\n')) if (line.trim()) console.error(`stderr: ${line}`);
  process.exit(error ? 1 : 0);
});
await once(child, 'exit');
