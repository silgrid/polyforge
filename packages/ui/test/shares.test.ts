// carries: packages/ui/src/kit/shares/*
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { buildSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ShareRow } from '@polyforge/contract';
import { HostError } from '../src/kit/host-login.ts';
import {
  adoptAutomationWithHash,
  shareAliasProblem,
  shareHistoryNote,
  shareKindLabels,
  shareOverwriteNote,
  shareUsesSlug,
  suggestShareAlias,
  type SharesState,
} from '../src/kit/shares/shares.ts';
import { workflowHasScripts } from '../src/workflow/model.ts';
import type * as SharedPageModule from '../src/kit/shares/SharedPage.tsx';

const bundle = (entry: string) => buildSync({
  entryPoints: [entry],
  bundle: true, jsx: 'automatic', external: ['react'], format: 'cjs', write: false, loader: { '.css': 'empty' },
}).outputFiles[0].text;
const baseRequire = createRequire(import.meta.url);
const reactWithServerStore = (() => {
  const react = baseRequire('react') as typeof import('react');
  return {
    ...react,
    useSyncExternalStore: <T,>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T,
    ) => react.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot ?? getSnapshot),
  };
})();
const exportsOf = (source: string) => {
  const module = { exports: {} };
  const req = (id: string) => (id === 'react' ? reactWithServerStore : baseRequire(id));
  new Function('module', 'require', source)(module, req);
  return module.exports as Record<string, unknown>;
};

const { AdoptAutomationDialog, InstallConfirmDialog, PublishShareDialog, RenameInstallDialog, ShareScopeTabs, WithdrawShareDialog } = exportsOf(
  bundle(new URL('../src/kit/shares/ShareDialogs.tsx', import.meta.url).pathname),
) as typeof import('../src/kit/shares/ShareDialogs.tsx');
const { SharedPage } = exportsOf(
  bundle(new URL('../src/kit/shares/SharedPage.tsx', import.meta.url).pathname),
) as typeof SharedPageModule;

const sampleRow: ShareRow = {
  hub: 'team',
  kind: 'automation',
  user_id: 'usr_a',
  user_name: '小满',
  item: 'pr-watch',
  name: 'PR 巡检',
  note: '每分钟查待评审 PR',
  version: '20270101.1',
  hash: 'h1',
  shared_at: '2027-01-01T08:00:00Z',
  mine: false,
  removable: false,
};

test('share kit recognizes automation kind and checks duplicates by call name', () => {
  assert.equal(shareKindLabels.automation, '自动化任务');
  assert.equal(shareUsesSlug('automation'), true);
  assert.equal(shareUsesSlug('skill'), true);
  assert.equal(shareUsesSlug('agent'), false);
  assert.equal(shareUsesSlug('workflow'), false);
});

test('SharedPage handles automation call-name conflicts and old AIHub upgrade notice without English', () => {
  const noop = () => {};
  const shares = {
    kind: 'automation' as const,
    reply: {
      hubs: [
        { hub: 'old-hub', error: '这个 AIHub 还不支持自动化，先升级它' },
        { hub: 'team' },
      ],
      rows: [sampleRow],
    },
    hubs: [
      { hub: 'old-hub', error: '这个 AIHub 还不支持自动化，先升级它' },
      { hub: 'team' },
    ],
    readyHubs: [{ hub: 'team' }],
    rows: [sampleRow],
    loading: false,
    error: undefined,
    reload: noop,
    act: (async () => ({ ok: true })) as SharesState['act'],
  };

  const html = renderToStaticMarkup(createElement(SharedPage, {
    kind: 'automation',
    shares,
    localItems: [{ id: 'pr-watch', name: '我自己的名字' }],
    renderContent: () => null,
    onInstalled: noop,
    onGoLocal: noop,
    onOpenSettings: noop,
  }));
  assert.match(html, /这个 AIHub 还不支持自动化，先升级它/);
  assert.match(html, /此主机已有调用名「pr-watch」，点击「安装」时需更换调用名。/);
  assert.match(html, /公开的自动化任务/);
});

