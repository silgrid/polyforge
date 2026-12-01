import { version } from '../../package.json';
import { LOCAL_LAUNCHER_SEARCH, LOCAL_START_STEPS, LOCAL_STARTING } from './bridge.ts';
import type { Launcher, LocalStartStep } from './bridge.ts';

declare global {
  interface Window { polyforgeLauncher: Launcher }
}

// What each local start step does, in plain words (see LOCAL_START_STEPS).
const steps: Record<LocalStartStep, { label: string; detail: string }> = {
  runtime: { label: '准备 Kiri 运行环境', detail: '首次启动会安装并校验 Kiri，之后只需唤醒它的虚拟机。' },
  container: { label: '启动工作站容器', detail: '首次启动要载入工作站镜像，可能需要几分钟；随后等待服务就绪。' },
  interface: { label: '打开工作站界面', detail: '正在登录本地工作站并载入界面。' },
};

// This key and the file URL are shared with the previous desktop release.
const addressKey = 'polyforge.workstation.address';
const $ = <T extends Element>(selector: string) => document.querySelector<T>(selector)!;
const startup = $<HTMLElement>('#startup');
const title = $('#startup-title');
const stepLine = $<HTMLElement>('#startup-step');
const progress = $<HTMLElement>('#startup-progress');
const detail = $<HTMLElement>('#startup-detail');
const actions = $<HTMLElement>('#startup-actions');
const retry = $<HTMLButtonElement>('#retry');
const elsewhere = $<HTMLButtonElement>('#elsewhere');
const connection = $<HTMLElement>('#connection');
const form = $<HTMLFormElement>('form');
const address = $<HTMLInputElement>('#address');
const connect = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
const cancel = $<HTMLButtonElement>('#cancel');
const local = $<HTMLButtonElement>('#local');
const requirements = $('#local-requirements');
const status = $('#status');
// The bundled local start opens on its own view; 「连接其他工作站」 switches this page to the connection form.
let localView = window.location.search === LOCAL_LAUNCHER_SEARCH;
let localAvailable = false;
let busy = false;

$('#version').textContent = `Polyforge Client v${version}`;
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

function showLocal(message: string, connecting: boolean, step?: LocalStartStep) {
  const starting = connecting && message === LOCAL_STARTING;
  const failed = !connecting && !!message;
  title.textContent = starting ? '正在启动本地工作站' : connecting ? '请稍候' : failed ? '无法打开本地工作站' : '本地工作站已停止';
  stepLine.textContent = !starting ? '' : step
    ? `第 ${LOCAL_START_STEPS.indexOf(step) + 1} 步，共 ${LOCAL_START_STEPS.length} 步 · ${steps[step].label}`
    : '正在准备…';
  stepLine.hidden = !starting;
  progress.hidden = !connecting;
  if (connecting) showProgress(starting ? step : undefined);
  detail.textContent = starting ? step ? steps[step].detail : '首次启动可能需要几分钟。' : '';
  detail.hidden = !detail.textContent;
  status.textContent = starting ? '' : message;
  status.classList.toggle('error', failed);
  actions.hidden = connecting;
  retry.textContent = failed ? '重试' : '启动本地工作站';
}

function showStatus(message: string, connecting = false, cancellable = connecting, step?: LocalStartStep) {
  busy = connecting;
  if (localView) {
    showLocal(message, connecting, step);
    return;
  }
  status.textContent = connecting && message === LOCAL_STARTING && step
    ? `正在启动本地工作站 · 第 ${LOCAL_START_STEPS.indexOf(step) + 1} 步，共 ${LOCAL_START_STEPS.length} 步：${steps[step].label}…`
    : message;
  status.classList.toggle('error', !connecting && !!message);
  address.disabled = connect.disabled = connecting;
  cancel.hidden = !cancellable;
  local.disabled = !localAvailable || connecting;
}

async function refreshAvailability() {
  try {
    const reason = await window.polyforgeLauncher.localAvailability();
    localAvailable = reason === null;
    requirements.textContent = reason ?? '';
    local.disabled = !localAvailable || busy;
  } catch { requirements.textContent = '无法检查 Kiri 种子资源。'; }
}

window.polyforgeLauncher.onStatus((message, waiting, step) => {
  showStatus(message, waiting, waiting && message === LOCAL_STARTING, step);
  if (!localView) void refreshAvailability();
});

async function startLocal() {
  if (busy) return;
  showStatus(LOCAL_STARTING, true);
  try {
    const result = await window.polyforgeLauncher.startLocal();
    if ('error' in result && result.error) showStatus(result.error);
  } catch {
    showStatus('无法启动本地工作站，请重试。');
  }
}

function showConnection() {
  localView = false;
  startup.hidden = actions.hidden = true;
  connection.hidden = false;
  showStatus('');
  try { address.value = localStorage.getItem(addressKey) ?? ''; } catch { /* Storage may be unavailable. */ }
  address.focus();
  void refreshAvailability();
}

if (localView) {
  startup.hidden = false;
  showLocal(LOCAL_STARTING, true);
  retry.addEventListener('click', startLocal);
  elsewhere.addEventListener('click', showConnection);
} else {
  showConnection();
}
local.addEventListener('click', startLocal);
form.addEventListener('submit', async event => {
  event.preventDefault();
  const value = address.value;
  showStatus('正在加载工作站界面…', true);
  try {
    const result = await window.polyforgeLauncher.connect(value);
    if ('error' in result) {
      showStatus(result.error);
      return;
    }
    address.value = result.origin;
    try { localStorage.setItem(addressKey, result.origin); } catch { /* Storage may be unavailable. */ }
  } catch {
    showStatus('无法启动连接，请重试。');
  }
});
cancel.addEventListener('click', () => {
  void window.polyforgeLauncher.cancel().catch(() => showStatus('无法取消连接，请重试。'));
});
