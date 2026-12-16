import { version } from '../../package.json';
import type { Root } from 'react-dom/client';
import { TERM, WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { copyText, createAction } from '@polyforge/ui/kit/browser';
import { QUIT_LAUNCHER_SEARCH } from './bridge.ts';
import type { Launcher, LauncherWorkstation, LocalOpView, QuitView } from './bridge.ts';
import type { WorkstationFailure } from '../shared/client-app-bridge.ts';
import { launcherHosts } from './manual-host.ts';

declare global {
  interface Window { polyforgeLauncher: Launcher }
}

const copy = WORKSTATION_COPY;
const actions = createAction();
const $ = <T extends Element>(selector: string) => document.querySelector<T>(selector)!;
const connection = $<HTMLElement>('#connection');
const hostList = $<HTMLUListElement>('#hosts');
const hostsEmpty = $<HTMLElement>('#hosts-empty');
const add = $<HTMLDetailsElement>('#add');
const nativeSetup = $<HTMLButtonElement>('#native-setup');
const status = $('#status');
const importOffer = $<HTMLElement>('#import-offer');
const importText = $<HTMLElement>('#import-offer-text');
const importStatus = $<HTMLElement>('#import-offer-status');
const importRun = $<HTMLButtonElement>('#import-run');
const importSkip = $<HTMLButtonElement>('#import-skip');
const feedback = $<HTMLElement>('#action-feedback');
// The quit's box (main/app-quit.ts): this page shows only it, until the app quits.
const quitView = window.location.search === QUIT_LAUNCHER_SEARCH;
let rows: LauncherWorkstation[] = [];
let busy = false;
// The local row's operation (LOCAL_OP): the step line while it runs, its end states under the row's button.
let localOp: LocalOpView | null = null;
let opTicker: number | undefined;
let openMenu: string | undefined;

$('#version').textContent = `Polyforge v${version}`;
$('#connection-title').textContent = copy.launcher.heading;
$('#hosts-title').textContent = copy.launcher.saved;
hostsEmpty.textContent = copy.launcher.empty;
nativeSetup.textContent = copy.manual.sshEntryMain;
nativeSetup.dataset.actionKey = 'native-setup';
$('#add-title').textContent = copy.manual.advancedEntry;
importText.textContent = copy.importHosts.prompt;
importRun.textContent = copy.importHosts.import;
importSkip.textContent = copy.importHosts.skip;
importRun.dataset.actionKey = 'import';
// The window shows only after this page has loaded, so the first frame already has the theme.
const showTheme = (dark: boolean) => { document.documentElement.dataset.theme = dark ? 'dark' : 'light'; };
showTheme(window.polyforgeLauncher.dark);
window.polyforgeLauncher.onTheme(showTheme);

/** Whether a local host operation owns the row's button (an interrupted record waits for resume/clean instead). */
function localOpBusy() {
  return localOp !== null && localOp.done === undefined && !localOp.interrupted;
}

/** Applies the action store's busy state and slow sentence to every action button and the feedback line. */
function updateButtons() {
  const snapshot = actions.getSnapshot();
  for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-action-key]')) {
    const mine = snapshot.busy && snapshot.active === button.dataset.actionKey;
    button.disabled = busy || button.dataset.baseDisabled === 'true' || button.dataset.inert === 'true' ||
      (button.dataset.local === 'true' && localOpBusy()) || snapshot.busy;
    if (mine) { button.dataset.busy = 'true'; button.setAttribute('aria-busy', 'true'); }
    else { delete button.dataset.busy; button.removeAttribute('aria-busy'); }
  }
  importRun.disabled = busy || snapshot.busy;
  importSkip.disabled = busy || snapshot.busy;
  feedback.textContent = snapshot.slow;
  feedback.hidden = !snapshot.slow;
  for (const node of document.querySelectorAll<HTMLElement>('[data-action-feedback]')) {
    const key = node.dataset.actionFeedback;
    node.textContent = snapshot.slow && snapshot.active === key ? snapshot.slow : '';
  }
}
actions.subscribe(updateButtons);

