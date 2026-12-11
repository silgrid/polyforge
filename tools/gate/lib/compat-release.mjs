import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseReleasePayloadVersion, compareReleaseVersions } from '../../../packages/shared/src/release-order.mjs';

export const firstNative = '0.3.0-rc.5';
export const compatNA = `na:${firstNative}`;
export const compatNAExit = 79;

const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], {
  cwd: new URL('../../../', import.meta.url), encoding: 'utf8',
}).trim();

export const checkoutHead = () => git('rev-parse', '--verify', 'HEAD');

export function isReleaseVersion(version) {
  return ['stable', 'rc'].includes(parseReleasePayloadVersion(version)?.kind);
}

export function nativeReleaseTags(commit) {
  const refs = git('for-each-ref', '--merged', commit,
    '--format=%(refname:strip=2) %(objecttype) %(objectname) %(*objecttype) %(*objectname) %(tag)', 'refs/tags/v*');
  return refs.trim().split('\n').flatMap((row) => {
    const [tag, type, object, targetType, target, tagName] = row.split(' ');
    const version = tag.slice(1);
    if (!isReleaseVersion(version) || compareReleaseVersions(version, firstNative) < 0) return [];
    if (type === 'tag' && targetType === 'commit') return [{ version, commit: target, annotated: tag === tagName }];
    return [{ version, commit: object, annotated: false }];
  }).sort((a, b) => compareReleaseVersions(b.version, a.version));
}

export function firstNativeTransition(version, commit) {
  if (version !== firstNative || !/^[0-9a-f]{40}$/.test(commit ?? '') || checkoutHead() !== commit ||
      git('rev-parse', '--abbrev-ref', 'HEAD') !== 'HEAD' || git('rev-parse', '--is-shallow-repository') !== 'false') return false;
  const tags = nativeReleaseTags(commit);
  const firstRef = `refs/tags/v${firstNative}`;
  if (tags.length === 0) return git('for-each-ref', '--format=%(refname)', firstRef) === '';
  return tags.length === 1 && tags[0].version === firstNative && tags[0].annotated && tags[0].commit === commit;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [version, commit] = process.argv.slice(2);
  if (firstNativeTransition(version, commit)) console.log(compatNA);
  else process.exitCode = 1;
}
