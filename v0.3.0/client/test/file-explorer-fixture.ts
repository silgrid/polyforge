import type { Page } from '@playwright/test';

export type FileRequest = { id: string; endpoint: 'files' | 'file-preview'; path: string | null; method: string };
type Reply = { status?: number; json: unknown };

const directory = (path: string) => ({ path, name: path.split('/').at(-1), kind: 'directory' });
const file = (path: string) => ({ path, name: path.split('/').at(-1), kind: 'file' });
const listing = (path: string, entries: ReturnType<typeof file>[], truncated = false) => ({ json: { path, entries, truncated } });
export const preview = (path: string, text: string, truncated = false) => ({ json: { path, text, truncated } });

function fileReply({ id, endpoint, path, method }: FileRequest): Reply {
  if (method !== 'GET' || path === null) return { status: 400, json: { error: 'GET with a path query required' } };
  if (id === 'seed-pi') {
    if (endpoint === 'files') {
      if (path === '') return listing(path, [directory('docs'), directory('pi-web'), file('README.md')]);
      if (path === 'docs') return listing(path, [file('docs/upgrade.md'), file('docs/workstation.md')]);
      if (path === 'pi-web') return { status: 403, json: { error: '工作站拒绝读取 pi-web。' } };
    } else {
      if (path === 'docs/upgrade.md') return preview(path, '# 升级说明\n\n首启记录、工作机命令及模型设置的修改见本次更新。');
      if (path === 'docs/workstation.md') return { status: 415, json: { error: '此文件无法预览为文本。' } };
      if (path === 'README.md') return preview(path, '<img src="/unexpected">\n真实预览内容', true);
    }
  }
  if (id === 'seed-claude') {
    if (endpoint === 'files') {
      if (path === '') return listing(path, [directory('docs')], true);
      if (path === 'docs') return listing(path, [file('docs/upgrade.md'), file('docs/design brief #1.md')]);
    } else {
      if (path === 'docs/upgrade.md') return preview(path, '右侧窗格中的独立文件。');
      if (path === 'docs/design brief #1.md') return preview(path, '文件名包含空格和井号。');
    }
  }
  return { status: 404, json: { error: 'Fixture file not found' } };
}

export async function routeFiles(page: Page, override?: (request: FileRequest) => Promise<Reply | undefined>) {
  const requests: FileRequest[] = [];
  await page.route(/\/api\/sessions\/[^/?]+\/(?:files|file-preview)\?/, async route => {
    const url = new URL(route.request().url());
    const [, id, endpoint] = url.pathname.match(/^\/api\/sessions\/([^/]+)\/(files|file-preview)$/) ?? [];
    const request: FileRequest = {
      id: decodeURIComponent(id), endpoint: endpoint as FileRequest['endpoint'],
      path: url.searchParams.get('path'), method: route.request().method(),
    };
    requests.push(request);
    await route.fulfill(await override?.(request) ?? fileReply(request));
  });
  return requests;
}
