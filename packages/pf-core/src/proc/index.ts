// @polyforge/pf-core proc — the one parser of a /proc/<pid>/stat line. Pure: each caller reads the file its own way
// and judges the numbers by its own rule.

/** The fields of a stat line the callers read, as the kernel's decimal text. */
export interface StatFields {
  /** field 3 */
  state: string;
  /** field 4 */
  ppid: string;
  /** field 5 */
  pgrp: string;
  /** field 22: starttime, clock ticks since boot */
  start: string;
}

/**
 * parseProcStat splits one /proc/<pid>/stat text; null without a comm field or with fewer than 20 fields after it.
 * The comm field may hold spaces, newlines and parentheses, so the fields start after the LAST ') '; they are split on
 * ASCII whitespace only (Go's strings.Fields over bytes that are not UTF-8).
 */
export function parseProcStat(text: string): StatFields | null {
  const idx = text.lastIndexOf(')');
  if (idx < 0) return null;
  const fields = text.slice(idx + 2).split(/[ \t\n\v\f\r]+/).filter((f) => f !== '');
  if (fields.length < 20) return null;
  return { state: fields[0]!, ppid: fields[1]!, pgrp: fields[2]!, start: fields[19]! };
}
