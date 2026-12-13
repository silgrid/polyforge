import { decode, go, type GoType } from '@polyforge/contract/host';
import { finishRead, type Out } from './output.ts';

export function finishAs<T>(o: Out, raw: Uint8Array | null, type: GoType<T>, human: (value: T) => void): void {
  finishRead(o, raw, source => decode(type, source), human);
}

export function finishOrRaw<T>(o: Out, raw: Uint8Array | null, type: GoType<T>, human: (value: T) => boolean): void {
  finishRead(o, raw, source => decode(type, source), human, true);
}

export function itemList<T>(t: GoType<T>): GoType<{ items?: T[] | null }> {
  return go.struct<{ items?: T[] | null }>('cli.itemList', () => [go.field('items', go.slice(t))]);
}
