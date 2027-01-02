export {
  attachIdentity,
  buildClientOptions,
  createCaptureServer,
  type CannedResponse,
  type CaptureServer,
  type ClientConfig,
  type ContractFixture,
  type HeaderPair,
  type RecordedRequest,
} from './aihub-contract/harness.mts';
import type { ContractFixture, TestFn } from './aihub-contract/harness.mts';
import { registerTransportContract } from './aihub-contract/transport.mts';
import { registerMachinesContract } from './aihub-contract/machines.mts';
import { registerWorkItemsContract } from './aihub-contract/workitems.mts';
import { registerAdminContract } from './aihub-contract/admin.mts';

export function registerAihubClientContract(test: TestFn, getFixture: () => ContractFixture): void {
  registerTransportContract(test, getFixture);
  registerMachinesContract(test, getFixture);
  registerWorkItemsContract(test, getFixture);
  registerAdminContract(test, getFixture);
}
