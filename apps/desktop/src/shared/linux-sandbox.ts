// The Linux app's Chromium sandbox where AppArmor restricts unprivileged user namespaces: the profile that allows it,
// the command that installs the package's template, and polyforgeClient.linuxSandbox's channel. assets/linux/launch.sh
// prints the same command (test/package-linux.test.ts compares them).

export const LINUX_SANDBOX_IPC = 'client-linux-sandbox:state';
export const LINUX_SANDBOX_PROFILE = '/etc/apparmor.d/polyforge-client';
export const LINUX_SANDBOX_SYSCTL = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';

/** `restricted`: the sysctl is 1; `profile`: LINUX_SANDBOX_PROFILE exists; `template`: the package's profile template. */
export type LinuxSandbox = { restricted: boolean; profile: boolean; template: string };

export const linuxSandboxCommand = (template: string) =>
  `sudo install -m 644 '${template}' ${LINUX_SANDBOX_PROFILE} && sudo apparmor_parser -r ${LINUX_SANDBOX_PROFILE}`;
