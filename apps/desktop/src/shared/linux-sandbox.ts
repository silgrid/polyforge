// assets/linux/launch.sh prints the same command (test/package-linux.test.ts).

export const LINUX_SANDBOX_IPC = 'client-linux-sandbox:state';
export const LINUX_SANDBOX_PROFILE = '/etc/apparmor.d/polyforge-client';
export const LINUX_SANDBOX_SYSCTL = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';

export type LinuxSandbox = { restricted: boolean; profile: boolean; template: string };

export const linuxSandboxCommand = (template: string) =>
  `sudo install -m 644 '${template}' ${LINUX_SANDBOX_PROFILE} && sudo apparmor_parser -r ${LINUX_SANDBOX_PROFILE}`;
