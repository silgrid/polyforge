// carries: packages/ui/src/kit/after-outage.ts, packages/ui/src/hub/ProjectSettings.tsx, packages/ui/src/settings/settings/workstation-connections-client.ts
import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { resolve } from 'node:path';
import { buildSync } from 'esbuild';

const script = buildSync({
  write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' },
  stdin: { loader: 'tsx', resolveDir: resolve('test'), contents: `
    import { createRoot } from 'react-dom/client';
    import { useState } from 'react';
    import { useProjectSettings } from '../../../packages/ui/src/hub/ProjectSettings.tsx';
    import { connectionLink } from '../../../packages/ui/src/kit/connection-status.ts';
    import { InlineField } from '../../../packages/ui/src/kit/settings/inline.tsx';
    import { ReadState } from '../../../packages/ui/src/kit/settings/ui.tsx';
    import { useWorkstationConnections } from '../../../packages/ui/src/settings/settings/workstation-connections-client.ts';
    window.link = connectionLink('browser');
    function Project() {
      const [project, setProject] = useState('甲');
      const [revision, setRevision] = useState(0);
      const state = useProjectSettings('hub', project, revision);
      return <>
        <button onClick={() => setProject('乙')}>换项目</button>
        <button onClick={() => setRevision(value => value + 1)}>刷新</button>
        <ReadState loading={state.loading && !state.record} error={state.error} onRetry={state.reload} what="项目设置" />
        {state.record && <InlineField label="工作流" value={state.record.settings.default_workflow ?? ''}
          onSave={value => state.save(settings => ({ ...settings, default_workflow: value }))} />}
      </>;
    }
    function Connections() {
      const { rows, error } = useWorkstationConnections('host', true);
      return <><output aria-label="连接">{rows ? rows.map(row => row.name).join(' ') : '读取中'}</output>{error && <p role="alert">{error}</p>}</>;
    }
    createRoot(document.querySelector('main')).render(location.hash ? <Connections /> : <Project />);
  ` },
}).outputFiles[0].text;

const field = (page: Page) => page.getByRole('textbox', { name: '工作流' });
const settings = (workflow: string, rev = '1') => ({ json: { settings: { default_workflow: workflow }, settings_rev: rev, file: 'f' } });
const online = (page: Page, up: boolean) => page.evaluate(value => {
  const { link } = window as unknown as { link: { up(): void; down(): void } };
  if (value) link.up(); else link.down();
}, up);

async function open(page: Page, answer: (route: Route, url: URL) => Promise<void> | void, hash = '') {
  await page.route('https://station.invalid/**', route => {
    const url = new URL(route.request().url());
    return url.pathname.startsWith('/api/') ? answer(route, url) : route.fulfill({ contentType: 'text/html', body: '<main></main>' });
  });
  await page.goto(`https://station.invalid/${hash}`);
  await page.addScriptTag({ content: script });
}

test('opened offline a page shows no error and reads by itself once the connection is back', async ({ page }) => {
  let down = true;
  await open(page, route => down ? route.abort('internetdisconnected')
    : route.fulfill({ json: { connections: [{ id: 'c', version: '1', name: '网关' }] } }), '#connections');
  await online(page, false);
  await page.waitForTimeout(300);
  await expect(page.getByRole('status', { name: '连接' })).toHaveText('读取中');
  await expect(page.getByRole('alert')).toHaveCount(0);
  down = false;
  await online(page, true);
  await expect(page.getByRole('status', { name: '连接' })).toHaveText('网关');
});

test('a refused read says why, and 「重试」 reads again', async ({ page }) => {
  let refused = true;
  await open(page, route => route.fulfill(refused ? { status: 500, json: { error: '读不了' } } : settings('develop')));
  await expect(page.getByRole('alert')).toContainText('读不了');
  refused = false;
  await page.getByRole('button', { name: '重试' }).click();
  await expect(field(page)).toHaveValue('develop');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('another project\'s late answer is not shown', async ({ page }) => {
  let late!: () => void;
  const held = new Promise<void>(resolve => { late = resolve; });
  await open(page, async (route, url) => {
    const first = decodeURIComponent(url.pathname).includes('甲');
    if (first) await held;
    await route.fulfill(settings(first ? 'first' : 'second')).catch(() => undefined);
  });
  await page.getByRole('button', { name: '换项目' }).click();
  await expect(field(page)).toHaveValue('second');
  late();
  await page.waitForTimeout(300);
  await expect(field(page)).toHaveValue('second');
});

test('a connection that drops and returns reads nothing again and leaves the unsaved text', async ({ page }) => {
  let reads = 0;
  await open(page, route => { reads++; return route.fulfill(settings('develop')); });
  await field(page).fill('没保存的字');
  await online(page, false);
  await online(page, true);
  await page.waitForTimeout(300);
  await expect(field(page)).toHaveValue('没保存的字');
  expect(reads).toBe(1);
});

test('a read sent before a save does not come over it', async ({ page }) => {
  let late!: () => void, stored = 'develop', rev = 1;
  const held = new Promise<void>(resolve => { late = resolve; });
  let reads = 0;
  await open(page, async route => {
    const request = route.request();
    if (request.method() !== 'GET') {
      stored = request.postDataJSON().settings.default_workflow;
      return route.fulfill(settings(stored, String(++rev)));
    }
    const answer = settings(stored, String(rev));
    if (++reads === 2) await held;
    await route.fulfill(answer).catch(() => undefined);
  });
  await expect(field(page)).toHaveValue('develop');
  await page.getByRole('button', { name: '刷新' }).click();
  await expect.poll(() => reads).toBe(2);
  await field(page).fill('audit');
  await field(page).press('Enter');
  await expect.poll(() => stored).toBe('audit');
  late();
  await page.waitForTimeout(300);
  await expect(field(page)).toHaveValue('audit');
});
