import type { Page } from '@playwright/test';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { placeId } from './fixture.mjs';

export const work: string = placeId('/fixture/work');
export const side: string = placeId('/fixture/side');
export const twoWorkspaces = {
  workspaces: { list: ['work', 'side'].map(name => ({ path: `/fixture/${name}`, name, bindings: [] })) },
  sessions: [{ id: 'seed-claude', harness: 'claude', name: 'Claude 历史', cwd: '/fixture/side' }],
};

export type FileEndpoint = 'files' | 'file-preview' | 'file-image';
export type FileRequest = { id: string; endpoint: FileEndpoint; path: string | null; method: string };
export type Reply = { status?: number; json: unknown };

export const directory = (path: string) => ({ path, name: path.split('/').at(-1), kind: 'directory' });
export const file = (path: string) => ({ path, name: path.split('/').at(-1), kind: 'file' });
export const listing = (path: string, entries: ReturnType<typeof file>[], truncated = false) => ({ json: { path, entries, truncated } });
export const preview = (path: string, text: string, truncated = false, size = Buffer.byteLength(text)) =>
  ({ json: { path, text, truncated, size } });
export const image = (path: string, mime: string, bytes: Buffer) =>
  ({ json: { path, mime, data: bytes.toString('base64'), size: bytes.length } });

function fileReply({ id, endpoint, path, method }: FileRequest): Reply {
  if (method !== 'GET' || path === null) return { status: 400, json: { error: 'GET with a path query required' } };
  if (id === work) {
    if (endpoint === 'files') {
      if (path === '') return listing(path, [directory('docs'), directory('pi-web'), file('README.md')]);
      if (path === 'docs') return listing(path, [file('docs/upgrade.md'), file('docs/workstation.md')]);
      if (path === 'pi-web') return { status: 403, json: { error: 'Cannot access session file path.' } };
    } else if (endpoint === 'file-preview') {
      if (path === 'docs/upgrade.md') return preview(path, '# 升级说明\n\n首启记录、工作机命令及模型设置的修改见本次更新。');
      if (path === 'docs/workstation.md') return { status: 415, json: { error: 'Preview requires UTF-8 text.', size: 3_481 } };
      if (path === 'README.md') return preview(path, '<img src="/unexpected">\n真实预览内容', true, 400_000);
    }
  }
  if (id === side) {
    if (endpoint === 'files') {
      if (path === '') return listing(path, [directory('docs')], true);
      if (path === 'docs') return listing(path, [file('docs/upgrade.md'), file('docs/design brief #1.md')]);
    } else if (endpoint === 'file-preview') {
      if (path === 'docs/upgrade.md') return preview(path, '右侧窗格中的独立文件。');
      if (path === 'docs/design brief #1.md') return preview(path, '文件名包含空格和井号。');
    }
  }
  return { status: 404, json: { error: 'Fixture file not found' } };
}

export async function routeFiles(page: Page, override?: (request: FileRequest) => Promise<Reply | undefined>) {
  const requests: FileRequest[] = [];
  await page.route(/\/api\/sessions\/[^/?]+\/(?:files|file-preview|file-image)\?/, async route => {
    const url = new URL(route.request().url());
    const [, id, endpoint] = url.pathname.match(/^\/api\/sessions\/([^/]+)\/(files|file-preview|file-image)$/) ?? [];
    const request: FileRequest = {
      id: decodeURIComponent(id), endpoint: endpoint as FileEndpoint,
      path: url.searchParams.get('path'), method: route.request().method(),
    };
    requests.push(request);
    await route.fulfill(await override?.(request) ?? fileReply(request));
  });
  return requests;
}
