export interface StatFields {
  state: string;
  ppid: string;
  pgrp: string;
  start: string;
}

export function parseProcStat(text: string): StatFields | null {
  const idx = text.lastIndexOf(')');
  if (idx < 0) return null;
  const fields = text.slice(idx + 2).split(/[ \t\n\v\f\r]+/).filter((f) => f !== '');
  if (fields.length < 20) return null;
  return { state: fields[0]!, ppid: fields[1]!, pgrp: fields[2]!, start: fields[19]! };
}
