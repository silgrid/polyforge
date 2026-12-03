// carries: pi-restricted-extension.mjs workspace-worker.py
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';

type Tool = { name: string; execute: (id: string, input: Record<string, unknown>, signal: AbortSignal | undefined,
  update: unknown, ctx: unknown) => Promise<unknown> };
// The extension has no declarations: Pi loads it as JavaScript.
const { default: restrictedExtension } = await import('./pi-restricted-extension.mjs' as string) as { default: (pi: unknown) => void };
const options = { skip: process.platform !== 'linux' || !existsSync('/usr/bin/python3') };

/** The extension as Pi loads it for `profile`, with a recording confirm dialog that answers `answer`. */
async function load(t: TestContext, profile: string, answer: boolean) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pi-restricted-extension-')));
  const saved = ['PF_PI_RESTRICTED_ROOT', 'PF_PI_RESTRICTED_PROFILE', 'PF_PI_RESTRICTED_NONCE'].map(key => [key, process.env[key]] as const);
  Object.assign(process.env, { PF_PI_RESTRICTED_ROOT: root, PF_PI_RESTRICTED_PROFILE: profile, PF_PI_RESTRICTED_NONCE: 'n' });
  t.after(async () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const tools = new Map<string, Tool>();
  restrictedExtension({ registerTool: (tool: Tool) => tools.set(tool.name, tool), on() {}, getActiveTools: () => [...tools.keys()] });
  const asked: string[] = [];
  const ctx = { hasUI: true, ui: { async confirm(_title: string, detail: string) { asked.push(detail); return answer; } } };
  const write = (path: string, text = 'x') => tools.get('workspace_write')!.execute('call-1', { path, text }, undefined, undefined, ctx);
  return { asked, write };
}

test('the confirm profile asks the file worker (--check) before the owner: a write it refuses is never shown for approval', options, async t => {
  const f = await load(t, 'confirm', false);
  // Reserved names and paths out of the workspace: the worker's own refusal, no dialog.
  for (const path of ['.mcp.json', '.git/config', '.claude.json', '../outside.txt', '/etc/passwd', 'a/./b']) {
    await assert.rejects(f.write(path), (error: Error) => error.message !== 'Workspace write declined.', path);
  }
  assert.deepEqual(f.asked, []);
  // An allowed path is shown; the owner's refusal is the answer.
  await assert.rejects(f.write('notes/today.md', 'hello'), { message: 'Workspace write declined.' });
  assert.equal(f.asked.length, 1);
  assert.match(f.asked[0], /^"notes\/today\.md" · "call-1" · 5 bytes\n/);
});
