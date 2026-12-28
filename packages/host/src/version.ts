import { LANE_FORMAT } from '@polyforge/contract';
declare const __PF_VERSION__: string | undefined;
declare const __PF_COMMIT__: string | undefined;

export const version: string = typeof __PF_VERSION__ === 'string' && __PF_VERSION__ !== '' ? __PF_VERSION__ : 'dev';
export const commit: string = typeof __PF_COMMIT__ === 'string' ? __PF_COMMIT__ : '';

export const capabilities: readonly string[] = ['cells-v1', 'config-host-cell-v1'];

export const contractRange = { min: LANE_FORMAT, max: LANE_FORMAT } as const;

export function versionJSON(): string {
  return JSON.stringify({ version, commit: commit || undefined, capabilities, contract: contractRange });
}
