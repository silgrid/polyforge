import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { test } from '@playwright/test';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

/** Vite reads `port: 0` as its default 5173, so it runs as middleware. */
export async function viteHarness(entry: string, cacheDir: string) {
  const server = createHttpServer();
  await new Promise<void>((listening, failed) => {
    server.once('error', failed);
    server.listen(0, '127.0.0.1', listening);
  });
  const vite = await createServer({
    configFile: false,
    cacheDir: `${cacheDir}-${test.info().parallelIndex}`,
    optimizeDeps: { entries: [entry] },
    plugins: [react()],
    server: { middlewareMode: true, hmr: { server }, watch: null },
    logLevel: 'warn',
  });
  server.on('request', vite.middlewares);
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      await vite.close();
      server.closeAllConnections();
      await new Promise(closed => server.close(closed));
    },
  };
}

export function launcherHarness() {
  const launcher = { origin: '' };
  let server: Awaited<ReturnType<typeof viteHarness>> | undefined;
  test.beforeAll(async () => {
    server = await viteHarness('src/launcher/index.html', resolve(`.cache/vite-launcher-${process.env.CLIENT_FIXTURE_PORT}`));
    launcher.origin = server.origin;
  });
  test.afterAll(() => server?.close());
  return launcher;
}
