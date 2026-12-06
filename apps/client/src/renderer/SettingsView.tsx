import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { lazyView, loadCopy, LoadState } from './lazy-view.tsx';
import { desktopOnlyText, usePhone } from './mobile-shell.ts';
// The navigation's pages are loaded with the dialog (LazySettings); their stylesheets stay here (scripts/vite-lazy-styles.mjs).
import './lazy-styles.ts?of=./settings/nav.tsx';
import type { SettingsNavPage, SettingsNavRow } from './settings/nav.tsx';
import { settingsPath } from './settings/terms.ts';
import type { SettingsPage, SettingsPlace, SettingsTarget, SettingsViewProps } from './settings/types.ts';
import { Button, DetailFrameProvider, FrameActions, FrameTitle, Icon, PageHead, PageNotices, PageScope, ReadState } from './settings/ui.tsx';
import type { DetailFrame } from './settings/ui.tsx';
import { EmptyState } from './ui/EmptyState.tsx';
import { useResolvedTheme } from './ui/theme.ts';
import './settings-view.css';

export type * from './settings/types.ts';
export { useWorkstationSettings } from './settings/workstation-settings-client.ts';

/** A place as a key: the dialog opens again at a new one. */
const placeKey = (place?: SettingsPlace) => place ? JSON.stringify(place) : '';
/** A label after Chinese text: a space before one that starts with a Latin letter. */
const pageLabel = (label: string) => /^[A-Za-z]/.test(label) ? `${label} 设置` : `${label}设置`;
/** ←'s name a level deeper: back to the page's list (返回项目, 返回 Harness). */
const backTo = (label: string) => /^[A-Za-z]/.test(label) ? `返回 ${label}` : `返回${label}`;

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
 * one); `page` is then the page it came back from. `detail`: a phone shows the page's object a level deeper (a page
 * that lists objects, ui.tsx useDetailLevel), entered from the page's list or opened at a place naming one (nav.tsx
 * `detail`).
 */
type At = { page: SettingsPage; target: SettingsTarget; visits: Readonly<Record<string, number>>; list: boolean; detail: boolean };

/**
 * The dialog: its title and ×, the categories on the left (settings/nav.tsx desktopRows, dev.29's layout: 界面 and 主机
 * list their pages in a second column beside the page), the page on the right with one notice place atop it; each column
 * scrolls on its own. Every change saves where it is made (its row's ✓), so there is no footer and no 「完成」: × and
 * Esc close it (owner Q10).
 *
 * On a phone (mobile-shell.ts usePhone) the same navigation is two levels on the whole screen (dev.30 M-SETTINGS):
 * the first lists the groups' pages, each row with its value (nav.tsx summary), the second is one page under ← and its
 * title with its path (设置 › 界面). A page that lists objects has a third (dev.31 PHONESET): one object, its name over
 * the path to its page (设置 › Harness). ←, Esc and the phone's back go up one level, from the list they close 设置.
 * Opened at a page, it shows that page; at an object of one, that object.
 */
