import { AnswerLost, CommandOutcomeUnknown, HostUnavailable, WriteRefused } from '../shared/contract.ts';
import type { Action, Input, Reply, Transport } from '../shared/contract.ts';
import { Workstation } from '../shared/workstation.ts';

export function workstationTransport(makeApi: ConstructorParameters<typeof Workstation>[0]): Transport {
  const listeners = new Set<Parameters<Transport['onEvent']>[0]>();
  const workstation = new Workstation(makeApi, packet => {
    for (const listener of listeners) listener(packet);
  });
  return {
    call: (action, input) => workstation.call(action, input) as Promise<Reply<never>>,
    harnessInstallations: (key, signal, harness, action) => workstation.harnessInstallations(key, signal, harness, action),
    setHarnessRegistry: (key, signal, registry) => workstation.setHarnessRegistry(key, signal, registry),
    workspaceDeletePlan: (key, signal, path) => workstation.workspaceDeletePlan(key, signal, path),
    onEvent(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export async function call<A extends Action>(transport: Transport, action: A, input: Input<A>) {
  let result;
  try {
    result = await transport.call(action, input);
  } catch (failure) {
    if (action === 'send' || action === 'answer' || action === 'stop') {
      throw new CommandOutcomeUnknown('命令结果未知，请查看会话状态。', { cause: failure });
    }
    throw failure;
  }
  if (!result.ok) {
    throw result.outcome === 'unknown' ? new (result.answerLost ? AnswerLost : CommandOutcomeUnknown)(result.error) : result.outcome === 'refused' ? new WriteRefused(result.error)
      : result.unavailable ? new HostUnavailable(result.error) : new Error(result.error);
  }
  return result.value;
}
