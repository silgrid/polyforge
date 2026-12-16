import { version } from '../../package.json';
import { TERM, WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { QUIT_LAUNCHER_SEARCH } from './bridge.ts';
import type { Launcher, LauncherWorkstation, QuitView } from './bridge.ts';

declare global {
  interface Window { polyforgeLauncher: Launcher }
}

const copy = WORKSTATION_COPY;
const $ = <T extends Element>(selector: string) => document.querySelector<T>(selector)!;
const connection = $<HTMLElement>('#connection');
const hostList = $<HTMLUListElement>('#hosts');
const hostsEmpty = $<HTMLElement>('#hosts-empty');
const add = $<HTMLDetailsElement>('#add');
const nativeSetup = $<HTMLButtonElement>('#native-setup');
const form = $<HTMLFormElement>('#add form');
const nameInput = $<HTMLInputElement>('#host-name');
const addressInput = $<HTMLInputElement>('#host-address');
const keyInput = $<HTMLInputElement>('#host-key');
const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
const status = $('#status');
// The quit's box (main/app-quit.ts): this page shows only it, until the app quits.
const quitView = window.location.search === QUIT_LAUNCHER_SEARCH;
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

function setBusy(value: boolean) {
  busy = value;
  for (const button of hostList.querySelectorAll<HTMLButtonElement>('button')) {
    button.disabled = busy || button.dataset.inert === 'true';
  }
  for (const control of [nameInput, addressInput, keyInput, submit, nativeSetup]) control.disabled = busy;
}

function showStatus(message: string, connecting = false) {
  status.textContent = message;
  status.classList.toggle('error', !connecting && !!message);
  setBusy(connecting);
}

function badge(row: LauncherWorkstation) {
  if (row.local) return '';
  return row.status === 'unchecked' ? '' : copy.settings.status[row.status];
}

/** An offline remote row's reason sentence, from why the probes and sign-ins already classified it. */
function offlineText(row: LauncherWorkstation) {
  const reason = row.offlineReason;
  if (!reason || row.local || row.legacy || row.status !== 'offline') return '';
  if (reason === 'unreachable') {
    let port = 443;
    try { port = Number(new URL(row.origin).port) || 443; } catch { /* the saved address is a full origin; keep 443 */ }
    return copy.offline.unreachable(port);
  }
  return copy.offline[reason];
}

/** This Mac's own row's button, by the row's phase: install while the host is absent, start while it is stopped. */
const localLabel = { absent: '安装', stopped: '启动', running: '打开' } as const;
/** A saved tailnet host this app cannot reach: the row names it and offers only its removal. */
const legacyMark = '旧版主机，需要迁移';
const legacyRemove = '删除此条目';

function renderHosts() {
  hostList.replaceChildren(...rows.map(row => {
    const item = document.createElement('li');
    const button = Object.assign(document.createElement('button'), { type: 'button', className: 'host', textContent: row.name });
    button.dataset.id = row.id;
    if (row.local) button.textContent = localLabel[row.localPhase ?? 'running'];
    const hint = Object.assign(document.createElement('span'), {
      className: 'host-hint', id: `host-hint-${row.id}`, textContent: row.local ? copy.menu.localHint : offlineText(row) || row.origin,
    });
    const described = [hint.id];
    item.append(button, hint);
    const text = badge(row);
    if (text) {
      const state = Object.assign(document.createElement('span'), { className: `badge ${row.status}`, id: `host-status-${row.id}`, textContent: text });
      described.push(state.id);
      if (offlineText(row)) {
        // An offline remote row: the badge column holds the mark with the reason's two ways in — open again, or the SSH side.
        const tools = Object.assign(document.createElement('span'), { className: 'legacy-tools' });
        const reconnect = Object.assign(document.createElement('button'), { type: 'button', className: 'host-remove', textContent: copy.offline.reconnect });
        reconnect.addEventListener('click', () => { void open(row); });
        const manageButton = Object.assign(document.createElement('button'), { type: 'button', className: 'host-remove', textContent: copy.offline.manage });
        manageButton.addEventListener('click', () => { void manageHost(row); });
        tools.append(state, reconnect, manageButton);
        item.append(tools);
      } else item.append(state);
    }
    if (row.legacy) {
      // A tailnet host: the row cannot be opened, so the name is inert and the badge column holds the mark with
      // the only thing this Mac can still do with the entry — remove it.
      button.dataset.inert = 'true';
      const tools = Object.assign(document.createElement('span'), { className: 'legacy-tools' });
      const mark = Object.assign(document.createElement('span'), { className: 'badge', id: `host-status-${row.id}`, textContent: legacyMark });
      const remove = Object.assign(document.createElement('button'), { type: 'button', className: 'host-remove', textContent: legacyRemove });
      remove.addEventListener('click', () => { void removeRow(row); });
      tools.append(mark, remove);
      described.push(mark.id);
      item.append(tools);
    } else if (row.local && row.localPhase !== 'running') {
      button.addEventListener('click', () => { void localAction(row); });
    } else {
      button.addEventListener('click', () => { void open(row); });
    }
    button.setAttribute('aria-describedby', described.join(' '));
    return item;
  }));
  hostsEmpty.hidden = rows.some(row => !row.local);
  setBusy(busy);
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
});
window.polyforgeLauncher.onStatus((message, waiting) => showStatus(message, waiting));

async function open(row: LauncherWorkstation) {
  if (busy) return;
  showStatus(copy.menu.opening(row.name), true);
  try {
    const result = await window.polyforgeLauncher.openWorkstation(row.id);
    showStatus(result.ok ? '' : result.message);
  } catch {
    showStatus(`无法打开${TERM.host}，请重试。`);
  }
}

/** The local row's 安装/启动: the menu bar item's own operations, so both places behave the same. */
async function localAction(row: LauncherWorkstation) {
  if (busy) return;
  const action = row.localPhase === 'absent' ? 'install' : 'start';
  showStatus(action === 'install' ? `正在安装${TERM.host}…` : `正在启动${TERM.host}…`, true);
  try {
    const result = await window.polyforgeLauncher.localAction(action);
    showStatus(result.ok ? '' : result.message);
  } catch {
    showStatus('无法操作本机主机，请重试。');
  }
}

/** An unreachable tailnet row's 「删除此条目」. */
async function removeRow(row: LauncherWorkstation) {
  if (busy) return;
  showStatus(`正在移除 ${row.name}…`, true);
  try {
    const result = await window.polyforgeLauncher.removeWorkstation(row.id);
    showStatus(result.ok ? '' : result.message);
  } catch {
    showStatus(`无法移除${TERM.host}，请重试。`);
  }
}

/** An offline remote row's 「管理（SSH）」: the native setup dialog over the host's saved SSH target, unfilled without one. */
async function manageHost(row: LauncherWorkstation) {
  if (busy) return;
  try {
    const initial = await window.polyforgeLauncher.manageWorkstation(row.id);
    const { openNativeSetup } = await import('./native-setup.tsx');
    await openNativeSetup(nativeSetup, initial ?? undefined);
  } catch {
    showStatus('无法打开原生主机管理，请重试。');
  }
}

function showConnection() {
  connection.hidden = false;
  showStatus('');
  void refreshHosts();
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
  // A host whose stop failed may still run: 「只停止、不删除」 then does not describe it.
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
  showStatus(copy.menu.opening(input.name.trim() || input.origin.trim()), true);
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
