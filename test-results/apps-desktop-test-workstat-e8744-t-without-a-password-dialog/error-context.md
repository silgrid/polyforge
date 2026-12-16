# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: apps/desktop/test/workstation-switch.spec.ts >> a lost login signs in again through the Mac app, and a refused key asks for it without a password dialog
- Location: apps/desktop/test/workstation-switch.spec.ts:345:1

# Error details

```
TypeError: apiRequestContext.post: Invalid URL
```

# Test source

```ts
  246 |   await expect(detail.getByRole('button', { name: /修改|编辑/ })).toHaveCount(0);
  247 |   await detail.getByRole('button', { name: '打开主机' }).click();
  248 |   await expect.poll(() => named(page, 'open')).toEqual([[lab.id]]);
  249 | 
  250 |   // The name: a taken one is refused in red and saves nothing; Esc puts the saved name back; Enter saves.
  251 |   const name = detail.getByLabel('名称', { exact: true });
  252 |   await expect(name).toHaveValue('实验室');
  253 |   await name.fill('办公室 Linux');
  254 |   await name.press('Enter');
  255 |   await expect(detail.getByRole('alert')).toHaveText('这个主机名称已存在。');
  256 |   await expect(name).toHaveAttribute('aria-invalid', 'true');
  257 |   await name.press('Escape');
  258 |   await expect(name).toHaveValue('实验室');
  259 |   await expect(detail.getByRole('alert')).toHaveCount(0);
  260 |   await name.fill('实验室 B');
  261 |   await name.press('Enter');
  262 |   await expect.poll(() => named(page, 'update')).toEqual([[lab.id, { name: '实验室 B' }]]);
  263 |   await expect(name).toHaveValue('实验室 B');
  264 | 
  265 |   // The address and key are one group: plain HTTP is warned about, a taken address is refused, × or focus leaving drops the change.
  266 |   const link = detail.getByRole('group', { name: '地址与密钥' });
  267 |   const address = link.getByLabel('地址', { exact: true });
  268 |   const key = link.getByLabel('密钥', { exact: true });
  269 |   await expect(address).toHaveValue('http://lab.example.com:30141');
  270 |   await expect(link.getByText('HTTP 会明文传输密钥，只适合内网或 VPN。')).toBeVisible();
  271 |   await address.fill('https://office.example.com:8443');
  272 |   await address.press('Enter');
  273 |   await expect(link.getByRole('alert')).toHaveText('已添加这个连接地址。');
  274 |   await page.screenshot({ path: info.outputPath('settings-host-detail-light.png') });
  275 |   await link.getByRole('button', { name: '撤销修改' }).click();
  276 |   await expect(address).toHaveValue('http://lab.example.com:30141');
  277 |   await expect(link.getByRole('alert')).toHaveCount(0);
  278 |   await address.fill('https://lab2.example.com');
  279 |   await detail.getByRole('heading', { name: /^实验室/ }).click();
  280 |   await expect(address).toHaveValue('http://lab.example.com:30141');
  281 |   // Moving between the group's fields keeps the change; Enter saves both, opening nothing.
  282 |   await address.fill('https://Lab.example.com');
  283 |   await key.focus();
  284 |   await key.fill('lab-key');
  285 |   await expect(address).toHaveValue('https://Lab.example.com');
  286 |   await expect(link.getByText('HTTP 会明文传输密钥，只适合内网或 VPN。')).toHaveCount(0);
  287 |   await key.press('Enter');
  288 |   await expect.poll(async () => (await named(page, 'update')).at(-1)).toEqual([lab.id, { origin: 'https://lab.example.com', key: 'lab-key' }]);
  289 |   await expect(key).toHaveValue('');
  290 |   await expect(link.getByRole('status', { name: '已保存' })).toBeVisible();
  291 |   expect(await named(page, 'open')).toEqual([[lab.id]]);
  292 |   expect(await named(page, 'signInAgain')).toEqual([]);
  293 |   // What the app refuses shows under the field it names, else at the group's end; the change stays to retry or undo.
  294 |   await setResults(page, { update: { ok: false, code: 'key-rejected', field: 'key', message: '实验室 拒绝了密钥，请更新密钥。' } });
  295 |   await key.fill('wrong-key');
  296 |   await key.press('Enter');
  297 |   // `has` is matched inside each row, so it starts from the page.
  298 |   await expect(link.locator('.pf-inline-row').filter({ has: page.getByLabel('密钥', { exact: true }) }).getByRole('alert'))
  299 |     .toHaveText('实验室 拒绝了密钥，请更新密钥。');
  300 |   await expect(link.getByRole('alert')).toHaveCount(1);
  301 |   await expect(key).toHaveAttribute('aria-invalid', 'true');
  302 |   await expect(address).not.toHaveAttribute('aria-invalid', 'true');
  303 |   await expect(key).toHaveValue('wrong-key');
  304 |   // Shots once the fields' colour transitions (the refusal's, the theme's) have ended.
  305 |   const settled = () => page.evaluate(async () => {
  306 |     await Promise.all(document.getAnimations().filter(animation => animation instanceof CSSTransition).map(animation => animation.finished));
  307 |   });
  308 |   await settled();
  309 |   await page.screenshot({ path: info.outputPath('settings-host-key-refused-light.png') });
  310 |   await page.emulateMedia({ colorScheme: 'dark' });
  311 |   await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  312 |   await settled();
  313 |   await page.screenshot({ path: info.outputPath('settings-host-key-refused-dark.png') });
  314 |   await page.emulateMedia({ colorScheme: 'light' });
  315 |   await setResults(page, { update: { ok: false, code: 'unreachable', message: '无法连接 实验室。' } });
  316 |   await key.press('Enter');
  317 |   await expect(link.locator('.pf-inline-group-foot').getByRole('alert')).toHaveText('无法连接 实验室。');
  318 |   await expect(key).not.toHaveAttribute('aria-invalid', 'true');
  319 |   await key.press('Escape');
  320 |   await expect(key).toHaveValue('');
  321 |   await setResults(page, {});
  322 |   // 「从这台 Mac 移除」 sits alone in the page's 危险操作, a small secondary button, and asks first (K3).
  323 |   const danger = detail.getByRole('region', { name: '危险操作' });
  324 |   await expect(danger.getByRole('button', { name: '从这台 Mac 移除', exact: true })).toHaveAttribute('data-kind', 'secondary');
  325 |   await danger.getByRole('button', { name: '从这台 Mac 移除', exact: true }).click();
  326 |   const confirm = page.getByRole('dialog', { name: '从这台 Mac 移除「实验室」？' });
  327 |   await expect(confirm).toContainText('只删这台 Mac 上的地址和密钥。');
  328 |   await expect(confirm.getByRole('button', { name: '移除', exact: true })).toHaveAttribute('data-kind', 'danger');
  329 |   await confirm.getByRole('button', { name: '移除', exact: true }).click();
  330 |   await expect(toastBox(page)).toHaveText('已移除 实验室。');
  331 |   expect(await named(page, 'remove')).toEqual([[lab.id]]);
  332 |   // Removed, the page is 此主机 again.
  333 |   await expect(dialog.getByRole('region', { name: '实验室' })).toHaveCount(0);
  334 |   await expectSettingsPage(page, '此主机');
  335 |   // A new key for the shown host at the same address signs it in again; a refusal shows at the group.
  336 |   const currentKey = current.getByLabel('密钥', { exact: true });
  337 |   await currentKey.fill('rotated');
  338 |   await setResults(page, { signInAgain: { ok: false, code: 'unreachable', message: '办公室 Linux 当前离线。' } });
  339 |   await currentKey.press('Enter');
  340 |   await expect(current.getByRole('group', { name: '地址与密钥' }).getByRole('alert')).toHaveText('办公室 Linux 当前离线。');
  341 |   expect((await named(page, 'update')).at(-1)).toEqual([office.id, { key: 'rotated' }]);
  342 |   expect(await named(page, 'signInAgain')).toEqual([[]]);
  343 | });
  344 | 
  345 | test('a lost login signs in again through the Mac app, and a refused key asks for it without a password dialog', async ({ page }) => {
> 346 |   expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
      |                              ^ TypeError: apiRequestContext.post: Invalid URL
  347 |   await fakeApp(page, { rows: [localRow()] });
  348 |   // No login in the context: the page asks the app at once, which signs in and reloads it.
  349 |   await page.goto('/');
  350 |   await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  351 |   const trace = await (await page.request.get('/__fixture/trace')).json() as { method: string; pathname: string }[];
  352 |   expect(trace.filter(call => call.pathname === '/api/web-auth' && call.method === 'POST')).toHaveLength(1);
  353 |   await expect(page.getByLabel('主机密码')).toHaveCount(0);
  354 | 
  355 |   // A remote host whose saved key is refused: a toast, and Settings → 主机 with the caret in the key field.
  356 |   const remote = await page.context().newPage();
  357 |   await page.context().clearCookies();
  358 |   await fakeApp(remote, { rows: [localRow(false), { ...office, current: true }] });
  359 |   await remote.addInitScript(() => {
  360 |     (window as unknown as { __fakeResults: unknown }).__fakeResults = {
  361 |       signInAgain: { ok: false, code: 'key-rejected', field: 'key', message: '办公室 Linux 拒绝了密钥，请更新密钥。' },
  362 |     };
  363 |   });
  364 |   await remote.goto('/');
  365 |   await expect(toastBox(remote)).toHaveText('办公室 Linux 拒绝了密钥，请更新密钥。');
  366 |   const currentKey = settings(remote).getByRole('region', { name: '连接', exact: true }).getByLabel('密钥', { exact: true });
  367 |   await expect(currentKey).toBeFocused();
  368 |   await settings(remote).getByRole('button', { name: '关闭设置', exact: true }).click();
  369 |   // The center button signs in through the app too; nothing asks for a password.
  370 |   const again = remote.getByRole('main').getByRole('button', { name: '重新登录', exact: true });
  371 |   await again.click();
  372 |   await expect(currentKey).toBeFocused();
  373 |   expect(await named(remote, 'signInAgain')).toHaveLength(2);
  374 |   await expect(remote.getByLabel('主机密码')).toHaveCount(0);
  375 | });
  376 | 
  377 | test('without the bridge a browser keeps its own host and password sign-in @host30', async ({ page }) => {
  378 |   expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  379 |   await page.goto('/');
  380 |   await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  381 |   await expect(page.getByRole('dialog', { name: '主机设置' }).getByLabel('主机密码')).toBeFocused();
  382 |   await page.getByLabel('主机密码').fill('fixture-secret');
  383 |   await page.getByRole('button', { name: '连接', exact: true }).click();
  384 |   await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  385 |   const host = new URL(page.url()).host;
  386 |   await expect(summary(page)).toHaveAccessibleName(`切换主机，当前为 ${host}`);
  387 |   await summary(page).click();
  388 |   await expect(options(page).getByRole('button')).toHaveText([`${host}${new URL(page.url()).origin}`]);
  389 |   await page.keyboard.press('Escape');
  390 |   await openHostSettings(page);
  391 |   // 主机's list has no saved hosts without the app's host bridge.
  392 |   await expect(settingsList(page, '主机').getByRole('button', { name: '此主机', exact: true })).toBeVisible();
  393 |   await expect(settingsList(page, '主机').getByRole('button', { name: '这台 Mac 保存的主机', exact: true })).toHaveCount(0);
  394 |   await expect(settings(page).getByRole('button', { name: '添加远程主机' })).toHaveCount(0);
  395 |   await expect(settings(page).getByRole('button', { name: '退出此浏览器' })).toBeVisible();
  396 |   await expect(settings(page).getByText('更新 Polyforge Mac 应用后可添加和切换远程主机。')).toHaveCount(0);
  397 |   // A browser saves no host record (the host's own page and its login cookie): nothing to remove, 「退出此浏览器」 instead.
  398 |   await expect(settings(page).getByRole('button', { name: /移除/ })).toHaveCount(0);
  399 | });
  400 | 
  401 | test('the Mac app menu\'s 「设置…」 (⌘,) opens 设置 on the page shown last @host30', async ({ page }) => {
  402 |   // The bridge member of a Mac app with the menu item: the page's listeners, and the item chosen.
  403 |   await page.addInitScript(() => {
  404 |     const listeners = new Set<() => void>();
  405 |     Object.assign(window, {
  406 |       polyforgeClient: {
  407 |         setThemeSource() {},
  408 |         onSettingsRequest(listener: () => void) {
  409 |           listeners.add(listener);
  410 |           return () => { listeners.delete(listener); };
  411 |         },
  412 |       },
  413 |       settingsListeners: () => listeners.size,
  414 |       chooseSettings: () => { for (const listener of listeners) listener(); },
  415 |     });
  416 |   });
  417 |   await openSignedIn(page);
  418 |   // One listener per page: the app enables nothing else for it.
  419 |   await expect.poll(() => page.evaluate(() => (window as unknown as { settingsListeners(): number }).settingsListeners())).toBe(1);
  420 |   await expect(settings(page)).toHaveCount(0);
  421 |   await page.evaluate(() => (window as unknown as { chooseSettings(): void }).chooseSettings());
  422 |   await expect(settings(page)).toBeVisible();
  423 |   // On the page shown last (S17): 对外访问, then closed and chosen again.
  424 |   await goToSettings(page, '对外访问');
  425 |   await settings(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  426 |   await expect(settings(page)).toHaveCount(0);
  427 |   await page.evaluate(() => (window as unknown as { chooseSettings(): void }).chooseSettings());
  428 |   await expectSettingsPage(page, '对外访问');
  429 | });
  430 | 
  431 | // A saved host named by its tailnet address: the button and every row show its first label, the rows' address without
  432 | // the tailnet suffix, as on a phone.
  433 | test('a host saved under a tailnet name shows its short name in the button and the list, never the tailnet suffix', async ({ page }) => {
  434 |   const tailnetHost: Row = { id: 'r-1234123412341234', local: false, name: 'devbox.tail0000.ts.net',
  435 |     origin: 'https://devbox.tail0000.ts.net:8443', current: false, status: 'online' };
  436 |   await openSignedIn(page, { rows: [localRow(), tailnetHost] });
  437 |   await summary(page).click();
  438 |   await expect(options(page).getByRole('button', { name: /^devbox/ })).toHaveText('devboxhttps://devbox:8443');
  439 |   await expect(options(page).getByRole('button', { name: '管理 devbox…', exact: true })).toBeVisible();
  440 |   await expect(page.getByText(/\.ts\.net/)).toHaveCount(0);
  441 | });
  442 | 
  443 | test('a narrow window keeps the menu on screen and the protocol beside the address, down to 320px', async ({ page }) => {
  444 |   await page.setViewportSize({ width: 390, height: 844 });
  445 |   await openSignedIn(page, { rows: [localRow(), office, lab] });
  446 |   await summary(page).click();
```