function setBusy(value: boolean) {
  busy = value;
  updateButtons();
}

function showStatus(message: string, connecting = false) {
  status.textContent = message;
  status.classList.toggle('error', !connecting && !!message);
  setBusy(connecting);
}

/** A saved remote row's badge: an offline reason distinguishes the certificate, key and version failures. */
function badge(row: LauncherWorkstation) {
  if (row.local) return '';
  if (row.status === 'offline') {
    return (row.offlineReason && copy.offline.badge[row.offlineReason as keyof typeof copy.offline.badge]) || copy.menu.offline;
  }
  return row.status === 'host-mismatch' ? copy.offline.badge['host-mismatch'] : '';
}

/** An offline/blocked remote row's reason sentence, from why the probes and sign-ins already classified it. */
function offlineText(row: LauncherWorkstation) {
  if (row.local || row.legacy) return '';
  if (row.status === 'host-mismatch') return copy.offline['host-mismatch'];
  if (row.status !== 'offline' && row.offlineReason !== 'https-required') return '';
  const reason = row.offlineReason;
  if (!reason) return '';
  if (reason === 'unreachable') {
    let port = 443;
    try { port = Number(new URL(row.origin).port) || 443; } catch { /* a saved address is a full origin; keep 443 */ }
    return copy.offline.unreachable(port);
  }
  return copy.offline[reason];
}

type Repair = { id: string; label: string; run(trigger: HTMLButtonElement): Promise<void> };

/** The repair buttons an offline row offers for its reason (or a plain offline row's reconnect/manage); 检查 leads. */
function repairsFor(row: LauncherWorkstation): Repair[] {
  const reason = row.offlineReason;
  const check: Repair = { id: 'check', label: copy.offline.check, run: async trigger => { await checkHost(row, trigger); } };
  const reconnect: Repair = { id: 'reconnect', label: copy.offline.reconnect, run: async () => { await open(row); } };
  const manage: Repair = { id: 'manage', label: copy.offline.manage, run: async trigger => { await manageHost(row, trigger); } };
  const repin: Repair = { id: 'repin', label: copy.offline.repin, run: async trigger => { await repinRow(row, trigger); } };
  const edit: Repair = { id: 'edit', label: copy.offline.edit, run: async () => { openEditDialog(row); } };
  if (!reason) {
    if (row.status === 'host-mismatch') return [check, edit, repin];
    return [check, reconnect, manage];
  }
  if (reason === 'unreachable') return [check, reconnect, manage];
  if (reason === 'cert-untrusted' || reason === 'cert-mismatch') return [check, repin, reconnect];
  if (reason === 'auth-expired') return [check, { id: 'repin', label: copy.offline.updateKey, run: repin.run }, manage];
  if (reason === 'incompatible') return [check, manage];
  if (reason === 'https-required') return [check, edit];
  return [check, reconnect, manage];
}

/** This Mac's own row's button, by the row's phase: install while the host is absent, start while it is stopped. */
const localLabel = { absent: '安装', stopped: '启动', running: '打开' } as const;
/** A saved tailnet host this app cannot reach: the row names it and offers only its removal. */
const legacyMark = '旧版主机，需要迁移';
const legacyRemove = '删除此条目';

/** The time the operation has taken so far, from its start; the ticker walks it once a second. */
function elapsedSince(iso: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
}

/** The download's byte counts as the row shows them. */
const size = (n: number) => n >= 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : n >= 1_024 ? `${(n / 1_024).toFixed(1)} KB` : `${n} B`;

