import { Error as RefusalType, type Error as Refusal } from './gen/api.ts';
import { marshal } from './gojson.ts';

/** The one stderr line of a refusal. */
export function envelopeLine(refusal: Refusal): string {
  return marshal(RefusalType, refusal) + '\n';
}
