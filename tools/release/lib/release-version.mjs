// release-version.mjs: the kit's version admission and order, the product's own (packages/contract/src/release-order.mjs)
// so that the kit, stage.mjs, pf-channel, the hosts and the apps agree on every version.
//   node release-version.mjs core V     prints X.Y.Z of V's anchor; exit 1 when V is no release version
//   node release-version.mjs kind V     prints V's kind (stable, rc, dev, ...); exit 1 when V is no release version
//   node release-version.mjs cmp A B    prints -1, 0 or 1; exit 2 when either is no release version
import { compareReleaseVersions, parseReleasePayloadVersion } from '../../../packages/contract/src/release-order.mjs';

const [verb, a, b] = process.argv.slice(2);
if (verb === 'core' && a !== undefined && b === undefined) {
  const parsed = parseReleasePayloadVersion(a);
  if (!parsed) process.exit(1);
  console.log(parsed.anchor.split('-')[0]);
} else if (verb === 'kind' && a !== undefined && b === undefined) {
  const parsed = parseReleasePayloadVersion(a);
  if (!parsed) process.exit(1);
  console.log(parsed.kind);
} else if (verb === 'cmp' && a !== undefined && b !== undefined) {
  if (!parseReleasePayloadVersion(a) || !parseReleasePayloadVersion(b)) process.exit(2);
  console.log(compareReleaseVersions(a, b));
} else {
  console.error('usage: release-version.mjs core V | kind V | cmp A B');
  process.exit(2);
}
