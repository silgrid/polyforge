import type { Reply, Transport } from '@polyforge/contract';
import { Workstation } from '@polyforge/ui/session/connection';

export function workstationTransport(makeApi: ConstructorParameters<typeof Workstation>[0]): Transport & Pick<Workstation, 'subscribeTopic'> {
  const listeners = new Set<Parameters<Transport['onEvent']>[0]>();
  const workstation = new Workstation(makeApi, packet => {
    for (const listener of listeners) listener(packet);
  });
  return {
    subscribeTopic: workstation.subscribeTopic,
    call: (action, input, signal) => workstation.call(action, input, signal) as Promise<Reply<never>>,
    harnessInstallations: (key, signal, harness, action) => workstation.harnessInstallations(key, signal, harness, action),
    setHarnessRegistry: (key, signal, registry) => workstation.setHarnessRegistry(key, signal, registry),
    onEvent(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
