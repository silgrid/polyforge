import { readFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createPiMock } from './pi-web.mjs';

export async function listenMockHttps({ key, cert, host = '127.0.0.1', port = 8443, fixture = createPiMock() }) {
  const server = createServer({ key, cert }, fixture.handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}

async function main() {
  const usage = 'Usage: npm run mock:https -- --key TLS_KEY --cert TLS_CERT [--host 127.0.0.1] [--port 8443] [--ttl-ms 120000]';
  const { values } = parseArgs({ options: {
    key: { type: 'string' }, cert: { type: 'string' }, host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '8443' }, 'ttl-ms': { type: 'string', default: '120000' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log(usage);
    return;
  }
  const port = Number(values.port);
  const ttlMs = Number(values['ttl-ms']);
  if (!values.key || !values.cert || !Number.isInteger(port) || port < 1 || port > 65535
      || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error(usage);
  const [key, cert] = await Promise.all([readFile(values.key), readFile(values.cert)]);
  const fixture = createPiMock({ ttlMs, recordRequests: false });
  const server = await listenMockHttps({ key, cert, host: values.host, port, fixture });
  console.log('Serving the Pi Web fixture on %s:%d', values.host, server.address().port);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      server.close();
      server.closeAllConnections();
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
