import { existsSync, readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { availableParallelism, loadavg } from 'node:os';
import { delimiter, resolve } from 'node:path';
import { defineConfig } from '@playwright/test';
import { skipPassingShots } from './test/passing-shots.ts';

// One server and port block per worker slot; a spec's own servers sit at fixed offsets below SLOT_PORTS.

// Chromium under a non-UTF-8 locale saves a non-ASCII download name as "download"; LC_ALL masks LC_CTYPE.
const utf8 = (value: string | undefined) => /utf-?8/i.test(value ?? '');
if (!utf8(process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG)) {
  process.env.LC_CTYPE = 'C.UTF-8';
  if (process.env.LC_ALL) process.env.LC_ALL = 'C.UTF-8';
}
const SLOT_PORTS = 20;
const basePort = Number(process.env.CLIENT_FIXTURE_PORT || 31866);
const workers = Number(process.env.CLIENT_BROWSER_WORKERS)
  || Math.max(1, Math.min(8, Math.floor((availableParallelism() - loadavg()[0]) / 4)));
process.env.CLIENT_BROWSER_WORKERS = String(workers);
const slotPorts = Array.from({ length: workers }, (_, slot) => basePort + SLOT_PORTS * slot);
const slot = process.env.TEST_PARALLEL_INDEX === undefined ? undefined : Number(process.env.TEST_PARALLEL_INDEX);
if (slot !== undefined && slot >= workers) {
  throw new Error(`Playwright worker slot ${slot} has no fixture server (CLIENT_BROWSER_WORKERS=${workers}): raise CLIENT_BROWSER_WORKERS, not --workers`);
}
function waitForLanes(slot: number, paths: string, deadline: number) {
  const files = paths.split(delimiter).filter(Boolean);
  const timer = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    const missing = files.filter(file => !existsSync(file));
    if (!missing.length) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`Playwright worker slot ${slot} timed out waiting for ${missing.join(', ')}`);
    }
    Atomics.wait(timer, 0, 0, Math.min(1000, remaining));
  }
}
const lateAfter = process.env.CLIENT_BROWSER_LATE_AFTER;
const lateFromRaw = process.env.CLIENT_BROWSER_LATE_FROM?.trim();
const lateFrom = lateFromRaw ? Number(lateFromRaw) : 8;
if (lateAfter) {
  if (slot === undefined) process.env.CLIENT_BROWSER_LATE_DEADLINE = String(Date.now() + 600_000);
  else if (slot >= lateFrom) waitForLanes(slot, lateAfter, Number(process.env.CLIENT_BROWSER_LATE_DEADLINE));
}
const port = slotPorts[slot ?? 0];
if (slot !== undefined) process.env.CLIENT_FIXTURE_PORT = String(port);
function domain(file: string) {
  const name = file.split('/').pop()!.replace(/^mobile-/, '').replace(/\.spec\.ts$/, '');
  if (/^(session|history|composer|copy|edit-refusal|send|turn|pane|terminal|subagent|pool|dialog-source)/.test(name)) return 'session';
  if (/^(file|save-file|preview)/.test(name)) return 'files';
  if (/^(settings|shell-settings|git|github|harness|model)/.test(name)) return 'settings';
  if (/^(aihub|login)/.test(name)) return 'hub';
  if (/^(host|native|workstation|connection|debug)/.test(name)) return 'host';
  if (/^(work-item|task|actions-chips|rail-cards)/.test(name)) return 'workitem';
  if (/^(run-pane|ticket-answer|engine)/.test(name)) return 'execution';
  if (name === 'liaison' || name.startsWith('team-messages')) return 'messaging';
  if (name.startsWith('workspace')) return 'workspace';
  if (name.startsWith('workflow')) return 'workflow';
  if (name.startsWith('memory')) return 'memory';
  return 'kit';
}
const specs = readdirSync(resolve(__dirname, 'test'), { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.spec.ts')).sort();
const phoneOnceSpecs = ['mobile-back-at-start'];
const phoneOnce = new RegExp(`(?:mobile-(?:${phoneOnceSpecs.map(name => name.slice('mobile-'.length)).join('|')})\\.spec\\.ts|@phone-390-only)`);
const phoneAgent = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36';
const phone = (width: number) => ({
  name: `phone-${width}`, ...(width === 390 ? { grep: phoneOnce } : { grepInvert: phoneOnce }),
  use: { viewport: { width, height: 800 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: phoneAgent },
});
const fixtureLog = (slotPort: number) => resolve(`.cache/browser-fixture-${slotPort}.log`);
process.env.CLIENT_FIXTURE_LOGS = slotPorts.map(fixtureLog).join(delimiter);
// Built once by slot 0: a build in a beforeAll takes 15–25 s, too close to the hook's 30 s under load.
const fixtureAssets = resolve(`.cache/browser-fixture-${basePort}`);
process.env.CLIENT_FIXTURE_ASSETS = fixtureAssets;
process.env.CLIENT_WEB_BUILD = `http://127.0.0.1:${basePort}/__fixture/web-build`;
// This runner is already running, so a hook adds the source condition; what it starts gets the flag by NODE_OPTIONS.
const sourceCondition = '--conditions=source';
registerHooks({
  resolve: (specifier, context, next) =>
    next(specifier, context.conditions.includes('source') ? context : { ...context, conditions: [...context.conditions, 'source'] }),
});
const nodeOptions = (process.env.NODE_OPTIONS ?? '').split(/\s+/).filter(Boolean);
if (!nodeOptions.includes(sourceCondition)) process.env.NODE_OPTIONS = [...nodeOptions, sourceCondition].join(' ');
if (process.env.CLIENT_SHOTS !== '1') skipPassingShots();
const lastDomains = ['workspace', 'kit'];
const domains = new Set(specs.map(domain));
const longFirst = [...domains].reverse().filter(name => !lastDomains.includes(name));
export default defineConfig({
  testDir: './test',
  testMatch: '**/*.spec.ts',
  workers,
  reporter: [[process.env.CI ? 'dot' : 'list'], ['./test/failure-evidence-reporter.mjs']],
  use: {
    baseURL: `http://127.0.0.1:${port}`, browserName: 'chromium', viewport: { width: 1100, height: 740 },
    trace: 'retain-on-failure', screenshot: 'only-on-failure', video: 'retain-on-failure',
  },
  // The longest files last leave one worker alone for two minutes; the terminal tests go red while other checks run.
  projects: [...longFirst, ...lastDomains].flatMap(shard => {
    const files = specs.filter(file => domain(file) === shard);
    const projects = [{ name: 'desktop' }, phone(360), phone(390), phone(412)];
    return projects.flatMap(project => {
      const testMatch = files.filter(file => file.split('/').pop()!.startsWith('mobile-') === project.name.startsWith('phone-'))
        .map(file => `**/test/${file}`);
      return testMatch.length ? [{ ...project, name: `${project.name}-ui-${shard}`, testMatch }] : [];
    });
  }),
  webServer: slotPorts.map((slotPort, index) => ({
    command: 'exec node test/serve-fixture.mjs',
    env: { CLIENT_FIXTURE_PORT: String(slotPort), CLIENT_FIXTURE_ASSETS: fixtureAssets, CLIENT_FIXTURE_LOG: fixtureLog(slotPort),
      CLIENT_FIXTURE_BUILD: index === 0 ? '1' : '0' },
    url: `http://127.0.0.1:${slotPort}`,
  })),
});
