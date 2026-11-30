import { readConfig } from './config.ts';
import { createStation } from './station.ts';

try {
  const config = readConfig({ ...process.env, PF_STATION_HOST: '127.0.0.1', PF_STATION_PORT: '30141' });
  if (config.origin.protocol !== 'http:' || config.origin.hostname !== '127.0.0.1') {
    throw new Error('The Kiri workstation requires a loopback HTTP origin.');
  }

  delete process.env.PF_STATION_PASSWORD;
  const [{ pi }, { claude }] = await Promise.all([import('./adapters/pi.ts'), import('./adapters/claude.ts')]);
  const { server, close } = createStation(config, { pi, claude });
  process.once('SIGINT', () => void close());
  process.once('SIGTERM', () => void close());
  server.once('error', () => {
    process.stderr.write('Could not listen on the Kiri workstation port.\n');
    process.exitCode = 1;
    void close();
  });
  // Container ingress is forwarded by Kiri. The launcher publishes it on host loopback.
  server.listen(config.port, '0.0.0.0');
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