/** The local row's progress line: the download or step in Chinese while the operation runs, one sentence for each end state. */
function localOpText(): string {
  const view = localOp!;
  const text = copy.launcher.localOp;
  if (!view.done) {
    if (view.download) {
      const { received, total } = view.download;
      return text.download(size(received), total !== undefined ? size(total) : undefined);
    }
    const steps = WORKSTATION_COPY.install.step;
    const step = view.step ? steps[view.step as keyof typeof steps] ?? view.step : text.starting;
    const running = text.running(step, elapsedSince(view.startedAt));
    return view.version && view.kind !== 'uninstall' ? `${text.installing(view.version)}，${running}` : running;
  }
  if (view.done === 'committed') return text.committed;
  if (view.done === 'rolled-back') return text.rolledBack;
  const reason = view.code ? text.fail[view.code as keyof typeof text.fail] ?? view.code : text.unknownFail;
  return text.failed(reason);
}

/** The local row's own progress area: the step line while the operation runs, its reason and 重试 when it failed. */
function renderLocalOp(row: LauncherWorkstation, described: string[]) {
  const op = document.createElement('div');
  op.className = 'local-op';
  const line = Object.assign(document.createElement('span'), { className: 'local-op-line', id: 'local-op-line', textContent: localOpText() });
  op.append(line);
  if (localOp!.done === 'failed') {
    const retry = Object.assign(document.createElement('button'), { type: 'button', className: 'local-op-retry', textContent: copy.launcher.localOp.retry });
    retry.dataset.actionKey = 'local:install';
    retry.addEventListener('click', () => { void localAction(row, 'install'); });
    op.append(retry);
  }
  described.push(line.id);
  const area = document.createDocumentFragment();
  area.append(op);
  // A failed or rolled-back operation shows its log excerpt too: the engine's own verdict and the tail, like the
  // remote dialog.
  if (localOp!.log) {
    const block = document.createElement('div');
    block.className = 'local-op-log';
    block.append(Object.assign(document.createElement('span'), { textContent: copy.launcher.localOp.logTitle }));
    block.append(Object.assign(document.createElement('pre'), { textContent: localOp!.log }));
    area.append(block);
  }
  return area;
}

/** The dead-owner host-op record: resume when it can, clean always; a stuck record says why it cannot resume. */
function renderInterrupted(interrupted: NonNullable<LocalOpView['interrupted']>, described: string[]) {
  const box = document.createElement('div');
  box.className = 'local-interrupted';
  const title = Object.assign(document.createElement('strong'), { textContent: copy.localHost.interruptedTitle });
  const meta = Object.assign(document.createElement('span'), { className: 'local-interrupted-meta',
    textContent: `${copy.busy.kind[interrupted.kind]}${interrupted.to ?? interrupted.from ? ` ${interrupted.to ?? interrupted.from}` : ''} · ${WORKSTATION_COPY.install.step[interrupted.step as keyof typeof WORKSTATION_COPY.install.step] ?? interrupted.step} · ${interrupted.startedAt}` });
  box.append(title, meta);
  if (!interrupted.resumable) box.append(Object.assign(document.createElement('span'), { className: 'hint', textContent: copy.localHost.cannotResumeHint }));
  const tools = Object.assign(document.createElement('span'), { className: 'local-op-actions' });
  if (interrupted.resumable) {
    const resume = Object.assign(document.createElement('button'), { type: 'button', className: 'local-op-retry', textContent: copy.localHost.resume });
    resume.dataset.actionKey = 'local:resume';
    resume.addEventListener('click', () => { void localAction(rows.find(row => row.local)!, 'resume'); });
    tools.append(resume);
  }
  const clean = Object.assign(document.createElement('button'), { type: 'button', className: 'local-op-retry', textContent: copy.localHost.clean });
  clean.dataset.actionKey = 'local:clean';
  clean.addEventListener('click', () => { void localAction(rows.find(row => row.local)!, 'clean'); });
  tools.append(clean, Object.assign(document.createElement('span'), { className: 'action-feedback', role: 'status' }));
  (tools.lastElementChild as HTMLElement).dataset.actionFeedback = 'local:clean';
  box.append(tools);
  described.push();
  return box;
}

