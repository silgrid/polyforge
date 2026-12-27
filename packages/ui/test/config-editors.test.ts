import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as Settings from '../src/settings/config-editors.tsx';

const bundle = (entry: string) => buildSync({
  entryPoints: [entry],
  bundle: true, jsx: 'automatic', external: ['react'], format: 'cjs', write: false, loader: { '.css': 'empty' },
}).outputFiles[0].text;
const exportsOf = (source: string) => {
  const module = { exports: {} };
  new Function('module', 'require', source)(module, createRequire(import.meta.url));
  return module.exports as Record<string, unknown>;
};
const { HostEditor, HubEditor } = exportsOf(bundle(new URL('../src/settings/config-editors.tsx', import.meta.url).pathname)) as typeof Settings;

test('host fields present the actual values including ordered model candidates and durations', () => {
  const html = renderToStaticMarkup(createElement(HostEditor, {
    snapshot: { value: { step_timeout: '1h30m', default_models: ['pi:demo', 'claude:fast'], max_jobs: 4 }, cas: 'v' },
  }));
  assert.match(html, /1h30m/);
  assert.match(html, /pi:demo\nclaude:fast/);
  assert.match(html, /value="4"/);
  assert.match(html, /readonly|data-readonly/);
});

test('hub details show the heartbeat and never a key they were given', () => {
  const value = { server: 'https://hub.invalid', heartbeat_every: '45s', api_key: 'never-display' };
  const html = renderToStaticMarkup(createElement(HubEditor, { snapshot: { value, cas: 'v' } }));
  assert.match(html, /45s/);
  assert.doesNotMatch(html, /never-display/);
});
