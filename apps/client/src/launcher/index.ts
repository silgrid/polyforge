import { version } from '../../package.json';
import { TERM, WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import { LOCAL_LAUNCHER_SEARCH, LOCAL_START_STEPS, LOCAL_STARTING, QUIT_LAUNCHER_SEARCH } from './bridge.ts';
import type { Launcher, LauncherWorkstation, LocalStartStep, QuitView } from './bridge.ts';

declare global {
  interface Window { polyforgeLauncher: Launcher }
}

const copy = WORKSTATION_COPY;
// What each local start step does, in plain words (see LOCAL_START_STEPS).
const steps: Record<LocalStartStep, { label: string; detail: string }> = {
  runtime: { label: '准备运行环境', detail: '首次启动需安装运行环境，之后会更快。' },
  image: { label: '准备主机镜像', detail: '首次启动要从分发频道下载主机镜像，之后不再下载。' },
  container: { label: '启动主机容器', detail: '首次启动需载入镜像，可能要几分钟。' },
  interface: { label: '打开主机界面', detail: '正在登录本机并载入界面。' },
};

const $ = <T extends Element>(selector: string) => document.querySelector<T>(selector)!;
const startup = $<HTMLElement>('#startup');
const title = $('#startup-title');
const stepLine = $<HTMLElement>('#startup-step');
const progress = $<HTMLElement>('#startup-progress');
const detail = $<HTMLElement>('#startup-detail');
const startupCancel = $<HTMLButtonElement>('#startup-cancel');
const actions = $<HTMLElement>('#startup-actions');
const retry = $<HTMLButtonElement>('#retry');
const elsewhere = $<HTMLButtonElement>('#elsewhere');
const connection = $<HTMLElement>('#connection');
const hostList = $<HTMLUListElement>('#hosts');
const hostsEmpty = $<HTMLElement>('#hosts-empty');
const requirements = $<HTMLElement>('#local-requirements');
const add = $<HTMLDetailsElement>('#add');
const nativeSetup = $<HTMLButtonElement>('#native-setup');
const form = $<HTMLFormElement>('#add form');
const nameInput = $<HTMLInputElement>('#host-name');
const addressInput = $<HTMLInputElement>('#host-address');
const keyInput = $<HTMLInputElement>('#host-key');
const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
const cancel = $<HTMLButtonElement>('#cancel');
const status = $('#status');
// The quit's box (main/app-quit.ts): this page shows only it, until the app quits.
const quitView = window.location.search === QUIT_LAUNCHER_SEARCH;
// The bundled local start opens on its own view; 「连接其他主机」 switches this page to the host list.
let localView = window.location.search === LOCAL_LAUNCHER_SEARCH;
let localReason: string | null = '正在检查本地运行环境…';
let rows: LauncherWorkstation[] = [];
let busy = false;

$('#version').textContent = `Polyforge v${version}`;
$('#connection-title').textContent = copy.launcher.heading;
$('#hosts-title').textContent = copy.launcher.saved;
hostsEmpty.textContent = copy.launcher.empty;
$('#add-title').textContent = copy.launcher.form;
form.querySelector('label[for=host-name]')!.textContent = copy.dialog.name;
nameInput.placeholder = copy.dialog.namePlaceholder;
form.querySelector('label[for=host-address]')!.textContent = copy.dialog.address;
form.querySelector('label[for=host-key]')!.textContent = copy.dialog.key;
submit.textContent = copy.launcher.submit;
// The window shows only after this page has loaded, so the first frame already has the theme.
const showTheme = (dark: boolean) => { document.documentElement.dataset.theme = dark ? 'dark' : 'light'; };
showTheme(window.polyforgeLauncher.dark);
window.polyforgeLauncher.onTheme(showTheme);

function showProgress(step?: LocalStartStep) {
  const index = step ? LOCAL_START_STEPS.indexOf(step) : -1;
  progress.classList.toggle('indeterminate', index < 0);
  progress.querySelectorAll('i').forEach((segment, i) => {
    segment.classList.toggle('done', i < index);
    segment.classList.toggle('current', i === index);
  });
  if (index < 0) {
    progress.removeAttribute('aria-valuenow');
    progress.removeAttribute('aria-valuetext');
    return;
  }
  const text = `第 ${index + 1} 步，共 ${LOCAL_START_STEPS.length} 步：${steps[step!].label}`;
  progress.setAttribute('aria-valuenow', String(index));
  progress.setAttribute('aria-valuetext', text);
}

function showLocal(message: string, connecting: boolean, step?: LocalStartStep, progressLine?: string) {
  const starting = connecting && message === LOCAL_STARTING;
  const failed = !connecting && !!message;
  title.textContent = starting ? '正在启动本机' : connecting ? '请稍候' : failed ? '无法打开本机' : '本机已停止';
  stepLine.textContent = !starting ? '' : step
    ? `第 ${LOCAL_START_STEPS.indexOf(step) + 1} 步，共 ${LOCAL_START_STEPS.length} 步 · ${steps[step].label}`
    : '正在准备…';
  stepLine.hidden = !starting;
  progress.hidden = !connecting;
  if (connecting) showProgress(starting ? step : undefined);
  detail.textContent = starting ? step ? progressLine ?? steps[step].detail : '首次启动可能需要几分钟。' : '';
  detail.hidden = !detail.textContent;
  // A start can be cancelled while it runs (as 「取消连接」 in the host list); a cleanup cannot.
  startupCancel.hidden = !starting;
  status.textContent = starting ? '' : message;
  status.classList.toggle('error', failed);
  actions.hidden = connecting;
  retry.textContent = failed ? '重试' : '启动本机';
}

function setBusy(value: boolean) {
  busy = value;
  for (const button of hostList.querySelectorAll<HTMLButtonElement>('button')) {
    button.disabled = busy || (button.dataset.id === 'local' && localReason !== null);
  }
  for (const control of [nameInput, addressInput, keyInput, submit, nativeSetup]) control.disabled = busy;
}

function showStatus(message: string, connecting = false, cancellable = connecting, step?: LocalStartStep, progressLine?: string) {
  if (localView) {
    busy = connecting;
    showLocal(message, connecting, step, progressLine);
    return;
  }
  status.textContent = connecting && message === LOCAL_STARTING && step
    ? `正在启动本机 · 第 ${LOCAL_START_STEPS.indexOf(step) + 1} 步，共 ${LOCAL_START_STEPS.length} 步：${progressLine ?? `${steps[step].label}…`}`
    : message;
  status.classList.toggle('error', !connecting && !!message);
  cancel.hidden = !cancellable;
  setBusy(connecting);
}

function badge(row: LauncherWorkstation) {
  if (row.local) return '';
  return row.status === 'unchecked' ? '' : copy.settings.status[row.status];
}

function renderHosts() {
  hostList.replaceChildren(...rows.map(row => {
    const item = document.createElement('li');
    const button = Object.assign(document.createElement('button'), { type: 'button', className: 'host', textContent: row.name });
    button.dataset.id = row.id;
    const hint = Object.assign(document.createElement('span'), {
      className: 'host-hint', id: `host-hint-${row.id}`, textContent: row.local ? copy.menu.localHint : row.origin,
    });
    const described = [hint.id];
    item.append(button, hint);
    const text = badge(row);
    if (text) {
      const state = Object.assign(document.createElement('span'), { className: `badge ${row.status}`, id: `host-status-${row.id}`, textContent: text });
      described.push(state.id);
      item.append(state);
    }
    if (row.local) described.push(requirements.id);
    button.setAttribute('aria-describedby', described.join(' '));
    button.addEventListener('click', () => { void open(row); });
    return item;
  }));
  const remote = rows.some(row => !row.local);
  hostsEmpty.hidden = remote;
  requirements.hidden = !rows.some(row => row.local) || !localReason;
  requirements.textContent = localReason ?? '';
  setBusy(busy);
}

async function refreshAvailability() {
  try {
    localReason = await window.polyforgeLauncher.localAvailability();
  } catch { localReason = '无法检查本地运行环境。'; }
  renderHosts();
}

async function refreshHosts() {
  try {
    rows = await window.polyforgeLauncher.workstations();
    // The form starts open while there is no remote host to pick.
    add.open = !rows.some(row => !row.local);
    renderHosts();
  } catch { showStatus('无法读取已保存的主机。'); }
}

// The main process sends the list whenever it changes and each time it shows this page again.
window.polyforgeLauncher.onWorkstations(next => {
  rows = next;
  renderHosts();
  if (!localView) void refreshAvailability();
});
window.polyforgeLauncher.onStatus((message, waiting, step, progressLine) => {
  showStatus(message, waiting, waiting && message === LOCAL_STARTING, step, progressLine);
  if (!localView) void refreshAvailability();
});

async function startLocal() {
  if (busy) return;
  showStatus(LOCAL_STARTING, true);
  try {
    const result = await window.polyforgeLauncher.startLocal();
    if (result.error) showStatus(result.error);
  } catch {
    showStatus('无法启动本机，请重试。');
  }
}

async function open(row: LauncherWorkstation) {
  if (busy) return;
  if (row.local) showStatus(LOCAL_STARTING, true);
  else showStatus(copy.menu.opening(row.name), true, false);
  try {
    const result = await window.polyforgeLauncher.openWorkstation(row.id);
    if (!result.ok) showStatus(result.message);
    else if (!row.local) showStatus('');
  } catch {
    showStatus(`无法打开${TERM.host}，请重试。`);
  }
}

function showConnection() {
  localView = false;
  startup.hidden = actions.hidden = true;
  connection.hidden = false;
  showStatus('');
  void refreshHosts();
  void refreshAvailability();
}

/**
 * The quit's state: this Mac's host stopping, with the seconds waited (and 「强制退出」 past the patience), or the
 * reason it did not stop with 「强制退出」. A remote host only disconnected: the box says so.
 */
function showQuit(view: QuitView) {
  const text = copy.quit;
  const failed = view.phase === 'failed';
  const offered = view.phase !== 'stopping';
  $('#quitting-title').textContent = failed ? text.failedTitle : text.title;
  const step = $<HTMLElement>('#quitting-step');
  step.textContent = failed ? '' : text.waited(view.seconds);
  step.hidden = failed;
  $<HTMLElement>('#quitting-progress').hidden = failed;
  // A host whose stop failed may still run: 「只停止、不删除」 no longer describes it.
  $<HTMLElement>('#quitting-kept').hidden = failed;
  $<HTMLElement>('#quitting-remote').hidden = !view.remote;
  $<HTMLElement>('#quitting-after').hidden = !offered;
  $<HTMLButtonElement>('#force-quit').hidden = !offered;
  status.textContent = failed ? view.reason : view.phase === 'slow' ? text.slow : '';
  status.classList.toggle('error', failed);
}

if (quitView) {
  $('#quitting-kept').textContent = copy.quit.kept;
  $('#quitting-remote').textContent = copy.quit.remote;
  $('#quitting-after').textContent = copy.quit.after;
  const force = $<HTMLButtonElement>('#force-quit');
  force.textContent = copy.quit.force;
  // The status line (a slow stop's words, a failed one's reason) right under the title's step line, above the rest.
  $('#quitting-step').after(status);
  force.addEventListener('click', () => {
    force.disabled = true;
    void window.polyforgeLauncher.forceQuit().catch(() => { force.disabled = false; });
  });
  $<HTMLElement>('#quitting').hidden = false;
  showQuit({ phase: 'stopping', seconds: 0, remote: false });
  window.polyforgeLauncher.onQuit(showQuit);
} else if (localView) {
  startup.hidden = false;
  showLocal(LOCAL_STARTING, true);
  retry.addEventListener('click', startLocal);
  elsewhere.addEventListener('click', showConnection);
} else {
  showConnection();
}
nativeSetup.addEventListener('click', async () => {
  try {
    const { openNativeSetup } = await import('./native-setup.tsx');
    if (!busy) await openNativeSetup(nativeSetup);
  } catch {
    showStatus('无法打开原生主机安装，请重试。');
  }
});
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy) return;
  const input = { name: nameInput.value, origin: addressInput.value, key: keyInput.value };
  showStatus(copy.menu.opening(input.name.trim() || input.origin.trim()), true, false);
  try {
    const result = await window.polyforgeLauncher.addWorkstation(input);
    if (!result.ok) {
      showStatus(result.message);
      const fields: Record<string, HTMLInputElement> = { name: nameInput, origin: addressInput, key: keyInput };
      const field = fields[result.field ?? 'origin'] ?? addressInput;
      field.focus();
      return;
    }
    showStatus('');
    form.reset();
    add.open = false;
  } catch {
    showStatus(`无法保存${TERM.host}，请重试。`);
  }
});
for (const button of [cancel, startupCancel]) {
  button.addEventListener('click', () => {
    void window.polyforgeLauncher.cancel().catch(() => showStatus('无法取消连接，请重试。'));
  });
}