function renderHosts() {
  hostList.replaceChildren(...rows.map(row => {
    const item = document.createElement('li');
    const button = Object.assign(document.createElement('button'), { type: 'button', className: 'host', textContent: row.name });
    button.dataset.id = row.id;
    if (row.local) {
      button.dataset.local = 'true';
      button.textContent = localLabel[row.localPhase ?? 'running'];
      const localKind = row.localPhase === 'absent' ? 'install' : 'start';
      button.dataset.actionKey = `local:${localKind}`;
    } else {
      button.dataset.actionKey = `open:${row.id}`;
    }
    const hint = Object.assign(document.createElement('span'), {
      className: 'host-hint', id: `host-hint-${row.id}`, textContent: row.local ? copy.menu.localHint : offlineText(row) || row.origin,
    });
    const described = [hint.id];
    item.append(button, hint);
    const text = badge(row);
    const reasonText = offlineText(row);
    if (text || reasonText) {
      const state = Object.assign(document.createElement('span'), { className: `badge ${row.status}`, id: `host-status-${row.id}`, textContent: text });
      described.push(state.id);
      if (reasonText) {
        const tools = Object.assign(document.createElement('span'), { className: 'legacy-tools host-tools' });
        if (text) tools.append(state);
        for (const repair of repairsFor(row)) {
          const actionButton = Object.assign(document.createElement('button'), { type: 'button', className: 'host-remove', textContent: repair.label });
          if (repair.id !== 'edit') {
            actionButton.dataset.actionKey = repair.id === 'reconnect' ? `open:${row.id}`
              : `${repair.id}:${row.id}`;
          }
          actionButton.addEventListener('click', event => {
            event.stopPropagation();
            void repair.run(actionButton);
          });
          tools.append(actionButton);
        }
        item.append(tools);
      } else if (text) item.append(state);
    }
    if (row.local && localOp) {
      if (localOp.interrupted) item.append(renderInterrupted(localOp.interrupted, described));
      else item.append(renderLocalOp(row, described));
    }
    if (row.legacy) {
      // A tailnet host: the row cannot be opened, so the name is inert and the badge column holds the mark with
      // the only thing this Mac can still do with the entry — remove it.
      button.dataset.inert = 'true';
      const tools = Object.assign(document.createElement('span'), { className: 'legacy-tools' });
      const mark = Object.assign(document.createElement('span'), { className: 'badge', id: `host-status-${row.id}`, textContent: legacyMark });
      const remove = Object.assign(document.createElement('button'), { type: 'button', className: 'host-remove', textContent: legacyRemove });
      remove.dataset.actionKey = `remove:${row.id}`;
      remove.addEventListener('click', () => { void removeRow(row); });
      tools.append(mark, remove);
      described.push(mark.id);
      item.append(tools);
    } else {
      // Every saved remote row gets the 「⋯」 menu; the local row has none.
      if (!row.local) {
        const more = Object.assign(document.createElement('button'), { type: 'button', className: 'host-more', textContent: '⋯' });
        more.setAttribute('aria-label', copy.rowMenu.more(row.name));
        more.setAttribute('aria-haspopup', 'menu');
        more.setAttribute('aria-expanded', openMenu === row.id ? 'true' : 'false');
        more.addEventListener('click', event => {
          event.stopPropagation();
          openMenu = openMenu === row.id ? undefined : row.id;
          renderHosts();
        });
        item.append(more);
        if (openMenu === row.id) {
          const menu = Object.assign(document.createElement('div'), { className: 'host-menu' });
          menu.setAttribute('role', 'menu');
          menu.setAttribute('aria-label', copy.rowMenu.more(row.name));
          const entries: { id: string; label: string; run(trigger: HTMLButtonElement): Promise<void> | void }[] = [
            { id: 'check', label: copy.offline.check, run: trigger => checkHost(row, trigger) },
            { id: 'edit', label: copy.rowMenu.edit, run: () => { openEditDialog(row); } },
            { id: 'repin', label: copy.rowMenu.repin, run: trigger => repinRow(row, trigger) },
            { id: 'manage', label: copy.rowMenu.manage, run: trigger => manageHost(row, trigger) },
            { id: 'remove', label: copy.rowMenu.remove, run: () => removeRow(row) },
          ];
          for (const entry of entries) {
            const choice = Object.assign(document.createElement('button'), { type: 'button', className: 'host-menu-item', textContent: entry.label });
            choice.setAttribute('role', 'menuitem');
            choice.dataset.actionKey = `${entry.id}:${row.id}`;
            choice.addEventListener('click', event => {
              event.stopPropagation();
              openMenu = undefined;
              renderHosts();
              void entry.run(more);
            });
            menu.append(choice);
          }
          item.append(menu);
        }
      }
      if (row.local && row.localPhase !== 'running') {
        button.addEventListener('click', () => { void localAction(row); });
      } else {
        button.addEventListener('click', () => { void open(row); });
      }
    }
    button.setAttribute('aria-describedby', described.filter(Boolean).join(' '));
    return item;
  }));
  hostsEmpty.hidden = rows.some(row => !row.local);
  updateButtons();
}

