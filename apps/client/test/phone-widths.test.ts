// carries: apps/client/playwright.config.ts, apps/client/test/mobile-*.spec.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

// The list is Playwright's actual project selection, not an approximation of testMatch or test titles.
test('mobile tests run at 390; viewport-dependent cases also run at 360 and 412', { timeout: 30_000 }, () => {
  const root = join(import.meta.dirname, '..');
  const listed = execFileSync(process.execPath, [join(root, '..', '..', 'node_modules', 'playwright', 'cli.js'), 'test', '--list'],
    { cwd: root, encoding: 'utf8', env: { ...process.env, CLIENT_BROWSER_WORKERS: '2' } });
  const projects = new Map<string, Set<string>>();
  const unparsed: string[] = [];
  for (const line of listed.split('\n')) {
    const match = /^  \[(phone-\d+)\] › (mobile-[^:]+\.spec\.ts):\d+:\d+ › (.+)$/.exec(line);
    if (!match) {
      if (/^  \[phone-\d+\] › mobile-/.test(line)) unparsed.push(line);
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
    ['mobile-composer-menus', 'on a phone / opens the command palette'],
    ['mobile-composer-menus', 'on a phone @ opens the file menu'],
    ['mobile-connection-bar', 'the HTTP/1.1 hint on a phone:'],
    ['mobile-session-activity', 'on a phone a session tab shows'],
    ['mobile-session-running', 'on a phone the 后台 button and its rows'],
    ['mobile-session-quiet', 'a turn woken 27 times'],
    ['mobile-files', 'in the phone app the files page goes tree'],
    ['mobile-settings', "every page fits the phone's width"],
    ['mobile-settings', "a row keeps a switch on its label's line"],
    ['mobile-settings', '此主机 shows a separate host channel selector'],
    ['mobile-session-history-open', 'opening a session shows its shape at once'],
  ];
  for (const [file, title] of geometry) {
    const matches = [...projects.entries()].filter(([key]) => key.startsWith(`${file}.spec.ts › `)
      && key.split(' › ').at(-1)!.startsWith(title));
    assert.equal(matches.length, 1, `${file}: ${title} must name one listed test`);
    assert.deepEqual([...matches[0][1]].sort(), ['phone-360', 'phone-390', 'phone-412'], `${file}: ${title}`);
  }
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
