import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import react from '@vitejs/plugin-react';
import { createServer } from 'vite';

/**
 * A spec's Vite dev server for one fixture page, as middleware on a port the system picks: suites that run at the same
 * time never race for a fixed port (Vite reads `port: 0` as its default 5173). The dependency scan of `entry` runs at
 * startup, so the first page does not wait for a reload after it.
 */
export async function viteHarness(entry: string, cacheDir: string) {
  const vite = await createServer({ configFile: false, cacheDir, optimizeDeps: { entries: [entry] },
    plugins: [react()], server: { middlewareMode: true, ws: false, watch: null }, logLevel: 'warn' });
  const server = createHttpServer(vite.middlewares);
  await new Promise<void>((listening, failed) => {
    server.once('error', failed);
    server.listen(0, '127.0.0.1', listening);
  });
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections();
      await new Promise(closed => server.close(closed));
      await vite.close();
    },
  };
}
