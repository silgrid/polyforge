import { lstatSync } from 'node:fs';
import { basename } from 'node:path';

const [zip, zipUrl, ...extraArgs] = process.argv.slice(2);
if (!zip || !zipUrl || extraArgs.length) {
  throw new Error('Usage: node scripts/client-releases.mjs <signed-zip> <https-zip-url>');
}

const filename = basename(zip);
const match = filename.match(/^polyforge-client_(\d+\.\d+\.\d+)_mac_arm64(?:-kiri(?:-bundled)?)?-signed\.zip$/);
if (!match || !lstatSync(zip, { throwIfNoEntry: false })?.isFile()) {
  throw new Error('Expected a local Polyforge Client macOS arm64 signed release ZIP.');
}
const url = new URL(zipUrl);
if (!/^https:\/\//i.test(zipUrl) || /[\s\\]/u.test(zipUrl) || url.username || url.password || url.search || url.hash ||
    !url.pathname.endsWith(`/${filename}`)) {
  throw new Error('Expected a direct HTTPS download URL with the same signed ZIP filename.');
}

const [, version] = match;
const feed = {
  currentRelease: version,
  releases: [{ version, updateTo: { version, url: url.href } }],
};
console.log(JSON.stringify(feed, null, 2));
