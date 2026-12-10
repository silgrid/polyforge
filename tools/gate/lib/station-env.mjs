// station-env.mjs: the launcher's stand-in for the release entry under the e2e harness (tools/gate/lib/e2e.sh, g4.sh):
// loaded with `node --import` before the workstation service's src.ts, it gives THIS station process a port of its
// own — a free loopback port, PF_STATION_PORT and PF_STATION_ORIGIN — the way the launcher picks one per start. A
// fixed port breaks tests that keep one station alive while another starts (TestV2M3EndSessionRecovery: EADDRINUSE,
// the service stops by design). src.ts stays the argv's last element, so the harness's isEngineArgv knows the process.
import { createServer } from 'node:net';

const port = await new Promise((resolve, reject) => {
  const s = createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const { port: p } = s.address();
    s.close(() => resolve(p));
  });
});
process.env.PF_STATION_PORT = String(port);
process.env.PF_STATION_ORIGIN = `http://127.0.0.1:${port}`;
process.env.PF_STATION_PASSWORD ||= 'gate-station';
