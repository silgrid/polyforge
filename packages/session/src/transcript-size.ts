import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { claudeConfigDir } from '@polyforge/settings/host';
import { claudeTranscript } from './adapters/claude-fork.ts';
import { codexThread } from './adapters/codex-threads.ts';
import type { Session, SessionStore } from './store.ts';

type Seen = { at: number; path?: string; bytes?: number };

/** How large the harness's own record of a session is, looked at behind the answers whenever the session's history has changed. */
export class TranscriptSizes {
  private readonly seen = new Map<string, Seen>();
  private last: Promise<void> = Promise.resolve();
  private readonly store: SessionStore;

  constructor(store: SessionStore) { this.store = store; }

  of(session: Session, changedAt: number): number | undefined {
    let seen = this.seen.get(session.id);
    if (!seen) this.seen.set(session.id, seen = { at: 0 });
    if (seen.at !== changedAt) {
      seen.at = changedAt;
      this.last = this.last.then(() => this.look(session, seen)).catch(() => undefined);
    }
    return seen.bytes;
  }

  /** The size now, once it has been looked at. */
  async read(session: Session, changedAt: number): Promise<number | undefined> {
    this.of(session, changedAt);
    await this.last;
    return this.of(session, changedAt);
  }

  private async look(session: Session, seen: Seen): Promise<void> {
    seen.path ??= await this.find(session);
    seen.bytes = seen.path === undefined ? undefined : (await stat(seen.path).catch(() => undefined))?.size;
  }

  private async find({ id, harness }: Session): Promise<string | undefined> {
    if (harness === 'claude') return (await claudeTranscript(id, claudeConfigDir()))?.path;
    const dir = this.store.runtimeDir(id);
    if (harness === 'codex') return (await codexThread(dir))?.path;
    const name = harness === 'pi' && (await readdir(dir)).find(name => name.endsWith('.jsonl'));
    return name ? join(dir, name) : undefined;
  }
}
