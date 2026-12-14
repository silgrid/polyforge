// memory.ts — the memory show's CLI wiring and human face, what `pf memory
// show` and `pf step memory show` share (polyforge#286 dev.29 C2 and C6,
// one copy since CDEDUP; Go: internal/polyforge/cli/verbs_aihub.go
// memoryShowWith, the memory show header). The ops, the metadata decode,
// the writer line, the body cap and the --json content composition are the
// memory package's (@polyforge/memory); `pf step` loads this on every
// step's hot path: it imports only what the kernel already loaded.

import type { CliContext } from '../kernel/context.ts';
import { FlagSet, parseCommandArgs, type Writer } from '../kernel/flag.ts';
import { decodeMemoryMeta, defaultMemoryShowCap, type MemoryMetaView, memoryJSONWithContent, memoryWriterLine } from '@polyforge/memory';
import type { RawJSON } from '@polyforge/execution';
import { memoryAuthor, orDash, out } from '../render/index.ts';

/** The memory show human face: the metadata header, a blank line, the body capped at capBytes (0 = unlimited), the truncation notice. */
export function renderMemoryShow(w: Writer, meta: MemoryMetaView, body: Uint8Array, capBytes: number): void {
  w.write(`id: ${meta.id ?? ''}\n`);
  w.write(`type: ${meta.type ?? ''}\n`);
  w.write(`title: ${orDash(meta.title ?? '')}\n`);
  w.write(`author: ${memoryAuthor(meta.owner_display_name ?? '', meta.owner_user_id ?? '')}\n`);
  w.write(`writer: ${memoryWriterLine(meta.writer_kind, meta.writer_details)}\n`);
  w.write(`visibility: ${meta.visibility ?? ''}\n`);
  w.write(`updated: ${meta.updated_at ?? ''}\n`);
  w.write(`content_len: ${String(meta.content_len ?? 0)}\n`);
  w.write('\n');
  let shown = body;
  let truncated = false;
  if (capBytes > 0 && body.length > capBytes) {
    shown = body.subarray(0, capBytes); // a byte cap: the notice counts bytes, not runes
    truncated = true;
  }
  w.write(shown);
  if (shown.length === 0 || shown[shown.length - 1] !== 0x0a) w.write('\n');
  if (truncated) w.write(`[truncated: showed ${capBytes} of ${body.length} bytes — use --max-bytes 0 for the full body]\n`);
}

/**
 * memoryShowWith: `<name> <id> [--max-bytes N]` reading through read —
 * `pf memory show` reads through the Cell's AIHub (a task through the
 * station), `pf step memory show` through the step's call. --json is the
 * server metadata verbatim plus a top-level "content" (the full body);
 * the human face is the header, a blank line and the capped body.
 */
export async function memoryShowWith(cli: CliContext, name: string, args: readonly string[], read: (id: string) => Promise<{ meta: RawJSON | null; body: Buffer }>): Promise<void> {
  const f = new FlagSet('pf ' + name, cli.stderr);
  const maxBytes = f.int('max-bytes', defaultMemoryShowCap, 'human-mode body cap in bytes (default 262144; 0 = unlimited)');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 1) throw new Error(`${name}: expected exactly one memory id`);
  const capBytes = maxBytes.value;
  if (capBytes < 0) throw new Error(`${name}: --max-bytes must be >= 0 (0 = unlimited)`);
  const { meta, body } = await read(rest[0]!);
  const view = decodeMemoryMeta(meta);
  if (cli.json) {
    out(cli, memoryJSONWithContent(meta, body));
    return;
  }
  renderMemoryShow(cli.stdout, view, body, capBytes);
}
