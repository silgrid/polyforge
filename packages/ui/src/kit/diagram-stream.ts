export function isFenceClosed(source: string, start: number | undefined, end: number | undefined): boolean {
  if (start === undefined || end === undefined) return false;
  const raw = source.slice(start, end);
  const open = /^[ \t>]*([`~]{3,})/.exec(raw)?.[1];
  if (!open) return false;
  if (raw.indexOf('\n') < 0) return false;
  const tail = raw.slice(raw.lastIndexOf('\n') + 1).replace(/^[ \t>]+/, '').trimEnd();
  return tail.length >= open.length && tail === open[0]!.repeat(tail.length);
}

export const pictureKey = (language: string, dark: boolean, code: string) => `${language}\0${dark ? '1' : '0'}\0${code}`;

export interface PictureCache<T> {
  get: (key: string) => T | undefined;
  set: (key: string, value: T) => void;
}

export function createPictureCache<T>(limit = 48): PictureCache<T> {
  const entries = new Map<string, T>();
  return {
    get(key) {
      const hit = entries.get(key);
      if (hit === undefined) return undefined;
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    },
    set(key, value) {
      if (entries.has(key)) entries.delete(key);
      else if (entries.size >= limit) entries.delete(entries.keys().next().value!);
      entries.set(key, value);
    },
  };
}
