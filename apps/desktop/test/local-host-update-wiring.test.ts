// carries: apps/desktop/src/main/index.ts
// What main/index.ts hands over for the update of this Mac's own host: the notice goes to that host's page only, the
// card and 「检查更新…」 ask the local host as it is at that moment, and the card names the chosen channel.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';
import { NATIVE_REMOTE_IPC } from '../src/shared/native-remote-bridge.ts';
import { LOCAL_ID } from '../src/main/remote-workstations.ts';

const file = new URL('../src/main/index.ts', import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);

/** The member `name` of the object main/index.ts hands to `callee`, run over the names it uses. */
function wired(callee: string, name: string, scope: Record<string, unknown>) {
  let found: string | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === callee)
      for (const arg of node.arguments) if (ts.isObjectLiteralExpression(arg))
        found ??= arg.properties.find(member => member.name?.getText(source) === name)?.getText(source);
    node.forEachChild(visit);
  };
  visit(source);
  assert.ok(found, `${callee}'s ${name} not found in main/index.ts`);
  return new Function(...Object.keys(scope), `return ${stripTypeScriptTypes(`({ ${found} })`)}.${name};`)(...Object.values(scope));
}

test('the notice of a local update reaches this Mac\'s own page and no other', () => {
  const sent: unknown[] = [];
  const page = (id: string, gone = false) => ({ id, contents: { isDestroyed: () => gone, send: (channel: string) => sent.push([id, channel]) } });
  wired('darwinLocalHost', 'updateChanged',
    { allHosts: () => [page('r-0123456789abcdef'), page(LOCAL_ID), page(LOCAL_ID, true)], LOCAL_ID, NATIVE_REMOTE_IPC })();
  assert.deepEqual(sent, [[LOCAL_ID, NATIVE_REMOTE_IPC.updateChanged]]);
});

test('the card and the app\'s own check ask the local host, and an app without one answers nothing', async () => {
  const asked: string[] = [];
  const darwinLocal = { update: async (action: string) => { asked.push(action); return { ok: true, prepared: { version: '0.3.0-rc.6' } }; },
    updateOffer: async () => { asked.push('offer'); return { version: '0.3.0-rc.7' }; } };
  assert.deepEqual(await wired('registerRemoteInstall', 'localUpdate', { darwinLocal })('poll'), { ok: true, prepared: { version: '0.3.0-rc.6' } });
  assert.equal(await wired('createAppUpdate', 'hostOffer', { darwinLocal })(), '0.3.0-rc.7');
  assert.deepEqual(asked, ['poll', 'offer']);
  assert.equal(await wired('registerRemoteInstall', 'localUpdate', { darwinLocal: undefined })('poll'), undefined);
  assert.equal(await wired('createAppUpdate', 'hostOffer', { darwinLocal: undefined })(), undefined);
});

test('the card names the channel chosen at that moment', () => {
  let chosen = 'rc';
  const name = wired('darwinLocalHost', 'channelName', { currentChannelName: () => chosen });
  assert.equal(name(), 'rc');
  chosen = 'release';
  assert.equal(name(), 'release');
});
