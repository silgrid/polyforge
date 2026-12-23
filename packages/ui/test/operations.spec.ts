// carries: packages/ui/src/execution/**, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/workflow/**
import { expect, test } from '@playwright/test';
import { buildSync } from 'esbuild';

const bundle = (code: string) => buildSync({
  write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' },
  stdin: { loader: 'tsx', resolveDir: import.meta.dirname, contents: `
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
  await page.getByRole('button', { name: /^第 1 次 · \d{2}-\d{2} \d{2}:\d{2}$/ }).click();
  await expect(page.getByRole('region', { name: '步骤记录' })).toContainText('检查结果');
});

test('the run view names acceptance and an acceptance rejection', async ({ page }) => {
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: bundle(`
    import { RunView } from '@polyforge/ui/execution';
    const labels = ${labels};
    const header = { format: 1, lane: 'demo', summary: '演示', steps: [{ id: 'build', run: 'session' }] };
    const opened = { seq: 1, at: '2026-12-23T10:00:00Z', change: { kind: 'run.opened', lane: { project: 'demo', header }, settings: {} } };
    root.render(<>
      <RunView hub="default" project="demo" wi="demo-1" labels={labels} renderStep={() => null}
        snapshot={{ run: { wi: 'demo-1', step: '', round: 2, status: 'active', awaiting: 'acceptance' }, header,
          ledger: [opened, { seq: 2, at: '2026-12-23T10:01:00Z', change: { kind: 'decision', action: 'accept', why: '交付完成' } }] }} />
      <RunView hub="default" project="demo" wi="demo-2" labels={labels} renderStep={() => null}
        snapshot={{ run: { wi: 'demo-2', step: 'build', round: 3, status: 'active', awaiting: 'butler' }, header,
          ledger: [opened, { seq: 2, at: '2026-12-23T10:01:00Z', change: { kind: 'decision', action: 'accept', why: '交付完成' } },
            { seq: 3, at: '2026-12-23T10:02:00Z', change: { kind: 'decision', action: 'rework', target: 'build', why: '缺证据' } }] }} />
    </>);
  `) });
  await expect(page.getByText('待验收', { exact: true })).toBeVisible();
  await expect(page.getByText('验收不过：缺证据', { exact: true })).toBeVisible();
});
