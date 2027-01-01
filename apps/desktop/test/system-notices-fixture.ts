// carries: packages/ui/src/messaging/SystemNotices.tsx, packages/contract/src/notices.ts
import type { Page } from '@playwright/test';
import type { SystemNotice } from '@polyforge/contract';

export const lost = '测试环境的登录接口返回 502，是不是你们昨天部署时改了端口？\n\n日志里最后一行是：\n\nupstream connect error, port 8080';
export const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
export const waiting = (extra: Partial<SystemNotice> = {}): SystemNotice => ({ id: 'ready-wait:lab:wi_l12:1', at: ago(0.1), read: false, title: 'shop#12 启动失败',
  reason: '就绪超过 30 分钟还没开始执行：两个开工名额都占着，等 shop#7、shop#11 跑完。', place: { profile: 'lab', project: 'shop', wi: 'wi_l12', slug: 'shop#12' }, ...extra });
export const unsent = (session: string, letter: string, extra: Partial<SystemNotice> = {}): SystemNotice => ({ id: `unsent:${letter}`, at: ago(0.5), read: false,
  title: '「登录页改版」信没送到', reason: '写给「接口联调」：7 天没有送到，不再送了。', place: { session, letter },
  letter: { from: '「登录页改版」', to: '「接口联调」', at: ago(168), text: '接口的字段定了吗？' }, ...extra });
export const unreceived = (reader: string, extra: Partial<SystemNotice> = {}): SystemNotice => ({ id: 'failure:msg_in', at: ago(1), read: false,
  title: '别处的来信没送进「旧部署」', reason: '这个会话的 Harness 起不来。',
  letter: { from: '张三的「接口联调」', to: '「旧部署」', reader, at: ago(2), text: lost }, ...extra });

export async function routeNotices(page: Page, notices: SystemNotice[]) {
  const host = { notices, marked: [] as string[], fails: undefined as string | undefined };
  await page.route(/\/api\/notices(\/|$)/, route => {
    const { pathname } = new URL(route.request().url());
    if (host.fails) return route.fulfill({ status: 500, json: { error: host.fails } });
    if (pathname === '/api/notices') return route.fulfill({ json: { notices: host.notices } });
    const id = decodeURIComponent(pathname.split('/')[3]!);
    host.marked.push(id);
    host.notices = host.notices.map(row => row.id === id ? { ...row, read: true } : row);
    return route.fulfill({ json: { ok: true } });
  });
  return host;
}

export const bell = (page: Page) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: /^系统通知/ });
export const popover = (page: Page) => page.getByRole('region', { name: '系统通知', exact: true });
export const row = (page: Page, title: string) => popover(page).getByRole('button', { name: title });
export const backToList = (page: Page) => popover(page).getByRole('button', { name: '回到列表', exact: true });
