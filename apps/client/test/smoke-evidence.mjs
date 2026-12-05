// The Electron and browser smokes' failure evidence (README「失败证据」): desktop-smoke.mjs, local-workstation-smoke.mjs,
// local-workstation-update-smoke.mjs, workstation-e2e.mjs. Each run empties <root>/evidence/<name>/ (root:
// CLIENT_SESSION_SCRATCH, else .cache; CLIENT_SMOKE_EVIDENCE names the directory itself) and writes nothing more unless
// the smoke fails; then it holds
//   failure.txt   the error and its stack
//   log.txt       the watched pages' console messages and page errors, and the Electron main process's stdout/stderr
//   <label>-N.png a screenshot of every watched page still open (Electron windows, browser pages)
//   index.json    the pages (url, screenshot, the host page's boot marker: test/boot-marker.mjs) and the files
// and the smoke prints `FAIL evidence: <dir>` on stderr.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readBoot } from './boot-marker.mjs';

const within = (promise, ms, fallback) => Promise.race([promise.catch(error => ({ error: String(error?.message ?? error) })),
  new Promise(done => setTimeout(() => done(fallback), ms).unref())]);

/** @param {string} name the smoke's name, the directory under evidence/ */
export function smokeEvidence(name, { root = process.env.CLIENT_SESSION_SCRATCH ?? '.cache' } = {}) {
  const dir = resolve(process.env.CLIENT_SMOKE_EVIDENCE ?? join(root, 'evidence', name));
  rmSync(dir, { recursive: true, force: true });
  const lines = [];
  /** @type {Map<any, string>} */
  const pages = new Map();
  const apps = new Set();
  const log = line => { lines.push(`${new Date().toISOString()} ${line}`); };

  function watchPage(page, label = 'page') {
    if (pages.has(page)) return page;
    pages.set(page, label);
    page.on('console', message => log(`[${label}] console ${message.type()}: ${message.text()}`));
    page.on('pageerror', error => log(`[${label}] pageerror: ${error?.stack ?? error}`));
    page.on('crash', () => log(`[${label}] crashed`));
    return page;
  }

  function watchApp(app) {
    apps.add(app);
    const child = app.process();
    for (const [stream, tag] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
      stream?.on('data', chunk => { for (const text of String(chunk).split('\n').filter(Boolean)) log(`[main ${tag}] ${text}`); });
    }
    child.once('exit', (code, signal) => log(`[main] exited ${code ?? signal}`));
    for (const window of app.windows()) watchPage(window, 'window');
    app.on('window', window => watchPage(window, 'window'));
    return app;
  }

  return {
    dir,
    log,
    watchPage,
    /** Playwright's `_electron` whose launch() watches every app it starts (main process output, every window). */
    electron(playwrightElectron) {
      return { launch: async options => watchApp(await playwrightElectron.launch(options)) };
    },
    /** Writes the evidence for `error` (plus any `pages` not watched) and returns the directory. */
    async fail(error, { pages: more = [] } = {}) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'failure.txt'), `${error?.stack ?? error}\n`);
      for (const app of apps) {
        try { for (const window of app.windows()) watchPage(window, 'window'); } catch { /* app gone */ }
      }
      for (const page of more) if (!pages.has(page)) pages.set(page, 'page');
      const counts = new Map();
      const shown = [];
      for (const [page, label] of pages) {
        if (page.isClosed?.()) continue;
        const n = (counts.get(label) ?? 0) + 1;
        counts.set(label, n);
        const file = `${label}-${n}.png`;
        let url;
        try { url = page.url(); } catch { url = undefined; }
        const shot = await within(page.screenshot({ path: join(dir, file), timeout: 5000 }).then(() => file), 7000, undefined);
        const boot = await within(readBoot(page), 3000, { error: 'timeout' });
        shown.push({ label: `${label}-${n}`, url, screenshot: typeof shot === 'string' ? shot : null, boot });
      }
      writeFileSync(join(dir, 'log.txt'), lines.length ? `${lines.join('\n')}\n` : '(nothing logged)\n');
      writeFileSync(join(dir, 'index.json'), `${JSON.stringify({ smoke: name, error: String(error?.message ?? error), pages: shown }, null, 2)}\n`);
      process.stderr.write(`FAIL evidence: ${dir}\n`);
      return dir;
    },
  };
}
