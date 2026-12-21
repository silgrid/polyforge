#!/usr/bin/env node
// Prints the next development version X.Y.Z-dev.YYYYMMDD.N for BASE DATE: one above the largest N the public dev
// channel already names for that base and date. A channel that cannot be read (offline, absent) starts at N = 1.
//   node tools/release/lib/dev-channel-version.mjs BASE YYYYMMDD
// PF_DEV_CHANNEL_ORIGIN overrides the origin (tests); default https://dl.polyforge.silgrid.ai.
import { parseReleasePayloadVersion } from '../../../packages/contract/src/release-order.mjs';

const ORIGIN = process.env.PF_DEV_CHANNEL_ORIGIN || 'https://dl.polyforge.silgrid.ai';
const PATHS = ['index.json', 'mac/manifest.json', 'linux-client/linux-amd64/manifest.json', 'android/manifest.json',
  'aihub/arm64/manifest.json', 'aihub/amd64/manifest.json',
  'bundle/linux-amd64/manifest.json', 'bundle/linux-arm64/manifest.json', 'bundle/darwin-arm64/manifest.json'];

async function versionAt(path) {
  const response = await fetch(`${ORIGIN}/channels/dev/${path}`, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) return;
  const envelope = await response.json();
  if (typeof envelope?.payload !== 'string') return;
  const payload = JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8'));
  return typeof payload?.version === 'string' ? payload.version : undefined;
}

const [base, date] = process.argv.slice(2);
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(base ?? '') || !/^[0-9]{8}$/.test(date ?? '')) {
  console.error('usage: dev-channel-version.mjs X.Y.Z YYYYMMDD');
  process.exit(2);
}
let max = 0;
const prefix = `${base}-dev.${date}.`;
for (const path of PATHS) {
  try {
    const version = await versionAt(path);
    if (parseReleasePayloadVersion(version)?.kind !== 'dev' || !version.startsWith(prefix)) continue;
    const rest = version.slice(prefix.length);
    if (/^[1-9][0-9]*$/.test(rest)) max = Math.max(max, Number(rest));
  } catch { /* a channel that cannot be read answers N = 1 */ }
}
process.stdout.write(`${prefix}${max + 1}\n`);