function SettingsDialog({ nav, props }: { nav: Nav; props: SettingsViewProps }) {
  const { landingPage, movedPage, navPage, settingsPageOf, visibleNav } = nav;
  const { onClose, onNavigate, workstation } = props;
  // The page's own root carries the theme in App; a fixture without App gets it from here.
  const shownTheme = useResolvedTheme(props.preferences?.theme);
  const phone = usePhone();
  const groups = visibleNav(props, phone);
  // The page asked for stays asked for: one listed only once a read answers (AIHub › 用户 for an admin) shows then;
  // until it is listed, landingPage gives the page standing in for it.
  const [at, setAt] = useState<At>(() => {
    const { page: remembered, ...placed } = props.place ?? {};
    // A page this release moved opens where it went; one the navigation no longer has (App passes the client state's)
    // opens the first page.
    const moved = movedPage(remembered);
    const asked = moved?.page ?? remembered;
    const target = moved ? { ...placed, ...moved.target } : placed;
    const page = asked === undefined ? undefined : settingsPageOf(asked) ?? landingPage(undefined, groups).id;
    return { page: page ?? landingPage(undefined, groups).id, target, visits: {}, list: page === undefined,
      detail: page !== undefined && Boolean(landingPage(page, groups).detail?.(target)) };
  });
  // The object the page shown names (useDetailLevel); without one a phone shows the page's list.
  const [object, setObject] = useState<string>();
  // A phone's head: the shown page's actions at its right (ui.tsx FrameActions).
  const [headActions, setHeadActions] = useState<HTMLDivElement | null>(null);
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const categories = useRef<HTMLElement>(null);
  const navigated = useRef(false);
  // Back from an object: its row on the page's list takes the focus.
  const left = useRef(false);
  const closing = useRef(false);
  // Per desktop category, the page shown last in it (dev.29 kept 常规's section while 设置 stayed open).
  const shownIn = useRef<Record<string, SettingsPage>>({});
  const row = landingPage(at.page, groups);
  const listing = phone && at.list;
  // A desktop's page a phone was sent to (a link, a jump): it says so in its place, under ← (polyforge#318).
  const asked = navPage(at.page);
  const desktopOnly = phone && !listing && asked?.desktopOnly ? asked : undefined;
  const deeper = phone && !at.list && !desktopOnly && at.detail && object !== undefined;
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
  // no page, and neither is a page not remembered (调试).
  useEffect(() => { if (!listing && !desktopOnly && row.remember !== false) onNavigate?.(row.id); }, [row.id, listing, desktopOnly]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    if (!navigated.current) return;
    // Back on a phone's list: its row of the page left, in view.
    if (listing) {
      categories.current?.querySelector<HTMLElement>(`[data-settings-page="${row.id}"]`)?.focus();
      return;
    }
    scroll.current?.scrollTo(0, 0);
    // A list category's page column scrolls on its own (its list keeps its place).
    scroll.current?.querySelector('.pf-settings-general .pf-settings-detail')?.scrollTo(0, 0);
    // Back on a page's list from its object: the object's row.
    if (phone && left.current) {
      left.current = false;
      const object = scroll.current?.querySelector<HTMLElement>('.pf-settings-page:not([hidden]) [aria-pressed="true"]');
      if (object) {
        object.focus();
        return;
      }
    }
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
    const landing = landingPage(page, groups);
    const mount = mountOf(landing);
    setAt(previous => ({ page, target, list: false, detail: Boolean(landing.detail?.(target)),
      visits: placed ? { ...previous.visits, [mount]: (previous.visits[mount] ?? 0) + 1 } : previous.visits }));
  }

  /**
   * A phone's object back to its page's list, a page back to the list of pages; on that list (and on a desktop) closes
   * 设置.
   */
  function back() {
    if (!phone || listing) {
      onClose();
      return;
    }
    navigated.current = true;
    if (deeper) {
      left.current = true;
      leaveObject();
      return;
    }
    setAt(previous => ({ ...previous, target: {}, list: true, detail: false }));
  }

  /**
   * On a phone, out of the object to its page's list (back, or the object gone); the place opened at is left with it. A
   * desktop shows the list beside the object already: its pages get keptLevel below.
   */
  const leaveObject = useCallback(() => {
    navigated.current = true;
    setAt(previous => previous.detail ? { ...previous, target: {}, detail: false } : previous);
  }, []);
  // A row of a page's list picked: on a phone its object a level deeper, at the place 设置 opened at when one is left
  // (Harness opened at a section of no Harness named shows that section of the one picked).
  const enterObject = useCallback(() => {
    navigated.current = true;
    setAt(previous => previous.detail ? previous : { ...previous, detail: true });
  }, []);
  // A page kept mounted while another shows (and any page on a desktop) names nothing and goes nowhere.
  const keptLevel = useMemo<DetailFrame>(() => ({ list: false, detail: false, open: () => {}, close: () => {}, name: () => {} }), []);
  // Opened at an object a page has not named yet (its read pending), a phone shows its list and its object as a desktop
  // does, one under the other, until it does.
  const level = useMemo<DetailFrame>(() => phone ? { list: !listing && !at.detail, detail: deeper, open: enterObject,
    close: leaveObject, name: setObject } : keptLevel, [phone, listing, at.detail, deeper, enterObject, leaveObject, keptLevel]);

  // The page shown, and those kept mounted while hidden; rows sharing a mount render as one. A phone's list shows none.
  const rows = groups.flatMap(group => group.pages);
  const kept = rows.filter(item => item.keep && (listing || mountOf(item) !== mountOf(row)));
  const mounted = listing ? kept : [row, ...kept];
  // A desktop's page a phone was sent to says its one line alone: not the notices of the page listed in its place.
  const read = desktopOnly ? undefined : row.read?.(props);
  const group = desktopOnly ? nav.settingsNav.find(item => item.pages.includes(desktopOnly)) : groups.find(item => item.pages.includes(row));
  // A desktop's first level (nav.tsx desktopRows): the row of the page shown; a row picked again opens its page shown last.
  const desktop = phone ? undefined : nav.desktopRows(groups);
  const category = desktop?.find(item => item.pages.includes(row));
  if (category) shownIn.current[category.id] = row.id;
  const lastIn = (item: SettingsNavRow) => {
    const last = shownIn.current[item.id];
    return item.pages.some(page => page.id === last) ? last! : item.pages[0].id;
  };
  function pageSection(page: SettingsNavPage) {
    const active = !listing && page === row;
    const mount = mountOf(page);
    return <section key={`${mount}:${workstation?.id ?? ''}:${at.visits[mount] ?? 0}`} className="pf-settings-page"
      aria-label={pageLabel(active ? row.label : page.label)} hidden={!active}>
      <FrameTitle value={phone && active ? deeper ? object : row.label : undefined}>
        <FrameActions value={phone && active ? headActions : null}>
          <DetailFrameProvider value={active ? level : keptLevel}>
            <PageScope value={(active ? row : page).scope}>
              {page.render({ props, page: active ? row.id : page.id, active,
                target: mountOf(row) === mount ? at.target : {}, navigate })}
            </PageScope>
          </DetailFrameProvider>
        </FrameActions>
      </FrameTitle>
    </section>;
  }
  return <dialog className="pf-settings" data-view={row.id} data-theme={shownTheme} data-phone={phone || undefined}
    ref={dialog} aria-labelledby={phone ? undefined : titleId} aria-label={phone ? '设置' : undefined}
    onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}
    // React bubbles a nested dialog's cancel here; Escape in an edit dialog closes only that dialog. A cancel the browser
    // will not let be kept (no user activation since the last) closes the dialog: onClose then closes it for App too.
    onCancel={event => { if (event.target !== event.currentTarget || !event.cancelable) return; event.preventDefault(); back(); }}
    onClose={event => { if (event.target === event.currentTarget && !closing.current) onClose(); }}>
    {phone ? <header className="pf-settings-head">
      <Button icon={<Icon name="back" />} kind="icon" aria-label={listing ? '关闭设置' : deeper ? backTo(row.label) : '返回设置列表'} onClick={back} />
      <div className="pf-settings-head-title">
        <h2 id={titleId} tabIndex={-1} data-settings-focus>{listing ? '设置' : desktopOnly ? desktopOnly.label : deeper ? object : row.label}</h2>
        {!listing && <small>{settingsPath(...group?.title ? [group.title] : [], ...deeper ? [row.label] : [])}</small>}
      </div>
      {!listing && !desktopOnly && <div className="pf-settings-head-actions" ref={setHeadActions} />}
    </header> : <header className="pf-settings-head">
      <h2 id={titleId} tabIndex={-1} data-settings-focus><Icon name="settings" />设置</h2>
      <Button icon={<Icon name="close" />} kind="icon" size="small" aria-label="关闭设置" onClick={onClose} />
    </header>}
    <div className="pf-settings-layout">
      <nav className="pf-settings-categories" aria-label="设置分类" ref={categories} hidden={phone && !listing}>
        {/* A desktop's first level (owner 12-05: dev.29's layout): one row a category, its pages beside the page or its tabs. */}
        {desktop && desktop.map(item => <button key={item.id} type="button" data-settings-page={item.id}
          aria-current={item === category ? 'page' : undefined} onClick={() => navigate(lastIn(item))}>
          <Icon name={item.icon} />{item.label}</button>)}
        {!desktop && groups.map(group => <NavGroup key={group.id} title={group.title}>
          {group.pages.map(page => {
            const summary = phone ? page.summary?.(props) : undefined;
            return <button key={page.id} type="button" data-settings-page={page.id} aria-label={phone ? page.label : undefined}
              aria-describedby={summary ? `${titleId}-${page.id}` : undefined}
              aria-current={!phone && page.id === row.id ? 'page' : undefined} onClick={() => navigate(page.id)}>
              {phone ? <>{page.label}{summary && <small id={`${titleId}-${page.id}`} className="pf-settings-nav-summary">{summary}</small>}
                <span className="pf-settings-nav-go"><Icon name="chevron" /></span></> : <><Icon name={page.icon} />{page.label}</>}
            </button>;
          })}
        </NavGroup>)}
      </nav>
      <div className="pf-settings-content" ref={scroll} hidden={listing}>
        <PageNotices notices={[
          props.issues?.station ? { id: 'station', tone: 'error', role: 'note', content: props.issues.station } : undefined,
          ...(desktopOnly ? [] : row.notices?.(props) ?? []),
          // ReadState announces itself (an alert, or a status while it reads): the notice around it is no second alert.
          read && (read.loading || read.error) ? { id: 'read', tone: read.error ? 'error' : 'note', role: 'note',
            content: <ReadState loading={read.loading} error={read.error} what="主机设置"
              onRetry={props.onRefreshSettings && (() => void props.onRefreshSettings?.())} /> } : undefined,
        ]} />
        {category?.kind === 'list' ? <>
          {/* 界面 or 主机 (dev.29's layout): its title, its pages listed on the left, the page shown on the right; each
              scrolls alone. */}
          <div className="pf-settings-general">
            <PageHead title={category.label} />
            <div className="pf-settings-split">
              <nav aria-label={`${category.label}分类`}>
                {category.pages.map(page => <button key={page.id} type="button" className="pf-settings-list-row" data-settings-page={page.id}
                  aria-pressed={page === row} onClick={() => navigate(page.id)}><Icon name={page.icon} />{page.label}</button>)}
              </nav>
              <div className="pf-settings-detail">{pageSection(row)}</div>
            </div>
          </div>
          {kept.map(pageSection)}
        </> : desktopOnly ? <>
          <section className="pf-settings-page" aria-label={pageLabel(desktopOnly.label)}>
            <EmptyState className="pf-settings-desktop-only">{desktopOnlyText}</EmptyState>
          </section>
          {kept.map(pageSection)}
        </> : mounted.map(pageSection)}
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
