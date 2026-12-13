import { expect, test } from '@playwright/test';
import { buildSync } from 'esbuild';

const bundle = (code: string) => buildSync({
  write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' },
  stdin: { loader: 'tsx', resolveDir: import.meta.dirname, contents: `
    import { createRoot } from 'react-dom/client';
    const root = createRoot(document.querySelector('main'));
    ${code}` },
}).outputFiles[0].text;

test('owner sees decisions with evidence, session rows and only unread questions, then replies', async ({ page }) => {
  await page.setContent('<main></main><output></output>');
  await page.addScriptTag({ content: bundle(`
    import { RunPane, ButlerPanel } from '@polyforge/ui/execution';
    const question = {id:'q1', hub:'demo', project:'lib', from:'butler:demo/lib', text:'继续吗？', options:[{id:'yes',label:'继续',recommended:true}]};
    const ack = async (...args) => document.querySelector('output').textContent = JSON.stringify(args);
    root.render(<><RunPane run={{wi:'demo-1',round:2,step:'verify',status:'needs_owner',awaiting:'owner'}}
      ledger={[{seq:1,change:{kind:'step.started',session:'s1',step:'verify'}},
      {seq:2,change:{kind:'decision',action:'park',why:'测试失败',evidence:['report.txt']}}]}
      readHistory={async () => ({hasMore:false,rows:[{kind:'message',message:{role:'assistant',text:'检查结果',entryId:'m1'}},
        {kind:'tool',tool:{key:'cmd',entryId:'t1',name:'read',status:'success',result:'record'}}]})}/>
      <ButlerPanel projects={[{hub:'demo',project:'lib'},{hub:'alt',project:'lib'}]}
        messages={[question,{...question,id:'old',text:'旧消息',read:true}]} ack={ack}
        conversation={scope => <p>{scope.hub} 的管家</p>} /></>);
  `) });
  await expect(page.getByText('测试失败')).toBeVisible();
  await expect(page.getByText('report.txt')).toBeVisible();
  await page.getByRole('button', { name: '查看 verify 会话' }).click();
  await expect(page.getByText('检查结果')).toBeVisible();
  await expect(page.locator('[data-tool-key="cmd"]')).toHaveCount(1);
  await expect(page.getByText('旧消息')).toHaveCount(0);
  await page.getByRole('tab', { name: /alt/ }).click();
  await expect(page.getByText('alt 的管家')).toBeVisible();
  await expect(page.getByText('继续吗？')).toHaveCount(0);
  await page.getByRole('tab', { name: /demo/ }).click();
  await page.getByRole('button', { name: /继续.*推荐/ }).click();
  await expect(page.locator('output')).toHaveText('["q1","yes"]');
});

test('local host and hub pages open selected destinations using only the supplied bridge', async ({ page }) => {
  await page.setContent('<main></main><output></output>');
  await page.addScriptTag({ content: bundle(`
    import { HostList } from '@polyforge/ui/host';
    import { HubList } from '@polyforge/ui/hub';
    const bridge = {shell:{open:async url => document.querySelector('output').textContent=url}};
    root.render(<><HostList bridge={bridge} hosts={[{name:'开发',origin:'https://dev.invalid'}]}/>
      <HubList bridge={bridge} hubs={[{name:'共享',server:'https://hub.invalid'}]}/></>);
  `) });
  await page.getByRole('button', { name: /开发/ }).click();
  await expect(page.locator('output')).toHaveText('https://dev.invalid');
  await page.getByRole('button', { name: /共享/ }).click();
  await expect(page.locator('output')).toHaveText('https://hub.invalid');
});
