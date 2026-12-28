// Loaded with `node --import` before the station's src.ts: a free loopback port of its own, as a fixed one breaks tests that keep
// one station alive while another starts. src.ts stays the argv's last element: the harness knows the engine process by it.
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