test('PublishShareDialog and RenameInstallDialog render automation scope and call-name prompt', () => {
  const noop = () => {};
  const pubHtml = renderToStaticMarkup(createElement(PublishShareDialog, {
    kind: 'automation',
    id: 'pr-watch',
    name: 'PR 巡检',
    versionLabel: '20270101.1',
    hubs: [{ hub: 'team' }],
    rows: [],
    onPublish: async () => {},
    onClose: noop,
  }));
  assert.match(pubHtml, /执行计划/);
  assert.match(pubHtml, /启停状态/);

  const renameHtml = renderToStaticMarkup(createElement(RenameInstallDialog, {
    kind: 'automation',
    row: sampleRow,
    taken: new Set(['pr-watch']),
    onInstall: async () => {},
    onClose: noop,
  }));
  assert.match(renameHtml, /更换调用名再安装/);
  assert.match(renameHtml, /安装后的调用名/);
  assert.match(renameHtml, /pr-watch-2/);
  assert.match(renameHtml, /默认停用/);

  const withdrawHtml = renderToStaticMarkup(createElement(WithdrawShareDialog, {
    name: 'PR 巡检',
    rows: [sampleRow],
    onWithdraw: async () => {},
    onClose: noop,
  }));
  assert.match(withdrawHtml, /取消公开「PR 巡检」/);
  assert.match(withdrawHtml, />取消公开<\/button>/);

  assert.equal(
    shareOverwriteNote({
      origin: { hub: 'team', user: 'usr_a', item: 'pr-watch', by: '小满', version: '20270101.1', at: '2027-01-01', hash: 'h1' },
      hasCurrent: false,
      currentShared: false,
    }),
    '已安装的版本不能覆盖，改动会保存为新版本。',
  );
  assert.equal(
    shareOverwriteNote({ hasCurrent: true, currentShared: true }),
    '公开过的版本不能覆盖，改动会保存为新版本。',
  );
  assert.equal(shareHistoryNote, '自定义版本可公开到 AIHub；曾公开的版本不能覆盖保存。');
  const tabsHtml = renderToStaticMarkup(createElement(ShareScopeTabs, {
    tab: 'local',
    localCount: 2,
    shares: {
      kind: 'automation',
      reply: { hubs: [{ hub: 'team' }], rows: [sampleRow] },
      hubs: [{ hub: 'team' }],
      readyHubs: [{ hub: 'team' }],
      rows: [sampleRow],
      loading: false,
      error: undefined,
      reload: noop,
      act: (async () => ({ ok: true })) as SharesState['act'],
    },
    onChange: noop,
  }));
  assert.match(tabsHtml, />此主机/);
  assert.doesNotMatch(tabsHtml, />本机/);
});

test('suggestShareAlias truncates 63 and 64 char slugs to fit the suffix and trims trailing hyphens for skill and automation', () => {
  for (const kind of ['skill', 'automation'] as const) {
    const slug64 = 'a'.repeat(64);
    const s64 = suggestShareAlias(kind, { item: slug64, name: 'N', user_name: '小满' }, new Set([slug64]));
    assert.equal(s64.length, 64);
    assert.equal(s64, `${'a'.repeat(62)}-2`);
    assert.equal(shareAliasProblem(kind, s64, new Set([slug64])), '');

    const slug63 = 'b'.repeat(63);
    const s63 = suggestShareAlias(kind, { item: slug63, name: 'N', user_name: '小满' }, new Set([slug63]));
    assert.equal(s63.length, 64);
    assert.equal(s63, `${'b'.repeat(62)}-2`);
    assert.equal(shareAliasProblem(kind, s63, new Set([slug63])), '');

    const withHyphen = `${'c'.repeat(61)}-de`;
    const taken = new Set([withHyphen, `${'c'.repeat(61)}-2`]);
    const next = suggestShareAlias(kind, { item: withHyphen, name: 'N', user_name: '小满' }, taken);
    assert.equal(next, `${'c'.repeat(61)}-3`);
    assert.equal(shareAliasProblem(kind, next, taken), '');
  }
});

