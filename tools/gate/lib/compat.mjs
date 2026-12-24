// compat.mjs: G7.compat, the offline check of a native release against the previous native release. Run in the
// repository root. A release with no earlier native release tag reachable from HEAD has nothing to check against, so
// it is not applicable and exits 0. Native compatibility starts at 0.3.0; rc releases are intermediate. The
// cross-version matrix is not written yet, so a release that has one exits 78.
import { execFileSync } from 'node:child_process';
import { compareReleaseVersions, parseReleasePayloadVersion } from '../../../packages/contract/src/release-order.mjs';

const firstNative = '0.3.0';

const tags = execFileSync('git', ['tag', '--list', 'v*', '--merged', 'HEAD', '--no-contains', 'HEAD'], { encoding: 'utf8' });
const prior = tags.split('\n').map((t) => t.slice(1)).filter((v) => ['stable', 'rc'].includes(parseReleasePayloadVersion(v)?.kind) &&
  compareReleaseVersions(v, firstNative) >= 0);
if (prior.length === 0) {
  console.log('N/A compat: no prior native release (A4)');
} else {
  console.error(`BLOCKED compat: prior native release v${prior.join(', v')}; the cross-version matrix is not implemented`);
  process.exitCode = 78;
}
