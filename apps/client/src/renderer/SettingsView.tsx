import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { lazyView, loadCopy, LoadState } from './lazy-view.tsx';
import { usePhone } from './mobile-shell.ts';
// The navigation's pages are loaded with the dialog (LazySettings); their stylesheets stay here (scripts/vite-lazy-styles.mjs).
import './lazy-styles.ts?of=./settings/nav.tsx';
import type { SettingsNavPage } from './settings/nav.tsx';
import { settingsPath } from './settings/terms.ts';
import type { SettingsPage, SettingsPlace, SettingsTarget, SettingsViewProps } from './settings/types.ts';
import { Button, FrameTitle, Icon, PageNotices, ReadState } from './settings/ui.tsx';
import { useResolvedTheme } from './ui/theme.ts';
import './settings-view.css';

export type * from './settings/types.ts';
export { useWorkstationSettings } from './settings/workstation-settings-client.ts';

/** A place as a key: the dialog opens again at a new one. */
const placeKey = (place?: SettingsPlace) => place ? JSON.stringify(place) : '';
/** A label after Chinese text: a space before one that starts with a Latin letter. */
const pageLabel = (label: string) => /^[A-Za-z]/.test(label) ? `${label} 设置` : `${label}设置`;

/** Keep this component mounted; set open to false in onClose. See SettingsViewProps for data ownership. */
export function SettingsView(props: SettingsViewProps) {
  return props.open ? <LazySettings key={placeKey(props.place)} props={props} /> : null;
}

/**
 * The navigation and its pages (settings/nav.tsx) are a chunk of their own, fetched when 设置 first opens (lazy-view.tsx);
 * until then SettingsFrame stands in.
 */
type Nav = typeof import('./settings/nav.tsx');
const LazySettings = lazyView(() => import('./settings/nav.tsx').then(nav => ({ props }: { props: SettingsViewProps }) =>
  <SettingsDialog nav={nav} props={props} />), ({ props }, failed) => <SettingsFrame props={props} failed={failed} />);

/**
 * 设置 while its pages load, or once they failed to: the dialog's frame, its place, size and head as SettingsDialog has
 * them on its first level (× or ←, Esc and the phone's back close it), the load state where the pages would be.
 */
function SettingsFrame({ props, failed }: { props: SettingsViewProps; failed: boolean }) {
  const { onClose } = props;
  const shownTheme = useResolvedTheme(props.preferences?.theme);
  const phone = usePhone();
  const dialog = useRef<HTMLDialogElement>(null);
  const closing = useRef(false);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    // The opener gets the focus back before SettingsDialog, which takes the frame's place, notes it as its own.
    const opener = document.activeElement;
    element.showModal();
    element.querySelector<HTMLElement>('[data-settings-focus]')?.focus({ preventScroll: true });
    return () => {
      closing.current = true;
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return <dialog className="pf-settings" data-theme={shownTheme} data-phone={phone || undefined} ref={dialog}
    aria-label={loadCopy.name('设置', failed)} onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}
    onCancel={event => { if (event.target !== event.currentTarget || !event.cancelable) return; event.preventDefault(); onClose(); }}
    onClose={event => { if (event.target === event.currentTarget && !closing.current) onClose(); }}>
    {phone ? <header className="pf-settings-head">
      <Button icon={<Icon name="back" />} kind="icon" aria-label="关闭设置" onClick={onClose} />
      <div className="pf-settings-head-title"><h2 tabIndex={-1} data-settings-focus>设置</h2></div>
    </header> : <header className="pf-settings-head">
      <h2 tabIndex={-1} data-settings-focus><Icon name="settings" />设置</h2>
      <Button icon={<Icon name="close" />} kind="icon" size="small" aria-label="关闭设置" onClick={onClose} />
    </header>}
    <div className="pf-settings-layout"><div className="pf-settings-content"><LoadState what="设置" failed={failed} /></div></div>
  </dialog>;
}

/**
 * The page shown and where on it; `visits` counts, per mount, the navigations naming a place on it: each mounts that
 * page afresh at its place. `list`: a phone shows its first level, the list of pages (opened at no page, or back from
 * one); `page` is then the page it came back from.
 */
type At = { page: SettingsPage; target: SettingsTarget; visits: Readonly<Record<string, number>>; list: boolean };

