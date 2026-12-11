#!/usr/bin/env node
// result.mjs: the local gate's signed result. A result is plain text: the payload, then one line
// "signature <base64 of a 64-byte Ed25519 signature over the payload's bytes>". The payload's first line is the type
// marker MARKER, so a result can never pass as a release envelope (envelope.mjs reads only a JSON object payload) nor
// an envelope's payload as a result (verify requires the marker). The payload carries no path of the gate host:
// the toolchain and environment lines are bound by their sha256 only.
//
//   node result.mjs sign RECORD OUT < PRIVATE_KEY    the result of a gate record (tools/gate/lib/record.sh); the key on
//                                                    stdin only, never argv or a file path; OUT must not exist
//   node result.mjs payload RECORD                   the payload a record signs to
//   node result.mjs verify --public-key PEM --commit SHA [--groups TSV] [--release [--release-version V]] RESULT
//   node result.mjs comment RESULT                   the commit comment that carries RESULT (tools/gate/post.sh)
// Exit 0: done, or a verified eligible record; 1: refused (the reason on stderr); 2: usage.
import { createHash, createPrivateKey, createPublicKey, sign, verify as edVerify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { compatNA, firstNative, firstNativeTransition, isReleaseVersion } from './lib/compat-release.mjs';

export const MARKER = 'polyforge-gate-result/1';
const TOOL_LINE = /^(lock|node|npm|go|playwright|env\.[^\t]*)\t/;

export class ResultError extends Error {}
const fail = (m) => { throw new ResultError(m); };

/** The payload text of a gate record's text. */
export function payloadOf(recordText) {
  const lines = recordText.split('\n').filter((l) => l !== '');
  const one = (k) => {
    const v = lines.filter((l) => l.startsWith(`${k}\t`)).map((l) => l.slice(k.length + 1));
    if (v.length !== 1) fail(`record: ${v.length} "${k}" lines`);
    return v[0];
  };
  const optionalVersion = lines.filter((l) => l.startsWith('release-version\t'));
  const releaseVersion = optionalVersion.length ? one('release-version') : '';
  const release = one('release');
  if (optionalVersion.length && (release !== 'yes' || !isReleaseVersion(releaseVersion))) fail('record: invalid release-version binding');
  const commit = one('commit');
  if (!/^[0-9a-f]{40}$/.test(commit)) fail('record: commit is not a full sha');
  const tools = lines.filter((l) => TOOL_LINE.test(l));
  if (tools.length === 0) fail('record: no toolchain lines');
  const ver = (k) => (tools.find((l) => l.startsWith(`${k}\t`)) ?? '').split('\t')[1] ?? '-';
  const goVersion = (ver('go').match(/go[0-9][^ ]*/) ?? ['-'])[0];
  const source = (from) => (from === 'run' ? 'run' : `reused ${(from.split('/').pop() ?? '').replace(/\.txt$/, '').slice(0, 12)}`);
  const out = [MARKER, `commit ${commit}`, `recorded ${one('recorded')}`, `release ${release}`,
    ...(releaseVersion ? [`release-version ${releaseVersion}`] : []),
    `toolchain ${createHash('sha256').update(tools.join('\n') + '\n').digest('hex')}`,
    `versions node=${ver('node')} npm=${ver('npm')} go=${goVersion}`];
  const groups = lines.filter((l) => l.startsWith('group\t')).map((l) => l.split('\t'));
  const items = lines.filter((l) => l.startsWith('item\t')).map((l) => l.split('\t'));
  for (const [, g, , from] of groups) out.push(`group ${g} ${source(from ?? 'run')}`);
  for (const [, name, rc, , from] of items) out.push(`item ${name} ${rc} ${source(from ?? 'run')}`);
  out.push(`result ${judge(groups.map((g) => g[1]), items.map((i) => ({ name: i[1], rc: i[2], source: source(i[4] ?? 'run') })), releaseVersion) ? 'pass' : 'fail'}`);
  return out.join('\n') + '\n';
}

const compatNotApplicable = (item) => item.name === 'G5.compat' && item.rc === compatNA && item.source === 'run';
const successful = (item) => item.rc === '0' || compatNotApplicable(item);

function judge(groups, items, releaseVersion) {
  return items.length > 0 && items.every(successful) &&
    groups.every((g) => items.some((i) => i.name.startsWith(`${g}.`))) &&
    (!items.some(compatNotApplicable) || (releaseVersion === firstNative && items.filter((i) => i.name === 'G5.compat').length === 1 &&
      items.some((i) => i.name === 'G5.host-native' && i.rc === '0')));
}

/** The signed result of a payload. */
export function signPayload(payload, privateKeyPem) {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'ed25519') fail('the signing key is not an Ed25519 private key');
  return `${payload}signature ${sign(null, Buffer.from(payload), key).toString('base64')}\n`;
}

