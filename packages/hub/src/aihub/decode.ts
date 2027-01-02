export const MAX_ANSWER_BYTES = 32 << 20;

export interface HubAnswer {
  status: number;
  headers: Record<string, string[]>;
  body: Buffer;
}

export async function decodeAnswer(status: number, headers: Record<string, string[]>, raw: Buffer, gzip: boolean): Promise<HubAnswer> {
  let body = raw;
  if (gzip && (headers['content-encoding']?.[0] ?? '').toLowerCase() === 'gzip') {
    if (raw.length === 0) return { status, headers, body: Buffer.alloc(0) };
    const { createGunzip } = await import('node:zlib');
    body = await new Promise<Buffer>((resolve, reject) => {
      const gz = createGunzip();
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      gz.on('data', (c: Buffer) => {
        if (done) return;
        chunks.push(c);
        size += c.length;
        if (size >= MAX_ANSWER_BYTES) {
          done = true;
          gz.destroy();
          resolve(Buffer.concat(chunks, size));
        }
      });
      gz.on('error', (e) => {
        if (done) return;
        done = true;
        reject(e);
      });
      gz.on('end', () => {
        if (done) return;
        done = true;
        resolve(Buffer.concat(chunks, size));
      });
      gz.end(raw);
    });
  }
  return { status, headers, body: body.length > MAX_ANSWER_BYTES ? body.subarray(0, MAX_ANSWER_BYTES) : body };
}
