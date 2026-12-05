// A host whose session files the editor may change: previews name each whole file's version and whether it may be
// replaced, and PUT file-text replaces a file's text when If-Match names its version (or is *), as
// workstation/service/files.ts does (test/file-edit.test.ts there checks the real one).
import { createHash } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { file, listing, preview, routeFiles } from './file-explorer-fixture.ts';

export type HostFile = { text: string; writable?: boolean; truncated?: boolean; binary?: boolean };
export type Save = { path: string; text: string; match: string | null; status: number };

export const version = (text: string) => createHash('sha256').update(text).digest('hex');

/** Routes the seeded Pi session's files to `files` (changed in place by saves and by the test, as another writer). */
export async function editableHost(page: Page, files: Record<string, HostFile>) {
  const saves: Save[] = [];
  await routeFiles(page, async ({ id, endpoint, path }) => {
    if (id !== 'seed-pi' || path === null) return;
    if (endpoint === 'files' && path === '') return listing('', Object.keys(files).sort().map(file));
    const found = endpoint === 'file-preview' ? files[path] : undefined;
    if (!found) return;
    if (found.binary) return { status: 415, json: { error: 'Preview requires UTF-8 text.', size: 2_048 } };
    if (found.truncated) return preview(path, found.text, true, 300 * 1024);
    return { json: { path, text: found.text, truncated: false, size: Buffer.byteLength(found.text), version: version(found.text),
      writable: found.writable ?? true } };
  });
  await page.route(/\/api\/sessions\/[^/?]+\/file-text\?/, async route => {
    const request = route.request();
    const path = new URL(request.url()).searchParams.get('path') ?? '';
    const text = request.postDataBuffer()?.toString('utf8') ?? '';
    const match = request.headers()['if-match'] ?? null;
    const found = files[path];
    const status = request.method() !== 'PUT' ? 405 : !found ? 404 : match !== '*' && match !== `"${version(found.text)}"` ? 412 : 200;
    saves.push({ path, text, match, status });
    if (status !== 200) return route.fulfill({ status, json: { error: status === 412 ? 'Session file changed since it was read.' : 'Refused.' } });
    found.text = text;
    return route.fulfill({ json: { path, version: version(text), size: Buffer.byteLength(text) } });
  });
  return saves;
}

/**
 * The editor in `view` against its line numbers: the gutter's right edge; where the text's first column starts, in the
 * highlighted layer and in the textarea (the caret's); how many rows the layer's text takes; and what is on top halfway
 * across the gutter on line `line` (1-based, in sight) — 'gutter' when the numbers cover text scrolled sideways under them.
 */
export async function gutterEdges(view: Locator, line: number) {
  return view.locator('.file-editor').evaluate((editor, line) => {
    const gutter = editor.querySelector('.file-code-gutter')!.getBoundingClientRect();
    const layer = editor.querySelector('.file-editor-layer')!;
    const start = (element: Element) => element.getBoundingClientRect().left + parseFloat(getComputedStyle(element).paddingLeft);
    const style = getComputedStyle(layer);
    const height = parseFloat(style.lineHeight);
    const top = layer.getBoundingClientRect().top + parseFloat(style.paddingTop);
    const hit = document.elementFromPoint(gutter.left + gutter.width / 2, top + (line - .5) * height);
    return {
      gutter: gutter.right, text: start(layer), caret: start(editor.querySelector('textarea')!),
      rows: Math.round((layer.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) / height),
      onTop: hit?.closest('.file-code-gutter') ? 'gutter' : hit?.className ?? null,
    };
  }, line);
}
