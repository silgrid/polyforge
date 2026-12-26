// Pictures as people send them in a chat: screenshots of a made-up program, taken in the test's own browser.
import type { Page } from '@playwright/test';

const style = `*{box-sizing:border-box;margin:0}body{font:15px/1.6 sans-serif;color:#1f2733;background:#eef1f5}
.bar{display:flex;gap:10px;align-items:center;height:46px;padding:0 18px;background:#22364f;color:#fff}.bar i{margin-left:auto;font-style:normal;opacity:.7}
main{padding:22px}.card{padding:18px 20px;border:1px solid #d5dbe4;border-radius:10px;background:#fff}h1{margin-bottom:12px;font-size:20px}
.bad{margin:12px 0;padding:10px 12px;border-radius:6px;background:#fde7e7;color:#b32020}.go{display:inline-block;margin-top:12px;padding:8px 22px;border-radius:6px;background:#2563eb;color:#fff}
.in{margin-top:10px;padding:8px 12px;border:1px solid #c3cbd6;border-radius:6px;color:#66707e}table{width:100%;border-collapse:collapse}td,th{padding:9px 10px;border-bottom:1px solid #e3e8ef;text-align:left}
.ok{color:#177a3d}.no{color:#b32020}`;
const pages = {
  login: { width: 900, height: 560, body: `<div class="bar"><b>订单后台</b><i>测试环境</i></div><main><div class="card"><h1>登录</h1>
    <div class="in">zhouyao@example.com</div><div class="in">••••••••••</div><div class="bad">登录失败（401）：签名已过期，请重新获取密钥。</div><span class="go">登录</span></div></main>` },
  checks: { width: 1100, height: 620, body: `<div class="bar"><b>回归结果</b><i>第 32 次</i></div><main><div class="card"><table><tr><th>检查</th><th>用时</th><th>结果</th></tr>
    ${['登录回调', '用户列表', '订单导出', '权限切换', '消息提醒', '手机布局'].map((name, n) => `<tr><td>${name}</td><td>${12 + n * 7} 秒</td>
      <td class="${n === 2 ? 'no' : 'ok'}">${n === 2 ? '失败：导出超时' : '通过'}</td></tr>`).join('')}</table></div></main>` },
  phone: { width: 390, height: 844, body: `<div class="bar"><b>我的订单</b><i>9:41</i></div><main>${['已发货', '待付款', '已完成', '退款中', '已完成'].map((state, n) =>
    `<div class="card" style="margin-bottom:14px"><b>订单 2026${n + 11}08</b><p>${state} · ¥ ${(n + 1) * 86}.00</p>${n === 1 ? '<p class="bad">按钮被挡住了，点不到</p><span class="go">去付款</span>' : ''}</div>`).join('')}</main>` },
};

export async function screenshot(page: Page, name: keyof typeof pages): Promise<Buffer> {
  const { width, height, body } = pages[name];
  const tab = await page.context().newPage();
  await tab.setViewportSize({ width, height });
  await tab.setContent(`<meta name="viewport" content="width=${width}"><style>${style}</style>${body}`);
  const picture = await tab.screenshot();
  await tab.close();
  return picture;
}
