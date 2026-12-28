import { Error as RefusalType, type Error as Refusal } from './gen/api.ts';
import { marshal } from './gojson.ts';

export function envelopeLine(refusal: Refusal): string {
  return marshal(RefusalType, refusal) + '\n';
}
