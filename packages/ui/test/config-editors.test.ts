import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as Settings from '../src/settings/config-editors.tsx';
import type * as Workspace from '../src/workspace/workspace-editor.tsx';

const bundle = (entry: string) => buildSync({
  entryPoints: [entry],
  bundle: true, jsx: 'automatic', external: ['react'], format: 'cjs', write: false,
}).outputFiles[0].text;
const exportsOf = (source: string) => {
  const module = { exports: {} };
  new Function('module', 'require', source)(module, createRequire(import.meta.url));
  return module.exports as Record<string, unknown>;
};
const { HostEditor, HubEditor } = exportsOf(bundle(new URL('../src/settings/config-editors.tsx', import.meta.url).pathname)) as typeof Settings;
const { WorkspaceEditor } = exportsOf(bundle(new URL('../src/workspace/workspace-editor.tsx', import.meta.url).pathname)) as typeof Workspace;

test('host fields present the actual values including ordered model candidates and durations', () => {
  const html = renderToStaticMarkup(createElement(HostEditor, {
    snapshot: { value: { step_timeout: '1h30m', default_models: ['pi:demo', 'claude:fast'], max_jobs: 4 }, cas: 'v' },
  }));
  assert.match(html, /1h30m/);
  assert.match(html, /pi:demo\nclaude:fast/);
  assert.match(html, /value="4"/);
  assert.match(html, /disabled/);
});

test('hub details show the server and a blank password field even if given extra data', () => {
  const value = { server: 'https://hub.invalid', machine_id: 'demo', api_key: 'never-display' };
  const html = renderToStaticMarkup(createElement(HubEditor, { snapshot: { value, cas: 'v' } }));
  assert.match(html, /https:\/\/hub.invalid/);
  assert.match(html, /修改/);
  assert.match(html, /type="password"/);
  assert.doesNotMatch(html, /never-display/);
});

test('workspace details render bindings, step parameters, task models and human decisions', () => {
  const html = renderToStaticMarkup(createElement(WorkspaceEditor, {
    snapshot: { cas: 'v', value: { name: 'Test', project: { sample: {
      hub: 'main', task: { models: ['pi:task'] },
      step: { ship: { by: 'human', params: { mode: 'preview' } } },
    } } } },
    hubs: [{ name: 'main', projects: ['sample', 'lib'] }],
  }));
  assert.match(html, /sample/);
  assert.match(html, /pi:task/);
  assert.match(html, /ship/);
  assert.match(html, /preview/);
  assert.match(html, /人工/);
});
