import { LANE_FORMAT } from '@polyforge/contract';
import { encodeDocument, OrderedObject } from '@polyforge/contract/host';
declare const __PF_VERSION__: string | undefined;
declare const __PF_COMMIT__: string | undefined;

/** "dev" when not stamped. */
export const version: string = typeof __PF_VERSION__ === 'string' && __PF_VERSION__ !== '' ? __PF_VERSION__ : 'dev';
/** "" on a release build. */
export const commit: string = typeof __PF_COMMIT__ === 'string' ? __PF_COMMIT__ : '';

/** The capability list `pf --json version` reports. */
export const capabilities: readonly string[] = ['cells-v1', 'config-host-cell-v1'];

/** The workflow contracts this build loads. */
export const contractRange = { min: LANE_FORMAT, max: LANE_FORMAT } as const;

/** Without a newline. */
export function versionJSON(): string {
  return encodeDocument(new OrderedObject([
    ['version', version], ['commit', commit || undefined], ['capabilities', capabilities],
    ['contract', new OrderedObject([['min', contractRange.min], ['max', contractRange.max]])],
  ]));
}
