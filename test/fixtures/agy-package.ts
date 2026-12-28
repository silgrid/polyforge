// What the Antigravity installer's tests share: a package, its manifest and the download that serves it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { StepFailure } from '@polyforge/kernel';
import type { AgyManifest } from '../../packages/host/index.ts';

const run = promisify(execFile);
let serial = 0;

/** An empty home and workspace beside each other, removed with the test. */
export async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-agy-install-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  await Promise.all([mkdir(home), mkdir(workspace)]);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, home, workspace };
}

/** A package whose `agy` prints `output` (its version unless given) and exits with `exit`. */
export async function packageBytes(root: string, version: string, options: { binary?: string; output?: string; exit?: number } = {}) {
  const dir = join(root, `pkg-${++serial}`);
  const binary = options.binary ?? 'agy';
  const file = join(dir, binary);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `#!/bin/sh\nprintf "${options.output ?? version}\\n"\n${options.exit !== undefined ? `exit ${options.exit}\n` : ''}`, { mode: 0o755 });
  const archive = join(root, `pkg-${serial}.tar.gz`);
  await run('tar', ['-czf', archive, '-C', dir, binary]);
  return readFile(archive);
}

export const digest = (bytes: Buffer) => createHash('sha512').update(bytes).digest('hex');
export function manifestFor(version: string, bytes: Buffer, options: { key?: string; binary?: string; sha512?: string; path?: string } = {}): AgyManifest {
  const key = options.key ?? 'linux-x64';
  return {
    version,
    packages: { [key]: { url: `https://downloads.example.test${options.path ?? `/agy-${version}.tgz`}`,
      sha512: options.sha512 ?? digest(bytes), ...(options.binary ? { binary: options.binary } : {}) } },
  };
}

/** A download of `bytes` in pieces of `chunk`; `hang` never ends it. */
export function fakeFetch(bytes: Buffer, { chunk = bytes.length, hang = false, seen = [] as string[], status = 200 } = {}) {
  const parts: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += Math.max(1, chunk)) parts.push(bytes.subarray(at, at + Math.max(1, chunk)));
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    seen.push(String(input));
    let at = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true }); },
      async pull(controller) {
        if (at < parts.length) return controller.enqueue(parts[at++]);
        if (hang) return new Promise(() => {});
        controller.close();
      },
    });
    return new Response(body, { status, headers: { 'content-length': String(bytes.length) } });
  }) as typeof fetch;
  return { request, seen };
}

/** The StepFailure `promise` rejects with. */
export const failures = async (promise: Promise<unknown>): Promise<StepFailure> => {
  try { await promise; } catch (error) {
    assert.ok(error instanceof StepFailure, String(error));
    return error;
  }
  assert.fail('expected a StepFailure');
};
