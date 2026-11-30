import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const imageRef = /^[a-zA-Z0-9][a-zA-Z0-9._/@:-]{0,511}$/;
const imageID = /^sha256:[a-f0-9]{64}$/;
const platform = 'linux/arm64';

async function exportSeed(image, destination) {
  if (!imageRef.test(image)) throw new Error('Expected a Docker image reference.');
  const { stdout } = await exec('docker', ['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', image], {
    timeout: 15_000, maxBuffer: 4096,
  });
  const [imageId, actualPlatform, extra] = stdout.trim().split(/\s+/);
  if (!imageID.test(imageId) || actualPlatform !== platform || extra) {
    throw new Error('The seed image must have a valid Docker image ID and be linux/arm64.');
  }

  const output = resolve(destination);
  await mkdir(output, { mode: 0o700 });
  const archive = join(output, 'seed.tar');
  const manifest = join(output, 'seed-manifest.json');
  try {
    // Export the inspected ID so a tag changing during export cannot select another image.
    await exec('docker', ['image', 'save', '--output', archive, imageId], { timeout: 10 * 60_000, maxBuffer: 32_768 });
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    await writeFile(manifest, JSON.stringify({ sha256: hash.digest('hex'), imageId, platform }, null, 2) + '\n', { mode: 0o600 });
    return { archive, manifest };
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

const [image, destination, ...extra] = process.argv.slice(2);
try {
  if (!image || !destination || extra.length) throw new Error('Usage: node export-seed.mjs IMAGE NEW_OUTPUT_DIRECTORY');
  console.log(JSON.stringify(await exportSeed(image, destination)));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Could not export the workstation seed.');
  process.exitCode = 1;
}