/**
 * The dialog: its title and ×, the grouped navigation on the left (settings/nav.tsx), the page on the right with one
 * notice place atop it. Every change saves where it is made (its row's ✓), so there is no footer and no 「完成」:
 * × and Esc close it (owner Q10).
 *
 * On a phone (mobile-shell.ts usePhone) the same navigation is two levels on the whole screen (dev.30 M-SETTINGS):
 * the first lists the groups' pages, the second is one page under ← and its title with its path (设置 › 界面). ←, Esc
 * and the phone's back go up one level, from the list they close 设置. Opened at a page, it shows that page.
 */
function SettingsDialog({ nav, props }: { nav: Nav; props: SettingsViewProps }) {
  const { landingPage, settingsPageOf, visibleNav } = nav;
  const { onClose, onNavigate, workstation } = props;
  // The page's own root carries the theme in App; a fixture without App gets it from here.
  const shownTheme = useResolvedTheme(props.preferences?.theme);
  const phone = usePhone();
  const groups = visibleNav(props);
  // The page asked for stays asked for: one listed only once a read answers (AIHub › 用户 for an admin) shows then;
  // until it is listed, landingPage gives the page standing in for it.
  const [at, setAt] = useState<At>(() => {
    const { page: asked, ...target } = props.place ?? {};
    // A remembered page the navigation no longer has (App passes the client state's) opens the first page.
    const page = asked === undefined ? undefined : settingsPageOf(asked) ?? landingPage(undefined, groups).id;
    return { page: page ?? landingPage(undefined, groups).id, target, visits: {}, list: page === undefined };
  });
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const categories = useRef<HTMLElement>(null);
  const navigated = useRef(false);
  const closing = useRef(false);
  const row = landingPage(at.page, groups);
  const listing = phone && at.list;
  const mountOf = (page: SettingsNavPage) => page.mount ?? page.id;

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const opener = document.activeElement;
    element.showModal();
    element.querySelector<HTMLElement>('[data-settings-focus]')?.focus({ preventScroll: true });
    return () => {
      closing.current = true;
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  // Each page shown, the one this dialog opens on included, is the one it opens on next time (S17); a phone's list is
  // no page.
  useEffect(() => { if (!listing) onNavigate?.(row.id); }, [row.id, listing]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    if (!navigated.current) return;
    // Back on a phone's list: its row of the page left, in view.
    if (listing) {
      categories.current?.querySelector<HTMLElement>(`[data-settings-page="${row.id}"]`)?.focus();
      return;
    }
    scroll.current?.scrollTo(0, 0);
    // A phone's page has its title in the head; a desktop's in the page.
    const shown = phone ? dialog.current : scroll.current?.querySelector('.pf-settings-page:not([hidden])');
    const target = shown?.querySelector(phone ? '.pf-settings-head h2' : '.pf-settings-page-head h2');
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
  }, [at]); // eslint-disable-line react-hooks/exhaustive-deps

  // Where the dialog opened on its page: the field to put the caret in, or the section to scroll to, once it shows (a
  // page may still be reading its data).
  useEffect(() => {
    const { focus, section } = at.target;
    const root = scroll.current;
    if ((!focus && !section) || !root) return;
    const selector = focus ? `[data-settings-target="${focus}"]` : `[data-settings-section="${CSS.escape(section!)}"]`;
    const reach = () => {
      const found = root.querySelector('.pf-settings-page:not([hidden])')?.querySelector<HTMLElement>(selector);
      if (!found) return false;
      found.scrollIntoView({ block: 'center' });
      // The element itself when it takes the focus (a field, a button, one given a tabindex), else the first field in it.
      if (focus) (found.matches('input, textarea, select, button, [tabindex]') ? found
        : found.querySelector<HTMLElement>('input, textarea, select, button'))?.focus({ preventScroll: true });
      return true;
    };
    if (reach()) return;
    const watch = new MutationObserver(() => { if (reach()) watch.disconnect(); });
    // A page may mark its target on an element already there (a read settling).
    watch.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-settings-target', 'data-settings-section'] });
    const stop = setTimeout(() => watch.disconnect(), 15_000);
    return () => { watch.disconnect(); clearTimeout(stop); };
  }, [at]);

  function navigate(page: SettingsPage, target: SettingsTarget = {}) {
    const placed = Object.keys(target).length > 0;
    if (page === at.page && !placed && !listing) return;
    navigated.current = true;
    const mount = mountOf(landingPage(page, groups));
    setAt(previous => ({ page, target, list: false,
      visits: placed ? { ...previous.visits, [mount]: (previous.visits[mount] ?? 0) + 1 } : previous.visits }));
  }

  /** A phone's page back to the list; on the list (and on a desktop) closes 设置. */
  function back() {
    if (!phone || listing) {
      onClose();
      return;
    }
    navigated.current = true;
    setAt(previous => ({ ...previous, target: {}, list: true }));
  }

  // The page shown, and those kept mounted while hidden; rows sharing a mount render as one. A phone's list shows none.
  const rows = groups.flatMap(group => group.pages);
  const kept = rows.filter(item => item.keep && (listing || mountOf(item) !== mountOf(row)));
  const mounted = listing ? kept : [row, ...kept];
  const read = row.read?.(props);
  const group = groups.find(item => item.pages.includes(row));
  return <dialog className="pf-settings" data-view={row.id} data-theme={shownTheme} data-phone={phone || undefined}
    ref={dialog} aria-labelledby={phone ? undefined : titleId} aria-label={phone ? '设置' : undefined}
    onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}
    // React bubbles a nested dialog's cancel here; Escape in an edit dialog closes only that dialog. A cancel the browser
    // will not let be kept (no user activation since the last) closes the dialog: onClose then closes it for App too.
    onCancel={event => { if (event.target !== event.currentTarget || !event.cancelable) return; event.preventDefault(); back(); }}
    onClose={event => { if (event.target === event.currentTarget && !closing.current) onClose(); }}>
    {phone ? <header className="pf-settings-head">
      <Button icon={<Icon name="back" />} kind="icon" aria-label={listing ? '关闭设置' : '返回设置列表'} onClick={back} />
      <div className="pf-settings-head-title">
        <h2 id={titleId} tabIndex={-1} data-settings-focus>{listing ? '设置' : row.label}</h2>
        {!listing && <small>{settingsPath(...group?.title ? [group.title] : [])}</small>}
      </div>
    </header> : <header className="pf-settings-head">
      <h2 id={titleId} tabIndex={-1} data-settings-focus><Icon name="settings" />设置</h2>
      <Button icon={<Icon name="close" />} kind="icon" size="small" aria-label="关闭设置" onClick={onClose} />
    </header>}
    <div className="pf-settings-layout">
      <nav className="pf-settings-categories" aria-label="设置分类" ref={categories} hidden={phone && !listing}>
        {groups.map(group => <NavGroup key={group.id} title={group.title}>
          {group.pages.map(page => <button key={page.id} type="button" data-settings-page={page.id}
            aria-current={!phone && page.id === row.id ? 'page' : undefined} onClick={() => navigate(page.id)}>
            {phone ? <>{page.label}<span className="pf-settings-nav-go"><Icon name="chevron" /></span></> : <><Icon name={page.icon} />{page.label}</>}
          </button>)}
        </NavGroup>)}
      </nav>
      <div className="pf-settings-content" ref={scroll} hidden={listing}>
        <PageNotices notices={[
          props.issues?.station ? { id: 'station', tone: 'error', role: 'note', content: props.issues.station } : undefined,
          ...row.notices?.(props) ?? [],
          // ReadState announces itself (an alert, or a status while it reads): the notice around it is no second alert.
          read && (read.loading || read.error) ? { id: 'read', tone: read.error ? 'error' : 'note', role: 'note',
            content: <ReadState loading={read.loading} error={read.error} what="主机设置"
              onRetry={props.onRefreshSettings && (() => void props.onRefreshSettings?.())} /> } : undefined,
        ]} />
        {mounted.map(page => {
          const active = !listing && page === row;
          const mount = mountOf(page);
          return <section key={`${mount}:${workstation?.id ?? ''}:${at.visits[mount] ?? 0}`} className="pf-settings-page"
            aria-label={pageLabel(active ? row.label : page.label)} hidden={!active}>
            <FrameTitle value={phone && active ? row.label : undefined}>
              {page.render({ props, page: active ? row.id : page.id, active,
                target: mountOf(row) === mount ? at.target : {}, navigate })}
            </FrameTitle>
          </section>;
        })}
      </div>
    </div>
  </dialog>;
}

/** A group of the navigation: titled (界面, 主机, AIHub) or a run of pages that stand alone. */
function NavGroup({ title, children }: { title?: string; children: ReactNode }) {
  const titleId = useId();
  return <div className="pf-settings-nav-group" role="group" aria-labelledby={title ? titleId : undefined}>
    {title && <div id={titleId} className="pf-settings-nav-title">{title}</div>}
    {children}
  </div>;
}
