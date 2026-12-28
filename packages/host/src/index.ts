export { runDoctorChecks, proxyClient, type DoctorRun, type DoctorPorts } from './verbs/doctor/ladder.ts';
export type { DoctorReport, DoctorCheck, DoctorSection, Row } from './verbs/doctor/report.ts';
export { issue, preview, submit, type IssueResult, type SubmitResult } from './verbs/feedback/ops.ts';
export * as feedback from './feedback/index.ts';
export { checkVersionTicket, milestoneAfterCutoff, openVersionTickets, type VersionCheck } from './release/index.ts';
export { capabilities, commit, contractRange, version, versionJSON } from './version.ts';
export { hostTlsPaths, parseHostCert, ensureHostCert, type HostCert, type HostCertRun } from './host-cert.ts';
export {
  tailscaledArgs, tailscaleSocket, tailscaleCliPath, parseTailscaleStatus, tailscaleLogin, tailscaleDnsName,
  applyTailscaleServe, tailscaleHealth, TailscaleOpError,
  type TailscaleCli, type TailscaleHealth, type TailscaleOpErrorCode,
} from './tailscale-node.ts';
export { PTY_ENTRY, requiredFiles, nativeFilename, readNativeRelease } from './native-layout.ts';
export { health } from './health.ts';
export { prepareHostRelease, type HostRelease } from './host-release.ts';
export { download, megabytes } from './tool-install.ts';
export {
  channelOf, channelUrl, fetchEnvelope, newestOnChannels, webFetch, type Channel, type ChannelFetch,
} from './channel.ts';
export {
  HOST_OP_STEPS, type HostOpEvent, type HostOpKind, type HostOpOwner, type HostOpPhase, type HostOpRequest,
  type HostOpSource, type HostOpState, type HostOpStep, type HostOpTerminalEvent, type HostOpTerminalName,
  isHostOpId, isHostOpKind, isHostOpSource, isHostOpTerminalEvent, newHostOpId, parseHostOpEvents, parseHostOpState,
} from './hostop/wire.ts';
export {
  hostConfigPath, supervisorPath, readCurrentRelease, readHostConfig, readSupervisor, type SupervisorRecord,
} from './hostop/layout.ts';
export { currentOwner, isHostOpOwnerAlive, lockCommand, lockHeldExit, processOwner, withHostOpLock } from './hostop/platform.ts';
export type {
  HostServiceStatus, HostPortStatus, HostOpStatus, HostStatus, HostStartReason, HostStartResult,
} from './hostop/status.ts';
export {
  LOG_LIMIT, openHostLog, rotateHostLogIfOversize, rotateHostLogWhileRunning, probeHubAt,
  SERVICE_START_MARKER_PREFIX, serviceStartMarker, SERVICE_START_MARKER_RE, superviseHost,
  type ServiceCommand, type ServiceRecord, type ServiceSpec, type SupervisorOptions, type SupervisorDeps,
} from './supervisor.ts';
