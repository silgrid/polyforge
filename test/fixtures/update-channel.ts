// The update channels as a packed station reads them, served by a test: the station's embedded key and key id become the
// test's, and its requests to the channels' origin go to the test's own server.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const embedded = { key: 'MCowBQYDK2VwAyEAMeU+v9J1JDrrLaf8wxqYqyK61NycOcQ6MymhNv8KeHo=', id: 'dev-1a312310322d2bf5' };

export function updateChannel() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const id = `dev-${createHash('sha256').update(der).digest('hex').slice(0, 16)}`;
  return {
    /** The signed manifest of `channel` that names the package `bytes` as `version`. */
    manifest(channel: string, version: string, bytes: Uint8Array): string {
      const payload = Buffer.from(JSON.stringify({ schema: 1, kind: 'native-host', channel, version, published: '2026-12-26T00:00:00Z',
        minClient: '0.3.0-rc.5', sha256: createHash('sha256').update(bytes).digest('hex') }));
      return JSON.stringify({ key: id, payload: payload.toString('base64'), signature: sign(null, payload, privateKey).toString('base64') });
    },
    /** Makes the built station under `dir` read the channels from `server` (`http://127.0.0.1:<port>`). */
    redirect(dir: string, server: string): void {
      const entry = join(dir, 'station.mjs'), built = readFileSync(entry, 'utf8');
      for (const text of Object.values(embedded)) if (!built.includes(text)) throw new Error(`the built station does not carry ${text}`);
      // A Response made here has no URL of its own, so the station takes it for the https one it asked for.
      writeFileSync(join(dir, 'update-channel.mjs'), `const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const { origin, pathname } = new URL(url);
  if (origin !== 'https://dl.polyforge.silgrid.ai') return real(url, init);
  const { body, status, headers } = await real(${JSON.stringify(server)} + pathname, init);
  return new Response(body, { status, headers });
};
`);
      writeFileSync(entry, `import './update-channel.mjs';\n${built.replaceAll(embedded.key, der.toString('base64')).replaceAll(embedded.id, id)}`);
    },
  };
}
