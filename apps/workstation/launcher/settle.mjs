// Stage 1's offline settle (boot/CONTRACT.md §I1.8, §I1.18.3 O5): stage 0 runs it, without fd 3, for an offline revert
// while the container is stopped. The revert target (this release) settles the hub with its own pf (hub.mjs revertHub:
// a store that pf accepts stays, else the snapshot of the upgrade it is leaving comes back), then exits 0; any failure
// exits 1 with the reason code as the last stderr line, and stage 0 rolls the selection back (revert-settle-failed).
// Nothing here starts a component.
import { bootRelease, diagnostic, paths, reasonOf, underStage0 } from './common.mjs';
import { revertHub } from './hub.mjs';
import { readTransition } from './transition.mjs';

async function main() {
  // As supervise.mjs (boot/CONTRACT.md 附录 G).
  process.umask(0o022);
  const location = paths();
  const self = bootRelease();
  if (!underStage0(self) || self.mode !== 'settle') throw new Error('stage0-required');
  const t = readTransition(location);
  if (!t || t.id !== self.transition || t.kind !== 'revert' || t.phase !== 'trial' || t.to.id !== self.id) {
    throw new Error('settle-transition-invalid');
  }
  await revertHub(location, self, t.from, t.payload?.snapshot);
  diagnostic('settled');
}

main().catch(error => {
  const code = /^[a-z][a-z0-9-]{0,63}$/.test(error?.message ?? '') ? error.message : reasonOf(error, 'settle-failed');
  process.stderr.write(`${code}\n`);
  process.exitCode = 1;
});
