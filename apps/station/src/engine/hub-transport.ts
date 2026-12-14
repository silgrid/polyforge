import type { IncomingMessage } from 'node:http';
import { decodeAnswer, type HubTransport, type HubExchange, type HubAnswer } from '@polyforge/hub';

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
        // the raw answer is collected whole and handed to the hub client's own decoder: the gzip
        // handling, the empty-gzip-is-no-body rule and the 32 MiB cut live in one place
        const headers = res.headersDistinct as Record<string, string[]>;
        const chunks: Buffer[] = [];
        let size = 0;
        let done = false;
        const finish = (err?: Error) => {
          if (done) return;
          done = true;
          if (err) {
            res.destroy();
            return reject(err);
          }
          resolve(decodeAnswer(res.statusCode ?? 0, headers, Buffer.concat(chunks, size), x.gzip));
        };
        res.on('error', finish);
        res.on('data', (c: Buffer) => {
          if (done) return;
          chunks.push(c);
          size += c.length;
        });
        res.on('end', () => finish());
      });
      req.end(x.body ?? undefined);
    });
  },
};
