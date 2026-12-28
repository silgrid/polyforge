export type GoKind =
  | 'string' | 'bool' | 'int' | 'float'
  | 'ptr' | 'slice' | 'map' | 'bytes'
  | 'any' | 'raw' | 'time' | 'struct';

export interface GoField {
  readonly name: string;
  readonly type: GoType;
  readonly omitempty?: boolean;
}

export interface GoType<T = unknown> {
  readonly kind: GoKind;
  readonly elem?: GoType;
  readonly name?: string;
  readonly fields?: () => readonly GoField[];
  readonly __t?: T;
}

export const go = {
  string: { kind: 'string' } as GoType<string>,
  bool: { kind: 'bool' } as GoType<boolean>,
  int: { kind: 'int' } as GoType<number | bigint>,
  float64: { kind: 'float' } as GoType<number>,
  bytes: { kind: 'bytes' } as GoType<Uint8Array | string | null>,
  any: { kind: 'any' } as GoType<unknown>,
  raw: { kind: 'raw' } as GoType<unknown>,
  time: { kind: 'time' } as GoType<string>,
  duration: { kind: 'int' } as GoType<number | bigint>,
  ptr<T>(elem: GoType<T>): GoType<T | null> {
    return { kind: 'ptr', elem };
  },
  slice<T>(elem: GoType<T>): GoType<T[] | null> {
    return { kind: 'slice', elem };
  },
  map<T>(elem: GoType<T>): GoType<Record<string, T> | null> {
    return { kind: 'map', elem };
  },
  struct<T>(name: string, fields: () => readonly GoField[]): GoType<T> {
    let cache: readonly GoField[] | undefined;
    return { kind: 'struct', name, fields: () => (cache ??= fields()) };
  },
  field(name: string, type: GoType<any>, omitempty?: 'omitempty'): GoField {
    return omitempty ? { name, type, omitempty: true } : { name, type };
  },
};
