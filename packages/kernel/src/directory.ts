import { opendir } from 'node:fs/promises';
export type DirectoryEntry = { name: string; isDirectory: boolean; isFile: boolean; isSymbolicLink: boolean };
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** One directory entry name as the file routes accept it: no separators, controls or over-length names. */
export function validDirectoryName(name: string): boolean {
  return !!name && name !== '.' && name !== '..' && Buffer.byteLength(name) <= 255 &&
    !/^[A-Za-z]:|[/\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name);
}

/** Reads one directory's valid UTF-8 entry names sorted by name; `maxScanned` caps raw entries and `accept` filters or stops. */
export async function readDirectoryEntries(directory: string, options: {
  maxScanned?: number; accept?: (entry: DirectoryEntry) => boolean | 'stop';
} = {}): Promise<{ entries: DirectoryEntry[]; truncated: boolean }> {
  const entries: DirectoryEntry[] = [];
  let truncated = false;
  let scanned = 0;
  // Node accepts raw directory names even though @types/node omits this option for opendir.
  await using reader = await opendir(directory, { encoding: 'buffer' as BufferEncoding });
  for (let dirent; (dirent = await reader.read());) {
    if (options.maxScanned !== undefined && ++scanned > options.maxScanned) { truncated = true; break; }
    if (!Buffer.isBuffer(dirent.name)) continue;
    let name: string;
    try { name = utf8.decode(dirent.name); }
    catch { continue; }
    if (!validDirectoryName(name)) continue;
    const entry: DirectoryEntry = { name, isDirectory: dirent.isDirectory(), isFile: dirent.isFile(), isSymbolicLink: dirent.isSymbolicLink() };
    if (options.accept) {
      const accepted = options.accept(entry);
      if (accepted === false) continue;
      if (accepted === 'stop') { truncated = true; break; }
    }
    entries.push(entry);
  }
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return { entries, truncated };
}