/** The groups a result must hold: groups.tsv's group rows, the release ones only for a release. */
export function requiredGroups(groupsTsv, release) {
  return groupsTsv.split('\n').map((l) => l.split('\t'))
    .filter((f) => f[0] === 'group' && f[1] !== 'prep' && (f[3] === 'always' || (release && f[3] === 'release'))).map((f) => f[1]);
}

/**
 * Verifies a result's text: the signature with the public key, the marker, the commit, the required groups, every
 * required item successful. Throws ResultError when the text is no valid result of
 * that commit at all (unsigned, tampered, another commit's, malformed).
 */
export function verifyResult(text, { publicKey, commit, required = [], release = false, releaseVersion }) {
  const at = text.lastIndexOf('\nsignature ');
  if (at < 0) fail('no signature line');
  const payload = text.slice(0, at + 1);
  const sigLine = text.slice(at + 1).replace(/\n$/, '');
  const b64 = sigLine.slice('signature '.length);
  if (!/^[A-Za-z0-9+/]{86}==$/.test(b64)) fail('the signature is not 64 bytes of base64');
  const key = typeof publicKey === 'string' || Buffer.isBuffer(publicKey) ? createPublicKey(publicKey) : publicKey;
  if (!edVerify(null, Buffer.from(payload), key, Buffer.from(b64, 'base64'))) fail('the signature does not verify (another key, or the text was changed)');
  const lines = payload.split('\n').filter((l) => l !== '');
  if (lines[0] !== MARKER) fail(`not a gate result (first line is not ${MARKER})`);
  const field = (k) => (lines.find((l) => l.startsWith(`${k} `)) ?? '').slice(k.length + 1);
  const got = field('commit');
  if (got !== commit) fail(`the result is of commit ${got || '?'}, not ${commit}`);
  const groups = lines.filter((l) => l.startsWith('group ')).map((l) => l.split(' ')[1]);
  const items = lines.filter((l) => l.startsWith('item ')).map((l) => { const [, name, rc, source] = l.split(' '); return { name, rc, source }; });
  const reasons = [];
  const notApplicable = items.some(compatNotApplicable);
  const signedVersion = field('release-version');
  const hasSignedVersion = lines.some((l) => l.startsWith('release-version '));
  if (hasSignedVersion && (lines.filter((l) => l.startsWith('release-version ')).length !== 1 ||
      !isReleaseVersion(signedVersion) || field('release') !== 'yes')) reasons.push('invalid signed release-version binding');
  const failed = items.filter((i) => !successful(i));
  if (failed.length > 0) reasons.push(`failed: ${failed.map((i) => `${i.name}=${i.rc}`).join(' ')}`);
  const missing = required.filter((g) => !groups.includes(g) || !items.some((i) => i.name.startsWith(`${g}.`)));
  if (missing.length > 0) reasons.push(`groups missing: ${missing.join(' ')}`);
  if (release && field('release') !== 'yes') reasons.push('not a release run (gate.sh --release)');
  if (releaseVersion && ['G5.compat', 'G5.host-native'].some((name) => items.filter((i) => i.name === name).length !== 1)) {
    reasons.push('a release needs exactly one G5.compat and G5.host-native result');
  }
  if (hasSignedVersion && (release || releaseVersion) && signedVersion !== releaseVersion) reasons.push('requested version does not match signed release-version');
  if (notApplicable && (release || releaseVersion) && !firstNativeTransition(releaseVersion, commit)) {
    reasons.push(`G5.compat N/A requires the exact ${firstNative} release candidate and no reachable prior native release`);
  }
  if (!judge(groups, items, signedVersion)) reasons.push('not every required item succeeded');
  if (field('result') !== 'pass' && reasons.length === 0) reasons.push(`result ${field('result') || '?'}`);
  return { pass: reasons.length === 0, commit: got, groups, items, notApplicable, reason: reasons.join('; ') };
}

