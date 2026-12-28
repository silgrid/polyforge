import type { ClientHosts } from '../renderer/client-workstations.ts';
import type { ClientWorkstation, WorkstationResult } from '../shared/client-app-bridge.ts';
import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import type { LauncherWorkstation } from './bridge.ts';

const notFound = (): Promise<WorkstationResult> => Promise.resolve({ ok: false, code: 'not-found', message: WORKSTATION_COPY.fail.notFound });
const toClientWorkstation = (row: LauncherWorkstation): ClientWorkstation => ({ ...row, current: false });

/** 只实现列表/添加/测试/abort；本机行不在内。 */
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
      reportConnection: () => {},
      localAction: notFound,
    },
    get rows() { return listed(); },
    signingIn: false,
    refresh: () => {},
    open: notFound,
    signInAgain: async () => ({ ok: true }),
  };
}
