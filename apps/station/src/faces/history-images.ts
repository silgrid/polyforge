import { readHistoryImage } from '@polyforge/session/service';
import { HttpError } from '../http.ts';
import type { PageHandler } from './page.ts';

export function sessionImageRoute(path: (id: string, name: string) => string | undefined): PageHandler {
  return async ({ params, req, res, verify }) => {
    const { id, name } = params;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new HttpError(404, 'Not found.');
    const { bytes, mime } = await readHistoryImage(path, id, name);
    verify();
    const etag = `"${name.slice(0, 64)}"`;
    const headers = { etag, 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers).end();
      return;
    }
    res.writeHead(200, { ...headers, 'content-type': mime, 'content-length': String(bytes.length) });
    res.end(req.method === 'HEAD' ? undefined : bytes);
  };
}