test('AdoptAutomationDialog reviews script before confirming and reloads when AIHub hash changed', async () => {
  const noop = () => {};
  const shares: SharesState = {
    kind: 'automation',
    reply: { hubs: [{ hub: 'team' }], rows: [sampleRow] },
    hubs: [{ hub: 'team' }],
    readyHubs: [{ hub: 'team' }],
    rows: [sampleRow],
    loading: false,
    error: undefined,
    reload: noop,
    act: (async () => ({ ok: true })) as SharesState['act'],
  };
  const html = renderToStaticMarkup(createElement(AdoptAutomationDialog, {
    id: 'pr-watch',
    name: 'PR 巡检',
    news: sampleRow,
    shares,
    onAdopted: noop,
    onClose: noop,
  }));
  assert.match(html, /确认改用「PR 巡检」的新脚本/);
  assert.match(html, /直接按新脚本运行/);
  assert.match(html, /正在读取新脚本/);

  let reloaded = 0;
  let changedMessage = '';
  const sent: unknown[] = [];
  const staleShares: Pick<SharesState, 'act' | 'reload'> = {
    reload: () => { reloaded += 1; },
    act: (async (action: unknown) => {
      sent.push(action);
      throw new HostError('这个自动化任务在 AIHub 上又有新改动，请重新查看脚本后再确认。', {
        status: 409,
        body: { reason: 'changed' },
      });
    }) as SharesState['act'],
  };
  const changed = await adoptAutomationWithHash(staleShares, 'pr-watch', 'h-old', msg => { changedMessage = msg; });
  assert.equal(changed, false);
  assert.equal(reloaded, 1);
  assert.match(changedMessage, /又有新改动/);
  assert.deepEqual(sent, [{ action: 'adopt', kind: 'automation', id: 'pr-watch', hash: 'h-old' }]);

  const okShares: Pick<SharesState, 'act' | 'reload'> = {
    reload: noop,
    act: (async () => ({ ok: true })) as SharesState['act'],
  };
  assert.equal(await adoptAutomationWithHash(okShares, 'pr-watch', 'h-new', noop), true);
});

test('workflow install confirmation shows host script notice only when the workflow carries scripts', () => {
  const noop = () => {};
  const notice = '里面的脚本会以你的身份在这台主机上运行。';
  const workflowRow: ShareRow = {
    ...sampleRow,
    kind: 'workflow',
    item: 'docs-review',
    name: 'docs-review',
    note: '文档校对',
  };

  assert.equal(workflowHasScripts({
    'LANE.md': '---\nformat: 1\nlane: a\nsummary: s\nsteps:\n  - id: s1\n    run: session\n    brief: steps/s1.md\n---\n',
    'steps/s1.md': '说明',
  }), false);
  assert.equal(workflowHasScripts({
    'LANE.md': '---\nformat: 1\nlane: a\nsummary: s\nsteps:\n  - id: s1\n    run: session\n    brief: scripts/brief.md\n---\n',
    'scripts/brief.md': '说明文档',
    'scripts/helper.ts': 'export const x = 1;',
  }), false);
  assert.equal(workflowHasScripts({
    'LANE.md': '---\nformat: 1\nlane: a\nsummary: s\nsteps:\n  - id: s1\n    run: scripts/check.ts\n    budget: 5m\n---\n',
    'scripts/check.ts': 'export default () => ({ status: "done", text: "ok" });',
  }), true);

  const confirmHtml = renderToStaticMarkup(createElement(InstallConfirmDialog, {
    kind: 'workflow',
    row: workflowRow,
    notice,
    onInstall: async () => true,
    onClose: noop,
  }));
  assert.match(confirmHtml, /安装「docs-review」/);
  assert.match(confirmHtml, /里面的脚本会以你的身份在这台主机上运行/);

  const renameWithNotice = renderToStaticMarkup(createElement(RenameInstallDialog, {
    kind: 'workflow',
    row: workflowRow,
    taken: new Set(['docs-review']),
    notice,
    onInstall: async () => {},
    onClose: noop,
  }));
  assert.match(renameWithNotice, /里面的脚本会以你的身份在这台主机上运行/);

  const renameWithoutNotice = renderToStaticMarkup(createElement(RenameInstallDialog, {
    kind: 'workflow',
    row: workflowRow,
    taken: new Set(['docs-review']),
    onInstall: async () => {},
    onClose: noop,
  }));
  assert.doesNotMatch(renameWithoutNotice, /里面的脚本会以你的身份在这台主机上运行/);
});
