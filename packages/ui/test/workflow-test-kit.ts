import { buildSync } from 'esbuild';
import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
let bundle: { js: string; css: string } | undefined;
export async function loadWorkflow(page: Page) {
  bundle ??= {
    js: buildSync({
      entryPoints: [resolve(import.meta.dirname, 'workflow-fixture.tsx')], bundle: true, format: 'iife',
      jsx: 'automatic', write: false, loader: { '.css': 'empty' },
    }).outputFiles[0].text,
    css: buildSync({
      entryPoints: [resolve(import.meta.dirname, '../src/workflow/workflow.css')], bundle: true, write: false,
    }).outputFiles[0].text,
  };
  await page.setContent('<main></main>');
  await page.addStyleTag({ content: bundle.css });
  await page.addScriptTag({ content: bundle.js });
}
