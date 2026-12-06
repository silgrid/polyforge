// Exports the Mac's host image (plan-v2 §3.1, F14): base.tar.zst (the image's saved archive, zstd) and base.json, the
// manifest start.mjs checks the archive against (kiri/README.md 「基础镜像与信任来源」). Since MACSPLIT (dev.31) the
// release's images step publishes them as the channel's base/arm64 file, which the Mac app downloads (no app carries it).
// The archive is the one BuildKit wrote while building the image (`buildx build --output type=docker,dest=…`, the
// images step), not a `docker image save`: an engine's save need not carry index.json (Kiri's own CLI does not; a host's docker wrapper completes it, polyforge#323),
// and the release reads the manifest digest there. It must be this image: one manifest.json entry whose config is the
// inspected ID, one manifest in index.json.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createZstdDecompress } from 'node:zlib';

const exec = promisify(execFile);
const imageRef = /^[a-zA-Z0-9][a-zA-Z0-9._/@:-]{0,511}$/;
const imageID = /^sha256:[a-f0-9]{64}$/;
const platform = 'linux/arm64';
// The Bundle's version rule (workstation/boot/CONTRACT.md §I1.3); start.mjs checks the same.
const versionPattern = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
// start.mjs's limits for the archive and its expanded tar.
const maxArchive = 2 * 1024 ** 3;
const maxRaw = 8 * 1024 ** 3;
const zstdLevel = '-19';

/** SHA-256 and byte count of `stream`'s bytes. */
async function digest(stream) {
  const hash = createHash('sha256');
  let size = 0;
  await pipeline(stream, async chunks => {
    for await (const chunk of chunks) {
      hash.update(chunk);
      size += chunk.length;
    }
  });
  return { sha256: hash.digest('hex'), size };
}

async function inspect(image) {
  const run = async (format, ref) => (await exec('docker', ['image', 'inspect', '--format', format, ref], {
    timeout: 15_000, maxBuffer: 65_536,
  })).stdout.trim();
  const [imageId, actualPlatform, extra] = (await run('{{.Id}} {{.Os}}/{{.Architecture}}', image)).split(/\s+/);
  if (!imageID.test(imageId ?? '') || actualPlatform !== platform || extra) {
    throw new Error('The base image must have a valid Docker image ID and be linux/arm64.');
  }
  // Read the labels of the inspected ID, so a tag moving meanwhile cannot mix two images.
  let labels;
  try { labels = JSON.parse(await run('{{json .Config.Labels}}', imageId)); }
  catch { labels = null; }
  const level = Number(labels?.['ai.silgrid.polyforge.base.level']);
  // The base label is how start.mjs finds its old images to collect; the level is the image's `requires.base` level.
  if (labels?.['ai.silgrid.polyforge.base'] !== '1' || !Number.isSafeInteger(level) || level < 1 ||
      String(level) !== labels['ai.silgrid.polyforge.base.level']) {
    throw new Error('The base image must carry the labels ai.silgrid.polyforge.base=1 and ai.silgrid.polyforge.base.level.');
  }
  // A seedless host image (kiri/Containerfile, boot/CONTRACT.md 附录 B1) names its stage 0 version; older ones do not.
  const stage0Label = labels['ai.silgrid.polyforge.stage0'];
  const stage0 = Number(stage0Label);
  if (stage0Label !== undefined && (!Number.isSafeInteger(stage0) || stage0 < 1 || String(stage0) !== stage0Label)) {
    throw new Error('The label ai.silgrid.polyforge.stage0 must be a positive integer.');
  }
  return { imageId, level, ...(stage0Label !== undefined && { stage0 }) };
}

/** The saved archive's manifest.json and index.json name exactly this one image. */
async function checkArchive(tar, imageId) {
  if (!(await stat(tar).catch(() => null))?.isFile()) throw new Error(`Cannot read the saved archive ${tar}.`);
  const read = async name => {
    try { return JSON.parse((await exec('tar', ['-xOf', tar, name], { timeout: 10 * 60_000, maxBuffer: 1024 * 1024 })).stdout); }
    catch { return null; }
  };
  const manifest = await read('manifest.json');
  if (!Array.isArray(manifest) || manifest.length !== 1 || manifest[0]?.Config !== `blobs/sha256/${imageId.slice('sha256:'.length)}`) {
    throw new Error('The saved archive is not this image: its manifest.json must name one image whose config is the image ID.');
  }
  const index = await read('index.json');
  if (!Array.isArray(index?.manifests) || index.manifests.length !== 1) {
    throw new Error('The saved archive has no index.json naming one image (export it with buildx --output type=docker,dest=FILE).');
  }
}

export async function exportBase(image, version, saved, destination) {
  if (!imageRef.test(image)) throw new Error('Expected a Docker image reference.');
  // VERSION is the image's own version: the release that built it (a seedless image carries no Bundle).
  if (version.length > 128 || !versionPattern.test(version)) throw new Error('Expected a Polyforge version such as 0.3.0-dev.26.');
  const { imageId, level, stage0 } = await inspect(image);
  const tar = resolve(saved);

  const output = resolve(destination);
  await mkdir(output, { mode: 0o700 });
  const archive = join(output, 'base.tar.zst');
  const manifest = join(output, 'base.json');
  try {
    // The archive of the inspected ID, so a tag changing meanwhile cannot select another image.
    await checkArchive(tar, imageId);
    const raw = await digest(createReadStream(tar));
    if (raw.size > maxRaw) throw new Error('The saved image is larger than start.mjs accepts.');
    await exec('zstd', ['-q', zstdLevel, '-T0', '--no-progress', '-o', archive, tar], { timeout: 30 * 60_000, maxBuffer: 65_536 });
    // start.mjs expands the archive with Node's zstd: the same decoder must give back the saved bytes.
    const expanded = await digest(createReadStream(archive).pipe(createZstdDecompress()));
    if (expanded.sha256 !== raw.sha256 || expanded.size !== raw.size) throw new Error('The zstd archive does not expand to the saved image.');
    const packed = await digest(createReadStream(archive));
    if (packed.size !== (await stat(archive)).size || packed.size > maxArchive) throw new Error('The base archive is larger than start.mjs accepts.');
    await writeFile(manifest, `${JSON.stringify({ schema: 1, platform, version, level, imageId,
      sha256: packed.sha256, size: packed.size, rawSize: raw.size, ...(stage0 && { stage0 }) }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    return { manifest, archive };
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  const [image, version, saved, destination, ...extra] = process.argv.slice(2);
  if (!image || !version || !saved || !destination || extra.length) {
    console.error('Usage: node export-base.mjs IMAGE VERSION SAVED_ARCHIVE NEW_OUTPUT_DIRECTORY');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(await exportBase(image, version, saved, destination)));
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'Could not export the base image.');
      process.exitCode = 1;
    }
  }
}
