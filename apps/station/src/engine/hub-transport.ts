import type { IncomingMessage } from 'node:http';
import { MAX_ANSWER_BYTES, type HubTransport, type HubExchange, type HubAnswer } from '@polyforge/hub';

// One keep-alive agent per scheme: node's global agent's settings (keep-alive, lifo, a 5 s idle timeout) but one idle
// connection a host. A station holds one call open at all times (the inbox long-poll), so a burst of concurrent calls
// (the auto-pull beside the heartbeat) leaves it at two connections, the bound the leak probe holds it to.
export const MaxIdleConnsPerHost = 1;
const agents = new Map<string, unknown>();

export const httpTransport: HubTransport = {
  async send(x: HubExchange): Promise<HubAnswer> {
    const mod = x.scheme === 'https' ? await import('node:https') : await import('node:http');
    const { request } = mod;
    let agent = agents.get(x.scheme) as InstanceType<typeof mod.Agent> | undefined;
    if (agent === undefined) {
      agent = new mod.Agent({ keepAlive: true, scheduling: 'lifo', timeout: 5000, maxFreeSockets: MaxIdleConnsPerHost });
      agents.set(x.scheme, agent);
    }
    const createGunzip = x.gzip ? (await import('node:zlib')).createGunzip : null;
    const req = request({
      protocol: x.scheme + ':',
      hostname: x.hostname,
      port: x.port || undefined,
      method: x.method,
      path: x.requestURI,
      headers: x.headers as unknown as Record<string, string>,
      signal: x.signal,
      agent,
    });
    return new Promise<HubAnswer>((resolve, reject) => {
      req.on('error', reject);
      req.on('response', (res: IncomingMessage) => {
        const headers = res.headersDistinct as Record<string, string[]>;
        let stream: NodeJS.ReadableStream = res;
        let gz: NodeJS.ReadWriteStream & { destroy(): void } | null = null;
        if (createGunzip && (headers['content-encoding']?.[0] ?? '').toLowerCase() === 'gzip') {
          gz = createGunzip();
          res.pipe(gz);
          stream = gz;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        let rawSeen = 0;
        let done = false;
        const finish = (err?: Error) => {
          if (done) return;
          done = true;
          if (err) {
            // an empty gzip body reads as no body (Go's gzipReader answers io.EOF)
            if (gz && rawSeen === 0) return resolve({ status: res.statusCode ?? 0, headers, body: Buffer.alloc(0) });
            res.destroy();
            return reject(err);
          }
          resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks, size) });
        };
        res.on('data', (c: Buffer) => (rawSeen += c.length));
        res.on('error', finish);
        stream.on('error', (e: Error) => finish(e));
        stream.on('data', (c: Buffer) => {
          if (done) return;
          const room = MAX_ANSWER_BYTES - size;
          if (c.length >= room) {
            chunks.push(c.subarray(0, room));
            size += room;
            finish();
            res.destroy();
            gz?.destroy();
            return;
          }
          chunks.push(c);
          size += c.length;
        });
        stream.on('end', () => finish());
      });
      req.end(x.body ?? undefined);
    });
  },
};
