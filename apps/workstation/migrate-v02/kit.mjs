// The export skill as one published file: export-v02/SKILL.md and export-v02/export-v02.mjs in a plain ustar archive.
// The home page build (apps/site/build.mjs) publishes it at kitUrl(sha256); the host's 「数据迁移」 page builds the same
// bytes from its Bundle's copy of the two files and names that address and sha256 in its prompt, so the two must be
// byte-identical on every machine: no compression (zlib output differs across versions), fixed modes, owners and times.
// Node standard library only: the page build imports it from a source snapshot without node_modules.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The package format the published kit writes: export-v02.mjs FORMAT and manifest.schema.json's `format` agree. */
export const EXPORT_CONTRACT = 'pf-v02-export/2';
/** The public home page that serves the kit (apps/site/build.mjs --site-origin's default). */
export const KIT_SITE_ORIGIN = 'https://polyforge.silgrid.ai';
/** The kit's directory under the home page; a file there is named by its sha256, so it never changes once published. */
export const KIT_DIR = 'export-v02';
/** Archive member ← file under the migrate-v02 directory, in archive order. */
export const KIT_FILES = Object.freeze([['export-v02/SKILL.md', 'skills/export-v02/SKILL.md'], ['export-v02/export-v02.mjs', 'export-v02.mjs']]);

export const kitPath = sha256 => `${KIT_DIR}/${sha256}.tar`;
export const kitUrl = sha256 => `${KIT_SITE_ORIGIN}/${kitPath(sha256)}`;

function header(name, size) {
  const block = Buffer.alloc(512);
  if (Buffer.byteLength(name) > 100) throw new Error(`kit member name too long: ${name}`);
  block.write(name, 0, 100, 'utf8');
  block.write('0000644\0', 100);
  block.write('0000000\0', 108);
  block.write('0000000\0', 116);
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  block.write('00000000000\0', 136);
  block.fill(' ', 148, 156);
  block.write('0', 156);
  block.write('ustar\0', 257);
  block.write('00', 263);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return block;
}

/** The kit built from the migrate-v02 directory `dir`: its bytes and their sha256 (lowercase hex). */
export function exportKit(dir) {
  const blocks = [];
  for (const [name, source] of KIT_FILES) {
    const body = readFileSync(join(dir, source));
    blocks.push(header(name, body.length), body, Buffer.alloc((512 - body.length % 512) % 512));
  }
  const bytes = Buffer.concat([...blocks, Buffer.alloc(1024)]);
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}
