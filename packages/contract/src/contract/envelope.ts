import { GoRawJSON } from '@polyforge/kernel';
import type { Error as Refusal } from './gen/api.ts';
import { encodeDocument, quote } from './gojson.ts';

// stderr has a fixed field order and distinguishes an absent extra from JSON null.
export function envelopeLine({ code, detail, extra }: Refusal): string {
  const fields = [`"code":${quote(code ?? '')}`];
  if (detail) fields.push(`"detail":${quote(detail)}`);
  if (extra !== undefined && !(extra instanceof GoRawJSON && extra.text === '')) {
    fields.push(`"extra":${encodeDocument(extra)}`);
  }
  return `{${fields.join(',')}}\n`;
}
