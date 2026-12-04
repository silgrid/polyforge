// @polyforge/harness/picompat — V: apps/workstation/service/pi-extensions.ts (the reference); Go:
// internal/polyforge/runtime/picompat.go, picompat_probe.go (polyforge#286 dev.29 HX2; cut-list M3).
//
// The Pi extension self-check: one module for the workstation's session extensions and the station's step
// extensions, each passed as a set; the verdict is cached per Pi installation and the set's tree digest.

export { extensionTreeDigest } from './digest.ts';
export {
  PiExtensionProtocol,
  type PiExtension,
  type PiExtensionSet,
  type PiExtensionLaunch,
  type PiCheckFailure,
  type PiCheckVerdict,
  type PiExtensionStatus,
  type PiSelfCheckOptions,
  type PiSelfCheck,
  createPiSelfCheck,
  piExtensionHandshake,
  piInstallation,
} from './selfcheck.ts';
