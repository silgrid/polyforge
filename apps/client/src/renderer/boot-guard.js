// The host page's boot guard (README「页面启动标记」): a classic script that runs before the bundle
// (scripts/vite-boot-guard.mjs puts it in <head> as assets/boot-guard-<hash>.js), so it sees the page fail even when the
// bundle never loads. Until boot-status.tsx reports the first screen rendered (window.__pfBoot.ready()):
//   - a script or stylesheet of the page that fails to load        → fatal 'asset-load'
//   - an uncaught error or an unhandled rejection                   → fatal 'boot-error'
// At any time, the error boundary around the page (boot-status.tsx) → fatal 'render'.
// Fatal sets, once (the first failure wins): <html data-pf-fatal="<code>" data-pf-boot="fatal">, a frozen
// window.__pfFatal = { code, message, at }, a 'pf-fatal' event on window, a console.error line
// `[pf-fatal] <code>: <message>` and the 「Polyforge 页面无法启动」 screen in place of #root.
// Ready sets <html data-pf-boot="ready">. A normal start never sets data-pf-fatal.
(() => {
  const root = document.documentElement;
  let ready = false;
  const text = value => {
    if (value instanceof Error) return value.message || value.name;
    try { return String(value); } catch { return 'unknown error'; }
  };

  function show(fatal) {
    const screen = document.createElement('main');
    screen.id = 'pf-fatal';
    screen.setAttribute('role', 'alert');
    // The page's stylesheet may be the thing that failed: the screen styles itself (CSSOM, allowed by the page's CSP).
    Object.assign(screen.style, { boxSizing: 'border-box', maxWidth: '36rem', margin: '15vh auto 0', padding: '0 24px',
      font: '14px/1.6 system-ui, -apple-system, "PingFang SC", "Noto Sans CJK SC", sans-serif', color: 'CanvasText' });
    const title = document.createElement('h1');
    title.textContent = 'Polyforge 页面无法启动';
    Object.assign(title.style, { fontSize: '18px', margin: '0 0 8px' });
    const detail = document.createElement('p');
    detail.textContent = fatal.message;
    Object.assign(detail.style, { margin: '0 0 8px', overflowWrap: 'anywhere' });
    const code = document.createElement('p');
    code.textContent = `错误代码：${fatal.code}。请重新加载；仍然出现时，把这段文字发给维护者。`;
    Object.assign(code.style, { margin: '0 0 16px', opacity: '0.7', fontSize: '12px' });
    const reload = document.createElement('button');
    reload.type = 'button';
    reload.textContent = '重新加载';
    reload.addEventListener('click', () => location.reload());
    screen.append(title, detail, code, reload);
    const app = document.getElementById('root');
    if (app) app.hidden = true;
    (document.body ?? root).append(screen);
  }

  function fatal(code, message) {
    if (root.dataset.pfFatal !== undefined) return;
    const detail = Object.freeze({ code: String(code), message: text(message).slice(0, 1000), at: new Date().toISOString() });
    Object.defineProperty(window, '__pfFatal', { value: detail, enumerable: true });
    root.dataset.pfFatal = detail.code;
    root.dataset.pfBoot = 'fatal';
    if (document.body) show(detail);
    else document.addEventListener('DOMContentLoaded', () => show(detail), { once: true });
    window.dispatchEvent(new CustomEvent('pf-fatal', { detail }));
    // One console line: a WebView's console log (Android logcat), a trace's console.log, the smokes' log.txt.
    console.error(`[pf-fatal] ${detail.code}: ${detail.message}`);
  }

  Object.defineProperty(window, '__pfBoot', { value: Object.freeze({
    ready() {
      if (ready) return;
      ready = true;
      if (root.dataset.pfFatal === undefined) root.dataset.pfBoot = 'ready';
    },
    fatal,
  }) });

  // Capture phase: a failed <script>/<link> load does not bubble, the window sees it only while capturing.
  window.addEventListener('error', event => {
    const target = event.target;
    if (target instanceof HTMLScriptElement || target instanceof HTMLLinkElement) {
      const stylesheet = target instanceof HTMLLinkElement && /(^|\s)(stylesheet|modulepreload)(\s|$)/.test(target.rel);
      if (!ready && (target instanceof HTMLScriptElement || stylesheet)) fatal('asset-load', `无法加载 ${target.src || target.href}`);
      return;
    }
    if (!ready && target === window) fatal('boot-error', event.error ?? event.message);
  }, true);
  window.addEventListener('unhandledrejection', event => {
    if (!ready) fatal('boot-error', event.reason);
  });
})();