async function refreshImportOffer() {
  try {
    const offer = await window.polyforgeLauncher.importOffer();
    importOffer.hidden = !offer.available;
    if (offer.available) { importStatus.textContent = ''; importRun.textContent = copy.importHosts.import; }
  } catch { importOffer.hidden = true; }
}
document.addEventListener('click', event => {
  if (openMenu === undefined) return;
  const target = event.target as Element | null;
  if (target?.closest('.host-menu, .host-more')) return;
  openMenu = undefined;
  renderHosts();
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || openMenu === undefined) return;
  openMenu = undefined;
  renderHosts();
});

async function refreshHosts() {
  try {
    rows = await window.polyforgeLauncher.workstations();
    renderHosts();
  } catch { showStatus('无法读取已保存的主机。'); }
}

importRun.addEventListener('click', async () => {
  if (busy || actions.getSnapshot().busy) return;
  importStatus.textContent = '';
  await actions.run(async () => {
    try {
      const result = await window.polyforgeLauncher.importRun();
      if (!result.ok) { importStatus.textContent = copy.importHosts.failed(result.message); return; }
      importOffer.hidden = true;
      await refreshHosts();
      showStatus(result.notice ?? copy.importHosts.done(result.hosts));
    } catch (error) {
      importStatus.textContent = copy.importHosts.failed(error instanceof Error ? error.message : '');
    }
  }, { key: 'import', slow: copy.importHosts.pending });
});
importSkip.addEventListener('click', async () => {
  if (busy) return;
  try { await window.polyforgeLauncher.importSkip(); importOffer.hidden = true; }
  catch (error) { importStatus.textContent = copy.importHosts.failed(error instanceof Error ? error.message : ''); }
});

// The main process sends the list whenever it changes and each time it shows this page again.
window.polyforgeLauncher.onWorkstations(next => {
  rows = next;
  renderHosts();
});
window.polyforgeLauncher.onStatus((message, waiting) => showStatus(message, waiting));
window.polyforgeLauncher.onLocalOp(view => {
  localOp = view;
  // The elapsed time walks once a second while the operation runs; nothing of it ticks after it ends.
  if (view && !view.done && !view.interrupted) {
    if (opTicker === undefined) opTicker = window.setInterval(() => {
      const line = document.getElementById('local-op-line');
      if (line) line.textContent = localOpText();
    }, 1000);
  } else if (opTicker !== undefined) { window.clearInterval(opTicker); opTicker = undefined; }
  renderHosts();
});

