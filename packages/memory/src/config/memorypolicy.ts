import { defaultMemoryPolicy, type MemoryPolicy } from '@polyforge/contract/host';
import type { ProjectSettings } from '@polyforge/workspace';

export function memoryPolicyFor(policy: ProjectSettings['memory_policy']): MemoryPolicy {
  const effective = defaultMemoryPolicy();
  if (policy?.record) effective.record = [...policy.record];
  if (policy?.skip) effective.skip = [...policy.skip];
  return effective;
}
