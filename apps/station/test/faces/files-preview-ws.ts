// A WebSocket client small enough for the preview tests (preview.test.ts, preview-station.test.ts): the handshake over
// node:http, masked text frames out, text frames in. No dependency: the service has none.
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { Socket } from 'node:net';

export type Handshake =
  | { upgraded: true; status: 101; headers: IncomingHttpHeaders; socket: Socket; next(): Promise<string>; send(text: string): void }
  | { upgraded: false; status: number; headers: IncomingHttpHeaders; body: string };

/** Opens `path` on 127.0.0.1:`port` as a WebSocket with `headers` (Host, Cookie, Origin…); answers the refusal when it is one. */
export function openWebSocket(port: number, path: string, headers: Record<string, string>): Promise<Handshake> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers: {
      connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': randomBytes(16).toString('base64'), ...headers,
    } });
    req.on('upgrade', (res, socket, head) => {
      let pending = Buffer.from(head);
      const frames: string[] = [];
      const waiters: ((text: string) => void)[] = [];
      const take = () => {
        // Server frames are unmasked text; a payload of 126+ bytes carries a 16-bit length.
        while (pending.length >= 2) {
          let length = pending[1] & 127;
          let offset = 2;
          if (length === 126) {
            if (pending.length < 4) return;
            length = pending.readUInt16BE(2);
            offset = 4;
          }
          if (pending.length < offset + length) return;
          const text = pending.subarray(offset, offset + length).toString();
          pending = pending.subarray(offset + length);
          const waiter = waiters.shift();
          if (waiter) waiter(text);
          else frames.push(text);
        }
      };
      socket.on('data', chunk => {
        pending = Buffer.concat([pending, chunk]);
        take();
      });
      take();
      resolve({ upgraded: true, status: 101, headers: res.headers, socket,
        next: () => frames.length ? Promise.resolve(frames.shift()!) : new Promise(done => waiters.push(done)),
        send(text) {
          const payload = Buffer.from(text);
          if (payload.length >= 126) throw new RangeError('Test frames stay under 126 bytes.');
          const mask = randomBytes(4);
          socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, payload.map((byte, i) => byte ^ mask[i % 4])]));
        } });
    });
    req.on('response', res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ upgraded: false, status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end();
  });
}
