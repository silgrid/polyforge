#!/usr/bin/env node
// Writes zip-vectors.json: component ZIPs (base64) that stage 0's extractor (internal/bootloader extractZip) and stage
// 1's (launcher/zip.mjs) must both accept, with the tree they write, or both refuse (boot/CONTRACT.md §I2.4). The JSON
// is the shared truth; a regenerated file may differ in its deflate bytes only.
//   node make-zip-vectors.mjs
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipBytes } from '../zip-writer.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const ZIP_VECTORS_FILE = join(here, 'zip-vectors.json');

const file = (name, data = 'x', mode = 0o100644, more = {}) => ({ name, data, mode, ...more });
const dir = name => ({ name, mode: 0o40700, method: 'store' });

const accepted = [
  ['plain members: a directory entry, files with and without an exec bit, an empty stored file, a file without Unix bits, a UTF-8 name',
    'station', [dir('station/'), file('station/a.mjs', 'alpha\n'), file('station/run', '#!/bin/sh\n', 0o100755),
      file('station/sub/empty', '', 0o100644, { method: 'store' }), file('station/plain', 'no unix bits', 0), file('station/名字.txt', 'utf-8\n')],
    [['station/a.mjs', 0o600, 'alpha\n'], ['station/run', 0o700, '#!/bin/sh\n'], ['station/sub/empty', 0o600, ''],
      ['station/plain', 0o600, 'no unix bits'], ['station/名字.txt', 0o600, 'utf-8\n']]],
  ['bin/ holds pf (0700 whatever its bits) and pf.mjs', 'bin', [file('bin/pf', '#!/bin/sh\n'), file('bin/pf.mjs', '//\n')],
    [['bin/pf', 0o700, '#!/bin/sh\n'], ['bin/pf.mjs', 0o600, '//\n']]],
];

const refused = [
  ['a member outside the root', 'station', [file('web/x')]],
  ['a .. part', 'station', [file('station/../x')]],
  ['a . part', 'station', [file('station/./x')]],
  ['an empty part', 'station', [file('station//a')]],
  ['a backslash', 'station', [file('station/a\\b')]],
  ['a colon', 'station', [file('station/a:b')]],
  ['a control byte', 'station', [file('station/a\x01')]],
  ['DEL', 'station', [file('station/a\x7f')]],
  ['a symlink', 'station', [file('station/l', '/etc/passwd', 0o120777)]],
  ['a character device', 'station', [file('station/d', '', 0o020644)]],
  ['a directory mode on a file name', 'station', [file('station/f', 'x', 0o40755)]],
  ['the bare root as a file', 'station', [file('station')]],
  ['another file in bin/', 'bin', [file('bin/pf2', 'x', 0o100755)]],
  ['a directory in bin/', 'bin', [dir('bin/pf/')]],
  ['a nested bin/ member', 'bin', [file('bin/x/pf')]],
  ['a duplicate name', 'station', [file('station/a', 'x'), file('station/a', 'y')]],
  ['a directory and a file of one name', 'station', [dir('station/a/'), file('station/a')]],
  ['a name over 512 bytes', 'station', [file(`station/${'n'.repeat(510)}`)]],
  ['more than 32 parts', 'station', [file(`station/${Array(32).fill('p').join('/')}`)]],
  ['an encrypted member', 'station', [file('station/a', 'x', 0o100644, { flags: 1 })]],
  ['a compression method other than store or deflate', 'station', [file('station/a', 'x', 0o100644, { method: 'store', methodCode: 12 })]],
  ['a directory entry with a size', 'station', [{ name: 'station/d/', mode: 0o40700, method: 'store', data: 'x' }]],
  ['a CRC that does not match', 'station', [file('station/a', 'hello world', 0o100644, { crc: 1 })]],
  ['a size larger than the data', 'station', [file('station/a', 'hello', 0o100644, { size: 6 })]],
  ['more than the expanded limit (10 bytes)', 'station', [file('station/big', 'z'.repeat(100))], 10],
];

const cases = [
  ...accepted.map(([name, root, members, files]) => ({ name, root, ok: true, zip: zipBytes(members).toString('base64'),
    files: files.map(([path, mode, text]) => ({ path, mode, text })) })),
  ...refused.map(([name, root, members, limit]) => ({ name, root, ok: false, ...(limit ? { limit } : {}),
    zip: zipBytes(members).toString('base64') })),
];

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFileSync(ZIP_VECTORS_FILE, `${JSON.stringify({ contract: 'boot/CONTRACT.md §I2.4', limit: 512 * 1024 * 1024,
    generatedBy: 'boot/test/vectors/make-zip-vectors.mjs', cases }, null, 1)}\n`);
}
