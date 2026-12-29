// On the hot path of every `pf step`: import only what the kernel already loaded.

import type { CliContext } from '../kernel/context.ts';
import { FlagSet, parseCommandArgs, type Writer } from '../kernel/flag.ts';
import { decodeMemoryMeta, defaultMemoryShowCap, type MemoryMetaView, memoryJSONWithContent, memoryWriterLine } from '@polyforge/memory';
import type { RawJSON } from '@polyforge/execution';
import { renderThread } from './thread.ts';
import { memoryAuthor, orDash, out } from '../render/index.ts';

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
    shown = body.subarray(0, capBytes);
    truncated = true;
  }
  w.write(shown);
  if (shown.length === 0 || shown[shown.length - 1] !== 0x0a) w.write('\n');
  if (truncated) w.write(`[truncated: showed ${capBytes} of ${body.length} bytes — use --max-bytes 0 for the full body]\n`);
  if (meta.thread?.length) w.write(`\n${renderThread(meta.thread, '')}`);
}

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
