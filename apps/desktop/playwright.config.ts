import { readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { availableParallelism, loadavg } from 'node:os';
import { delimiter, resolve } from 'node:path';
import { defineConfig } from '@playwright/test';
import { skipPassingShots } from './test/passing-shots.ts';

// Parallel slots: every Playwright worker has a fixture server of its own (a spec drives that server's state through
// /__fixture/reset, /__fixture/emit and the like, so two workers on one server would step on each other). The runner
// starts one server per slot, slot i on base + SLOT_PORTS·i, the base CLIENT_FIXTURE_PORT (default 31866); a spec's own
// servers sit on that slot's next ports (pwa-host +1, session-gap-stale +2, session-background-many +3,
// connection-offline +7, session-reply-replay +8, engine-down +11, session-turn-status +9,
// pool-hint +14 and +15, session-activity +16, host-cookie-ports +17 and +18;
// test/playwright-slots.test.ts keeps every offset below SLOT_PORTS), so a slot
// owns a block of SLOT_PORTS ports. The worker count is CLIENT_BROWSER_WORKERS, by default a quarter of the
// cores the 1-minute load leaves free, 1 to 8 (a conservative share of a shared machine); `--workers N` can only lower
// it, as there are only that many servers. Each worker runs this file once more with TEST_PARALLEL_INDEX set (its slot)
// and sees CLIENT_FIXTURE_PORT as its own server's port from then on, as do the specs it loads and what they spawn.
// Chromium under a non-UTF-8 locale (a shell or container without LANG) saves a non-ASCII download name as
// "download"; the specs must not depend on the caller's locale. Everything here inherits it: workers, the browsers
// they launch, the servers. LC_ALL masks LC_CTYPE, so a non-UTF-8 LC_ALL is replaced too.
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
const port = slotPorts[slot ?? 0];
if (slot !== undefined) process.env.CLIENT_FIXTURE_PORT = String(port);
// Viewport-dependent phone tests run at 360 and 412, the two ends (the breakpoints between them, 370, 390 and 400, lie
// between the two); state-only cases run at 390 alone, as does a spec that sets its own viewport size. phone-widths.test.ts
// pins both file and individual-test assignments.
function domain(file: string) {
  const name = file.split('/').pop()!.replace(/^mobile-/, '').replace(/\.spec\.ts$/, '');
  if (/^(session|history|composer|copy|edit-refusal|send|turn|pane|terminal|subagent|pool|dialog-source)/.test(name)) return 'session';
  if (/^(file|save-file|preview)/.test(name)) return 'files';
  if (/^(settings|shell-settings|git|github|harness|model)/.test(name)) return 'settings';
  if (/^(aihub|login)/.test(name)) return 'hub';
  if (/^(host|native|workstation|connection|debug)/.test(name)) return 'host';
  if (/^(work-item|task|actions-chips|rail-cards)/.test(name)) return 'workitem';
  if (/^(run-pane|ticket-answer|engine)/.test(name)) return 'execution';
  if (name.startsWith('team-messages')) return 'messaging';
  if (name.startsWith('workspace')) return 'workspace';
  if (name.startsWith('workflow')) return 'workflow';
  if (name.startsWith('memory')) return 'memory';
  return 'kit';
}
const specs = readdirSync(resolve(__dirname, 'test'), { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.spec.ts')).sort();
const phoneOnceSpecs = ['mobile-back-at-start', 'mobile-boot', 'mobile-edit-refusal', 'mobile-ios-shell'];
const phoneOnce = new RegExp(`(?:mobile-(?:${phoneOnceSpecs.map(name => name.slice('mobile-'.length)).join('|')})\\.spec\\.ts|@phone-390-only)`);
const phoneAgent = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36';
const phone = (width: number) => ({
  name: `phone-${width}`, ...(width === 390 ? { grep: phoneOnce } : { grepInvert: phoneOnce }),
  use: { viewport: { width, height: 800 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: phoneAgent },
});
// A failed test keeps its evidence in its output directory (README「失败证据」; --output picks the root, test-results/ by
// default): trace.zip, test-failed-*.png, video.webm, error-context.md, and from the reporter console.log (the browser's
// console and page errors) and fixture-server.log (its slot's requests while it ran); failure-index.json lists them all.
// Playwright keeps none of it for a passing test. The env variable also reaches the reporter when --reporter replaces the
// list here (--reporter=line,./test/failure-evidence-reporter.mjs).
const fixtureLog = (slotPort: number) => resolve(`.cache/browser-fixture-${slotPort}.log`);
process.env.CLIENT_FIXTURE_LOGS = slotPorts.map(fixtureLog).join(delimiter);
// The renderer as slot 0's web server builds it (test/serve-fixture.mjs), once before any spec runs; every slot's server
// serves it, and a spec that serves the page from a server of its own (a TLS origin, its own routes) serves these files
// too (test/fixture.mjs fixtureAssets) instead of building the renderer again in its beforeAll — a build of 15–25 s that
// crowded the hook's 30 s under load. The production web build is one a run too, made on the first ask (webBuild there).
const fixtureAssets = resolve(`.cache/browser-fixture-${basePort}`);
process.env.CLIENT_FIXTURE_ASSETS = fixtureAssets;
process.env.CLIENT_WEB_BUILD = `http://127.0.0.1:${basePort}/__fixture/web-build`;
// The host service that specs and their servers import (../station/src) runs the @polyforge/* packages from
// source, through their "source" export condition (packages/*/src), as `npm run test:unit` does with --conditions=source;
// a checkout builds no dist/. The runner is already running when it reads this file, so a resolve hook adds the
// condition to its own module resolution (it loads the specs to list them); everything it starts gets the flag through
// NODE_OPTIONS: the workers, the fixture server and the host servers specs spawn (conn-host-server.mjs). That scope is
// Playwright's own process tree. The real host service is started without the flag (F3), so a real Pi it spawns never
// inherits a --conditions flag; under Playwright the Pi and Claude Code are fakes, which may inherit it.
const sourceCondition = '--conditions=source';
registerHooks({
  resolve: (specifier, context, next) =>
    next(specifier, context.conditions.includes('source') ? context : { ...context, conditions: [...context.conditions, 'source'] }),
});
const nodeOptions = (process.env.NODE_OPTIONS ?? '').split(/\s+/).filter(Boolean);
if (!nodeOptions.includes(sourceCondition)) process.env.NODE_OPTIONS = [...nodeOptions, sourceCondition].join(' ');
if (process.env.CLIENT_SHOTS !== '1') skipPassingShots();
export default defineConfig({
  testDir: './test',
  testMatch: '**/*.spec.ts',
  workers,
  reporter: [[process.env.CI ? 'dot' : 'list'], ['./test/failure-evidence-reporter.mjs']],
  use: {
    baseURL: `http://127.0.0.1:${port}`, browserName: 'chromium', viewport: { width: 1100, height: 740 },
    trace: 'retain-on-failure', screenshot: 'only-on-failure', video: 'retain-on-failure',
  },
  projects: [...new Set(specs.map(domain))].flatMap(shard => {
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