/** Runs one row action through the shared action store: immediate busy, slow text after 300ms, one at a time. */
async function runAction(key: string, slow: string | undefined, work: () => Promise<void> | void) {
  // Another action owns the page: leave its status/error alone and do not start a second one.
  if (actions.getSnapshot().busy) return;
  showStatus('');
  await actions.run(async () => {
    try { await work(); }
    catch (error) {
      showStatus(error instanceof Error ? error.message : WORKSTATION_COPY.manage.failed);
    }
  }, { key, ...(slow !== undefined && { slow }) });
}

async function open(row: LauncherWorkstation) {
  await runAction(`open:${row.id}`, copy.menu.opening(row.name), async () => {
    try {
      const result = await window.polyforgeLauncher.openWorkstation(row.id);
      showStatus(result.ok ? '' : result.message);
    } catch {
      showStatus(`无法打开${TERM.host}，请重试。`);
    }
  });
}

/** The local row's 安装/启动/续跑/清理: the menu bar item's own operations, so both places behave the same. */
async function localAction(row: LauncherWorkstation, action: 'install' | 'start' | 'resume' | 'clean' = row.localPhase === 'absent' ? 'install' : 'start') {
  const slow = action === 'install' ? copy.launcher.installing : action === 'start' ? copy.launcher.starting
    : action === 'resume' ? copy.localHost.pendingResume : copy.localHost.pendingClean;
  await runAction(`local:${action}`, slow, async () => {
    try {
      const result = await window.polyforgeLauncher.localAction(action);
      showStatus(result.ok ? (action === 'clean' ? copy.localHost.cleanDone : '') : result.message);
    } catch {
      showStatus('无法操作本机主机，请重试。');
    }
  });
}

/** A saved row's 「检查」: the status/start window over its saved SSH target; 启动 就绪后重新探测所有行. */
async function checkHost(row: LauncherWorkstation, trigger: HTMLButtonElement) {
  await runAction(`check:${row.id}`, copy.hostCheck.checking, async () => {
    try {
      const { openNativeCheck } = await import('./native-check.tsx');
      await openNativeCheck(trigger, row);
    } catch {
      showStatus(copy.hostCheck.openFailed);
    }
  });
}

/** A saved row's 「移除」: the main process asks first, then removes the record, key and target. */
async function removeRow(row: LauncherWorkstation) {
  await runAction(`remove:${row.id}`, row.legacy ? undefined : copy.launcher.removing(row.name), async () => {
    try {
      const result = await window.polyforgeLauncher.removeWorkstation(row.id);
      showStatus(result.ok ? '' : result.message);
    } catch {
      showStatus(`无法移除${TERM.host}，请重试。`);
    }
  });
}

/** A saved row's 「管理（SSH）」: the manage window over the host's saved SSH target, unfilled without one. */
async function manageHost(row: LauncherWorkstation, trigger: HTMLButtonElement) {
  await runAction(`manage:${row.id}`, copy.launcher.managing, async () => {
    try {
      const initial = await window.polyforgeLauncher.manageWorkstation(row.id);
      const { openNativeManage } = await import('./native-manage.tsx');
      await openNativeManage(trigger, row.name, initial ?? undefined, row.id);
    } catch {
      showStatus('无法打开原生主机管理，请重试。');
    }
  });
}

/** A saved row's 「重新钉证书并更新主机密钥（SSH）」: open the wizard with its saved target and saved id. */
async function repinRow(row: LauncherWorkstation, trigger: HTMLButtonElement) {
  await runAction(`repin:${row.id}`, copy.rowMenu.pendingRepin, async () => {
    try {
      const target = await window.polyforgeLauncher.manageWorkstation(row.id);
      const { openNativeSetup } = await import('./native-setup.tsx');
      await openNativeSetup(trigger, { ...(target ?? {}), savedId: row.id, repin: true });
    } catch {
      showStatus('无法打开原生主机安装，请重试。');
    }
  });
}

