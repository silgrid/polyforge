// The launcher's ClientHosts for AddHostDialog's 「连接已有主机」: saved remote rows from the launcher's list, and its own
// test/add/abort channels. The form is WorkstationDialog's; the main process checks and opens the host.
import type { ClientHosts } from '../renderer/client-workstations.ts';
import type { ClientWorkstation, WorkstationResult } from '../shared/client-app-bridge.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import type { LauncherWorkstation } from './bridge.ts';

const notFound = (): Promise<WorkstationResult> => Promise.resolve({ ok: false, code: 'not-found', message: WORKSTATION_COPY.fail.notFound });
const toClientWorkstation = (row: LauncherWorkstation): ClientWorkstation => ({ ...row, current: false });

/** launcher 的 ClientHosts：只实现列表/添加/测试/abort；rows 从启动页 rows 来（排除 local 行）。 */
export function launcherHosts(rows: () => readonly LauncherWorkstation[]): ClientHosts {
  const listed = () => [...rows()].filter(row => !row.local).map(toClientWorkstation);
  return {
    bridge: {
      list: async () => listed(),
      refresh: async () => [],
      onChange: () => () => {},
      generateKey: async () => '',
      test: input => window.polyforgeLauncher.testWorkstation(input),
      add: draft => window.polyforgeLauncher.addWorkstation(draft),
      abort: attempt => window.polyforgeLauncher.abortWorkstation(attempt),
      open: notFound,
      update: notFound,
      remove: notFound,
      signInAgain: async () => ({ ok: true }),
    },
    get rows() { return listed(); },
    signingIn: false,
    refresh: () => {},
    open: notFound,
    signInAgain: async () => ({ ok: true }),
  };
}
