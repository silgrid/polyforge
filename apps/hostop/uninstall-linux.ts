import { command, versionName, type Account, type Command } from './linux.ts';
import { OpError } from './operations.ts';
import { createSupervisedServices, readHostSettings, type HostPaths, type SupervisedServices } from './supervisor.ts';
import { uninstallActions, type UninstallPlatform } from './uninstall.ts';

const fail = (code: string): never => { throw new OpError(code); };

export function uninstallPlatform(account: Account, layout: HostPaths, version: string,
  cmd: Command = command, services: SupervisedServices = createSupervisedServices(account, layout)): UninstallPlatform {
  if (!versionName(version)) fail('hostop-version-invalid');
  return uninstallActions(account, layout, version, cmd, services, () => readHostSettings(layout.state).port);
}
