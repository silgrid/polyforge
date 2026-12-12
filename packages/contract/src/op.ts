export type Principal = { readonly kind: 'none' | 'user' | 'device' | 'step' | 'task' | 'butler' };
export type Service<I, O, P extends Principal = Principal> = (principal: P, input: I, signal: AbortSignal) => O | Promise<O>;
export type Face = 'http' | 'preview' | 'socket';
export type Operation = {
  readonly face: Face;
  readonly method: string;
  readonly path: string;
  readonly allow: readonly Principal['kind'][];
  readonly variant?: 'standard' | 'native' | 'reveal';
};

export function op(face: Face, key: `${string} /${string}`, allow: Operation['allow'], variant?: Operation['variant']): Operation {
  const [method, path] = key.split(' ');
  return { face, method, path, allow, variant };
}

/** Split before unescaping: an escaped slash belongs to one parameter. */
export function decode(operation: Operation, path: string): Record<string, string> | undefined {
  const params: Record<string, string> = {};
  const parts = path.split('/');
  const pattern = operation.path.split('/');
  for (const [i, segment] of pattern.entries()) {
    const value = parts[i];
    if (segment.endsWith('...}')) {
      if (value === undefined && operation.path !== '/preview/{path...}') return;
      params[segment.slice(1, -4)] = parts.slice(i).join('/');
      return params;
    }
    if (segment.startsWith('{')) {
      if (value === undefined || (!value && segment !== '{name}')) return;
      params[segment.slice(1, -1)] = decodeURIComponent(value);
    } else if (segment !== value) return;
  }
  if (parts.length === pattern.length) return params;
}
