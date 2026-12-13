import type { Principal, Operation } from '@polyforge/contract';

export function authorize(principal: Principal, operation: Operation): boolean {
  return operation.allow.includes(principal.kind);
}
