import { expect, test } from '@playwright/test';
import { buildSync } from 'esbuild';

const bundle = (code: string) => buildSync({
  write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' },
  stdin: { loader: 'tsx', resolveDir: import.meta.dirname, contents: `
    import { createRoot } from 'react-dom/client';
    const root = createRoot(document.querySelector('main'));
    ${code}` },
}).outputFiles[0].text;

test('the owner sees decisions with evidence and the step session rows', async ({ page }) => {
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: bundle(`
    import { RunDetail } from '@polyforge/ui/execution';
    root.render(<RunDetail run={{wi:'demo-1',round:2,step:'verify',status:'needs_owner',awaiting:'owner'}}
      ledger={[{seq:1,change:{kind:'step.started',session:'s1',step:'verify'}},
      {seq:2,change:{kind:'decision',action:'park',why:'测试失败',evidence:['report.txt']}}]}
      readHistory={async () => ({hasMore:false,rows:[{kind:'message',message:{role:'assistant',text:'检查结果',entryId:'m1'}},
        {kind:'tool',tool:{key:'cmd',entryId:'t1',name:'read',status:'success',result:'record'}}]})}/>
  `) });
  await expect(page.getByText('测试失败')).toBeVisible();
  await expect(page.getByText('report.txt')).toBeVisible();
  await page.getByRole('button', { name: '查看 verify 会话' }).click();
  await expect(page.getByText('检查结果')).toBeVisible();
  await expect(page.locator('[data-tool-key="cmd"]')).toHaveCount(1);
});