/** A read-only command block with its own copy control (the launcher DOM twin of CommandBlock). */
function commandBlock(label: string, text: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'row-edit-fix';
  const pre = Object.assign(document.createElement('pre'), { className: 'row-edit-command' });
  pre.setAttribute('aria-label', label);
  pre.tabIndex = 0;
  pre.append(Object.assign(document.createElement('code'), { textContent: text }));
  const tools = document.createElement('div');
  tools.className = 'row-edit-copy';
  const status = Object.assign(document.createElement('span'), { className: 'row-edit-hint', role: 'status' });
  const button = Object.assign(document.createElement('button'), { type: 'button', className: 'button', textContent: copy.check.copyFix });
  button.addEventListener('click', () => {
    void copyText(text).then(() => { status.textContent = copy.wizard.copied; }, () => { status.textContent = copy.dialog.copyFailed; });
  });
  tools.append(button, status);
  wrap.append(pre, tools);
  return wrap;
}

/** The row's name/address editor: both fields validate in the main process and a refusal stays beside them.
 * A self-signed certificate the address fails on is shown with its fingerprint and verify commands before retrying. */
function openEditDialog(row: LauncherWorkstation) {
  const backdrop = Object.assign(document.createElement('div'), { className: 'row-edit-backdrop' });
  const dialog = Object.assign(document.createElement('form'), { className: 'row-edit-dialog' });
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', copy.rowMenu.edit);
  const nameLabel = Object.assign(document.createElement('label'), { textContent: copy.dialog.name, htmlFor: 'row-edit-name' });
  const nameField = Object.assign(document.createElement('input'), { id: 'row-edit-name', value: row.name });
  const originLabel = Object.assign(document.createElement('label'), { textContent: copy.dialog.address, htmlFor: 'row-edit-origin' });
  const originField = Object.assign(document.createElement('input'), { id: 'row-edit-origin', value: row.origin });
  const error = Object.assign(document.createElement('p'), { className: 'row-edit-error', role: 'alert' });
  // The same certificate check as WorkstationDialog, with the manual copy and the two openssl verify commands.
  const certBox = Object.assign(document.createElement('section'), { className: 'row-edit-cert' });
  certBox.hidden = true;
  const certTitle = document.createElement('h3');
  const certPrint = Object.assign(document.createElement('p'), { className: 'row-edit-note' });
  const certVerify = Object.assign(document.createElement('p'), { className: 'row-edit-note', textContent: copy.manual.certVerifyHint });
  const certChecked = Object.assign(document.createElement('input'), { type: 'checkbox' });
  const certCheck = Object.assign(document.createElement('label'), { className: 'row-edit-check' });
  certCheck.append(certChecked, document.createTextNode(copy.manual.certVerified));
  const certRetryHint = Object.assign(document.createElement('p'), { className: 'row-edit-hint', id: 'row-edit-cert-hint', textContent: copy.manual.certRetryHint });
  certBox.append(certTitle, certPrint, certVerify,
    commandBlock(copy.manual.certCommandLabelRoot, copy.manual.certCommandRoot),
    commandBlock(copy.manual.certCommandLabelOrdinary, copy.manual.certCommandOrdinary),
    certCheck, certRetryHint);
  const actionsRow = document.createElement('div');
  actionsRow.className = 'row-edit-actions';
  const cancel = Object.assign(document.createElement('button'), { type: 'button', className: 'button', textContent: copy.dialog.cancel });
  const save: HTMLButtonElement = Object.assign(document.createElement('button'),
    { type: 'submit', className: 'button primary', textContent: copy.rowMenu.save });
  const key = `edit:${row.id}`;
  save.dataset.actionKey = key;
  let certificate: WorkstationFailure['certificate'];
  let verified = false;
  const sync = () => {
    const needsVerify = Boolean(certificate) && !verified;
    save.textContent = certificate && verified ? copy.manual.certRetry : copy.rowMenu.save;
    if (needsVerify) save.dataset.baseDisabled = 'true'; else delete save.dataset.baseDisabled;
    if (needsVerify) save.setAttribute('aria-describedby', certRetryHint.id); else save.removeAttribute('aria-describedby');
    certRetryHint.hidden = !needsVerify;
    updateButtons();
  };
  const showCertificate = (next: WorkstationFailure['certificate'], origin: string) => {
    certificate = next;
    verified = false;
    certChecked.checked = false;
    if (next) {
      const host = origin.replace(/^https?:\/\//, '');
      const title = copy.manual.certTitle(host);
      certTitle.textContent = title;
      certBox.setAttribute('aria-label', title);
      certPrint.replaceChildren(`${copy.manual.certFingerprint} `,
        Object.assign(document.createElement('code'), { textContent: next.fingerprint256 }));
      if (next.validTo) certPrint.append(` · ${copy.manual.certExpiry(next.validTo)}`);
      certBox.hidden = false;
    } else {
      certBox.hidden = true;
    }
    sync();
  };
  certChecked.addEventListener('change', () => { verified = certChecked.checked; sync(); });
  originField.addEventListener('input', () => { if (certificate) showCertificate(undefined, originField.value); });
  const close = () => { document.removeEventListener('keydown', onKey); backdrop.remove(); };
  const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  cancel.addEventListener('click', close);
  dialog.addEventListener('submit', event => {
    event.preventDefault();
    if (actions.getSnapshot().busy || (certificate && !verified)) return;
    error.textContent = '';
    const origin = originField.value;
    void runAction(key, copy.dialog.saving, async () => {
      try {
        const change = { name: nameField.value, origin, ...(certificate && verified ? { cert: certificate.pem } : {}) };
        const result = await window.polyforgeLauncher.editWorkstation(row.id, change);
        if (!result.ok) {
          if (result.code === 'tls' && result.certificate) showCertificate(result.certificate, origin);
          else { showCertificate(undefined, origin); error.textContent = result.message; }
          return;
        }
        close();
        await refreshHosts();
      } catch {
        error.textContent = `无法保存${TERM.host}，请重试。`;
      }
    });
  });
  actionsRow.append(cancel, save);
  dialog.append(nameLabel, nameField, originLabel, originField, certBox, error, actionsRow);
  backdrop.append(dialog);
  document.body.append(backdrop);
  sync();
  nameField.focus();
}

function showConnection() {
  connection.hidden = false;
  showStatus('');
  void refreshHosts();
  void refreshImportOffer();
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
async function openLauncherWizard() {
  await runAction('native-setup', copy.dialog.pending, async () => {
    try {
      const { openNativeSetup } = await import('./native-setup.tsx');
      await openNativeSetup(nativeSetup);
    } catch {
      showStatus('无法打开原生主机安装，请重试。');
    }
  });
}
nativeSetup.addEventListener('click', () => { void openLauncherWizard(); });

// 「手动添加（高级）」: collapsed until opened; the shared WorkstationDialog mounts on first expand and unmounts on close.
let manualRoot: Root | undefined;
function unmountManual() {
  const root = manualRoot;
  manualRoot = undefined;
  root?.unmount();
  $('#manual-add-host').replaceChildren();
}
function closeManual() {
  unmountManual();
  add.open = false;
}
async function mountManual() {
  if (manualRoot) return;
  try {
    const [{ createRoot }, { createElement }, { WorkstationDialog }] = await Promise.all([
      import('react-dom/client'), import('react'), import('../renderer/settings/WorkstationDialog.tsx'),
    ]);
    if (!add.open || manualRoot) return;
    manualRoot = createRoot($('#manual-add-host'));
    manualRoot.render(createElement(WorkstationDialog, {
      hosts: launcherHosts(() => rows),
      title: copy.manual.formTitle,
      onClose: closeManual,
      onSsh: () => { closeManual(); void openLauncherWizard(); },
      onAdded: () => { closeManual(); void refreshHosts(); },
    }));
  } catch {
    showStatus('无法打开手动添加，请重试。');
  }
}
add.addEventListener('toggle', () => {
  if (add.open) void mountManual();
  else unmountManual();
});
