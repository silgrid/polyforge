// carries: packages/ui/src/execution/**, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/workflow/**
import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { buildSync } from 'esbuild';

const bundle = (code: string) => buildSync({
  write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' },
  stdin: { loader: 'tsx', resolveDir: resolve('test'), contents: `
    import { createRoot } from 'react-dom/client';
    const root = createRoot(document.querySelector('main'));
    ${code}` },
}).outputFiles[0].text;

const labels = '{ stepLabel: name => name, workStatus: () => null, candidateLabel: value => value }';

test('the owner sees decisions with evidence and opens the step session by session id', async ({ page }) => {
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: bundle(`
    import { RunView } from '@polyforge/ui/execution';
    const header = { format: 1, lane: 'demo', summary: '演示', steps: [{ id: 'verify', run: 'session' }] };
    const labels = ${labels};
    root.render(<RunView hub="default" project="demo" wi="demo-1" labels={labels}
      renderStep={session => <section aria-label="步骤记录">{session === 's1' ? '检查结果' : ''}</section>}
      snapshot={{ run: { wi: 'demo-1', step: 'verify', round: 3, status: 'needs_owner', awaiting: 'owner' },
        header, ledger: [
          { seq: 1, at: '2026-12-23T10:00:00Z', change: { kind: 'run.opened', lane: { project: 'demo', header }, settings: {} } },
          { seq: 2, at: '2026-12-23T10:01:00Z', change: { kind: 'step.started', session: 's1', step: 'verify' } },
          { seq: 3, at: '2026-12-23T10:02:00Z', change: { kind: 'step.handed_off', session: 's1' } },
          { seq: 4, at: '2026-12-23T10:03:00Z', change: { kind: 'decision', action: 'park', why: '测试失败', evidence: ['report.txt'] } },
        ] }} />);
  `) });
  await expect(page.getByText('测试失败')).toBeVisible();
  await expect(page.getByText('report.txt')).toBeVisible();
  await page.getByRole('button', { name: '看会话', exact: true }).click();
  await expect(page.getByRole('region', { name: '步骤记录' })).toContainText('检查结果');
});
