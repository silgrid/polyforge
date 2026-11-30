import { LOCAL_LAUNCHER_SEARCH, LOCAL_STARTING } from './bridge.ts';
import type { Launcher } from './bridge.ts';

declare global {
  interface Window { polyforgeLauncher: Launcher }
}

// This key and the file URL are shared with the previous desktop release.
const addressKey = 'polyforge.workstation.address';
const localView = window.location.search === LOCAL_LAUNCHER_SEARCH;
const startup = document.querySelector<HTMLElement>('#startup')!;
const title = document.querySelector('#startup-title')!;
const progress = document.querySelector('progress')!;
const retry = document.querySelector<HTMLButtonElement>('#retry')!;
const connection = document.querySelector<HTMLElement>('#connection')!;
const form = document.querySelector('form')!;
const address = document.querySelector<HTMLInputElement>('#address')!;
const connect = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
const cancel = document.querySelector<HTMLButtonElement>('#cancel')!;
const local = document.querySelector<HTMLButtonElement>('#local')!;
const requirements = document.querySelector('#local-requirements')!;
const status = document.querySelector('#status')!;
let localAvailable = false;
let busy = false;

function showStatus(message: string, connecting = false, cancellable = connecting) {
  busy = connecting;
  if (localView) {
    status.textContent = message === LOCAL_STARTING ? '' : message;
    title.textContent = connecting ? '客户端初始化中' : message ? '客户端初始化失败' : 'Polyforge Client';
    progress.hidden = !connecting;
    retry.hidden = connecting;
    retry.textContent = message ? '重试' : '启动本地工作站';
    return;
  }
  status.textContent = message;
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

window.polyforgeLauncher.onStatus((message, waiting) => {
  showStatus(message, waiting, waiting && message === LOCAL_STARTING);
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

if (localView) {
  startup.hidden = false;
  document.querySelector('main')!.classList.add('local-view');
  retry.addEventListener('click', startLocal);
} else {
  connection.hidden = false;
  try { address.value = localStorage.getItem(addressKey) ?? ''; } catch { /* Storage may be unavailable. */ }
  address.focus();
  void refreshAvailability();
  local.addEventListener('click', startLocal);
}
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
