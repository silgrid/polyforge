// Release gate 2b (lib/gates/envelopes.mjs; from REL6's envelopes-verify.mjs): every staged envelope verifies with the
// channel's live public key, as hosts verify it.
// Usage: node envelopes.mjs ENVELOPE_MJS PUBKEY KEY_ID CHANNEL VERSION UPLOAD_FILES_DIR
//   every *.json under UPLOAD_FILES_DIR/dl: verifyEnvelope with PUBKEY and KEY_ID; a payload's channel (when it names
//   one) is CHANNEL and its version (when it names one) VERSION. One PASS/FAIL line each; exit 0 = no FAIL and at least
//   one envelope.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createPublicKey } from 'node:crypto';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const [envelopeMjs, pemPath, keyId, channel, version, root] = process.argv.slice(2);
if (!root) { console.error('usage: envelopes.mjs ENVELOPE_MJS PUBKEY KEY_ID CHANNEL VERSION UPLOAD_FILES_DIR'); process.exit(2); }
const { verifyEnvelope } = await import(pathToFileURL(envelopeMjs).href);
const pub = createPublicKey(readFileSync(pemPath));
let pass = 0, fail = 0;
const walk = (d) => readdirSync(d).flatMap((n) => statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]);
let dl = [];
try { dl = walk(join(root, 'dl')).filter((f) => f.endsWith('.json')).sort(); } catch { /* no dl/: a site-only upload */ }
for (const f of dl) {
  try {
    const v = verifyEnvelope(readFileSync(f), pub, { keyId }).payload;
    if (v.channel !== undefined && v.channel !== channel) throw new Error(`channel ${v.channel}`);
    if (v.version !== undefined && v.version !== version) throw new Error(`version ${v.version}`);
    console.log(`PASS ${relative(root, f)} kind=${v.kind ?? '-'} version=${v.version ?? '-'}`); pass++;
  } catch (e) { console.log(`FAIL ${relative(root, f)}: ${e.message}`); fail++; }
}
console.log(`envelopes: pass=${pass} fail=${fail}`);
process.exit(fail || pass === 0 ? 1 : 0);