/** The commit comment carrying a result, and the results such comments carry (newest last as given). */
export function commentOf(resultText, verdict) {
  return `pf-gate: the local gate's signed result (${verdict})\n\n\`\`\`text\n${resultText}\`\`\`\n`;
}
export function resultsIn(body) {
  const out = [];
  const re = /```text\n([\s\S]*?)```/g;
  for (let m = re.exec(body); m; m = re.exec(body)) if (m[1].startsWith(`${MARKER}\n`)) out.push(m[1]);
  return out;
}

function options(args, names, flags = []) {
  const named = {}, positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--') && flags.includes(a.slice(2))) named[a.slice(2)] = true;
    else if (a.startsWith('--') && names.includes(a.slice(2)) && i + 1 < args.length) named[a.slice(2)] = args[++i];
    else if (a.startsWith('--')) throw new UsageError(`unknown option ${a}`);
    else positional.push(a);
  }
  return { named, positional };
}
class UsageError extends Error {}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'sign') {
    const { positional } = options(rest, []);
    if (positional.length !== 2) throw new UsageError('sign RECORD OUT < PRIVATE_KEY');
    const result = signPayload(payloadOf(readFileSync(positional[0], 'utf8')), readFileSync(0));
    writeFileSync(positional[1], result, { flag: 'wx' });
    return 0;
  }
  if (cmd === 'payload') {
    if (rest.length !== 1) throw new UsageError('payload RECORD');
    process.stdout.write(payloadOf(readFileSync(rest[0], 'utf8')));
    return 0;
  }
  if (cmd === 'verify') {
    const { named, positional } = options(rest, ['public-key', 'commit', 'groups', 'release-version'], ['release']);
    if (positional.length !== 1 || !named['public-key'] || !named.commit) throw new UsageError('verify --public-key PEM --commit SHA [--groups TSV] [--release] RESULT');
    const required = named.groups ? requiredGroups(readFileSync(named.groups, 'utf8'), !!named.release) : [];
    const r = verifyResult(readFileSync(positional[0], 'utf8'), { publicKey: readFileSync(named['public-key']), commit: named.commit,
      required, release: !!named.release, releaseVersion: named['release-version'] });
    if (!r.pass) fail(`gate result of ${r.commit.slice(0, 12)}: ${r.reason}`);
    const note = r.notApplicable ? `; G5.compat N/A (${firstNative}, no prior native release)` : '';
    process.stdout.write(`gate result of ${r.commit.slice(0, 12)}: pass (${r.items.length} items, groups ${r.groups.join(' ')}${note})\n`);
    return 0;
  }
  if (cmd === 'comment') {
    if (rest.length !== 1) throw new UsageError('comment RESULT');
    const text = readFileSync(rest[0], 'utf8');
    process.stdout.write(commentOf(text, /\nresult pass\n/.test(text) ? 'pass' : 'fail'));
    return 0;
  }
  throw new UsageError('sign | payload | verify | comment');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    if (e instanceof UsageError) { process.stderr.write(`usage: node result.mjs ${e.message}\n`); process.exitCode = 2; }
    else { process.stderr.write(`result.mjs: ${e.message}\n`); process.exitCode = 1; }
  }
}
