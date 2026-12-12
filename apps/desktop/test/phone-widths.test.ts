// carries: apps/desktop/playwright.config.ts, apps/desktop/test/mobile-*.spec.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// The list is Playwright's actual project selection, not an approximation of testMatch or test titles.
test('mobile tests run at 390; viewport-dependent cases also run at 360 and 412', { timeout: 30_000 }, t => {
  const root = join(import.meta.dirname, '..');
  // Into a file, not a pipe: Playwright ends with process.exit, which drops what a slow pipe reader has not taken yet
  // (a busy host lost the list's tail), while Node writes a file synchronously.
  const dir = mkdtempSync(join(tmpdir(), 'phone-widths-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = openSync(join(dir, 'list.txt'), 'w');
  try {
    execFileSync(process.execPath, [join(root, '..', '..', 'node_modules', 'playwright', 'cli.js'), 'test', '--list'],
      { cwd: root, stdio: ['ignore', out, 'inherit'], env: { ...process.env, CLIENT_BROWSER_WORKERS: '2' } });
  } finally {
    closeSync(out);
  }
  const listed = readFileSync(join(dir, 'list.txt'), 'utf8');
  assert.match(listed, /^Total: \d+ tests? in \d+ files?$/m, 'the whole list was read');
  const domains = new Map<string, string>();
  const seen = new Set<string>();
  for (const line of listed.split('\n').filter(row => row.startsWith('  ['))) {
    const match = /^  \[(desktop|phone-\d+)-ui-([a-z]+)\] › (.+?\.spec\.ts):/.exec(line);
    assert.ok(match, line);
    const [, device, domain, file] = match;
    assert.equal(file.split('/').pop()!.startsWith('mobile-'), device.startsWith('phone-'), line);
    assert.equal(domains.get(file) ?? domain, domain, line);
    domains.set(file, domain);
    assert.ok(!seen.has(line), line);
    seen.add(line);
  }
  const specs = readdirSync(join(root, 'test'), { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.spec.ts'));
  assert.deepEqual([...domains.keys()].sort(), specs.sort());
  for (const [file, domain] of Object.entries({ 'session.spec.ts': 'session', 'mobile-files.spec.ts': 'files',
    'settings.spec.ts': 'settings', 'work-items.spec.ts': 'workitem', 'aihub-dashboard.spec.ts': 'hub' })) {
    assert.equal(domains.get(file), domain, file);
  }
  const projects = new Map<string, Set<string>>();
  const unparsed: string[] = [];
  for (const line of listed.split('\n')) {
    const match = /^  \[(phone-\d+)-ui-[a-z]+\] › (mobile-[^:]+\.spec\.ts):\d+:\d+ › (.+)$/.exec(line);
    if (!match) {
      if (/^  \[phone-/.test(line)) unparsed.push(line);
      continue;
    }
    const [, project, file, title] = match;
    const key = `${file} › ${title}`;
    if (!projects.has(key)) projects.set(key, new Set());
    projects.get(key)!.add(project);
  }
  assert.deepEqual(unparsed, [], 'every listed phone test is classified');
  assert.ok(projects.size > 100, 'the phone suites are listed');
  const config = readFileSync(join(root, 'playwright.config.ts'), 'utf8');
  const names = /const phoneOnceSpecs = \[([^\]]+)\]/.exec(config)?.[1];
  assert.ok(names, 'the single-width file classification is declared');
  const once = new Set([...names.matchAll(/'([^']+)'/g)].map(([, name]) => `${name}.spec.ts`));
  for (const [key, selected] of projects) {
    const file = key.split(' › ', 1)[0];
    const oneWidth = once.has(file) || key.includes('@phone-390-only');
    assert.deepEqual([...selected].sort(), oneWidth ? ['phone-390'] : ['phone-360', 'phone-390', 'phone-412'], key);
  }
  for (const file of once) assert.ok([...projects.keys()].some(key => key.startsWith(`${file} › `)), `${file} must exist`);
  // Independent coverage anchors: these geometry/touch assertions must survive an accidentally added 390-only marker.
  // Each pair identifies a test by source file and the start of its title, not by its width tag or the config's file list.
  const geometry: [string, string][] = [
    ['mobile-first-screen', '工单: the list'],
    ['mobile-first-screen', '工作流: the list'],
    ['mobile-first-screen', 'AIHub: 运行态势'],
    ['mobile-chrome-height', 'the top bar and the session tab bar'],
    ['mobile-chrome-height', "the drawer's rows:"],
    ['mobile-chrome-height', 'a session tab is at most 140 px'],
    ['mobile-actions-chips', 'browser: the Harness, model and Effort pickers'],
    ['mobile-actions-chips', 'android: the Harness, model and Effort pickers'],
    ['mobile-actions-chips', 'ios: the Harness, model and Effort pickers'],
    ['mobile-actions-chips', "browser: the hidden action's position"],
    ['mobile-actions-chips', "android: the hidden action's position"],
    ['mobile-actions-chips', "ios: the hidden action's position"],
    ['mobile-terminal', '「选择文字」 shows the whole buffer'],
    ['mobile-terminal', 'a selection outlives the keyboard'],
    ['mobile-shell', 'the Android shell walks through memory:'],
    ['mobile-shell', 'the soft keyboard keeps the composer in view'],
    ['mobile-lazy-views', 'a chunk the host no longer has:'],
    ['mobile-settings', 'opened at a desktop page it says where to do that'],
    ['mobile-settings-detail', 'opened at a section of Harness with no Harness'],
    ['mobile-terminal', 'the key bar sends Esc, Tab'],
    ['mobile-terminal', 'a long press opens the terminal menu'],
    ['mobile-terminal', 'A−/A+ in the 44 px tab bar'],
    ['mobile-terminal', '设置 › 终端 › 主题 on a phone'],
    ['mobile-connection-bar', 'in the Android app the shell reports'],
    ['mobile-settings-detail', 'Harness lists Pi and Claude Code'],
    ['mobile-shell', 'the Android shell walks through sessions:'],
    ['mobile-shell', 'the Android shell walks through work items:'],
    ['mobile-shell', "the Android shell's top bar holds"],
    ['mobile-shell', 'at a tailnet address the top bar'],
    ['mobile-journey', 'the Android app: one walk through'],
    ['mobile-journey', 'one walk through hosts,'],
    ['mobile-theme-mist', 'on a phone 雾青 sits beside'],
    ['mobile-send-fast', 'on a phone the sent message shows at once'],
    ['mobile-send-fast', "on a phone a message refused by Claude's own turn"],
    ['mobile-composer-menus', 'on a phone / opens the command palette'],
    ['mobile-composer-menus', 'on a phone @ opens the file menu'],
    ['mobile-connection-bar', 'the HTTP/1.1 hint on a phone:'],
    ['mobile-session-activity', 'on a phone a session tab shows'],
    ['mobile-session-running', 'on a phone the 后台 button and its rows'],
    ['mobile-session-quiet', 'a turn woken 27 times'],
    ['mobile-files', 'in the phone app the files page goes tree'],
    ['mobile-settings', "every page fits the phone's width"],
    ['mobile-settings', "a row keeps a switch on its label's line"],
    ['mobile-settings-detail', '连接: a row goes in to its object'],
    ['mobile-settings-detail', "the list's rows say their page's value"],
    ['mobile-session-history-open', 'opening a session shows its shape at once'],
  ];
  for (const [file, title] of geometry) {
    const matches = [...projects.entries()].filter(([key]) => key.startsWith(`${file}.spec.ts › `)
      && key.includes(` › ${title}`));
    assert.equal(matches.length, 1, `${file}: ${title} must name one listed test`);
    assert.deepEqual([...matches[0][1]].sort(), ['phone-360', 'phone-390', 'phone-412'], `${file}: ${title}`);
  }
  // Width coverage alone is not enough: the quiet row must still assert zero height in the three-width case.
  const actions = readFileSync(join(root, 'test', 'mobile-actions-chips.spec.ts'), 'utf8');
  const touchCase = /test\(`\$\{shell\}: the hidden action's position[^]*?(?=\n  test\(|\n\})/.exec(actions)?.[0];
  assert.ok(touchCase, 'three-width hidden-action case must exist');
  assert.match(touchCase, /await expectTimes\(page, true\)/, 'quiet row height must be checked at all three widths');
  const times = readFileSync(join(root, 'test', 'actions-chips.ts'), 'utf8');
  assert.match(times, /export async function expectTimes\([^]*?actions\(page, value\)\.boundingBox\(\)\)\?\.height\s*\?\?\s*0[^]*?\.toBe\(0\)/,
    'expectTimes must still check quiet row height is zero');
  for (const file of readdirSync(join(root, 'test')).filter(file => /^mobile-.*\.spec\.ts$/.test(file))) {
    const source = readFileSync(join(root, 'test', file), 'utf8');
    for (const line of source.split('\n').filter(line => line.includes('@phone-390-only'))) {
      assert.match(line, /\btest\(['"`]/, `${file}: single-width marker must be on a test title`);
    }
    const marked = (source.match(/@phone-390-only/g) ?? []).length;
    const selected = [...projects.keys()].filter(key => key.startsWith(`${file} › `) && key.includes('@phone-390-only')).length;
    assert.ok(selected >= marked, `${file}: every single-width marker must select a test`);
  }
  assert.ok([...projects.keys()].some(key => key.includes('@phone-390-only')), 'individual tests are classified');
});
