import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { lazyView, loadCopy, LoadState } from './lazy-view.tsx';
import { desktopOnlyText, usePhone } from '@polyforge/ui/kit/browser';
// The navigation's pages are loaded with the dialog (LazySettings); their stylesheets stay here (scripts/vite-lazy-styles.mjs).
import './lazy-styles.ts?of=./settings/nav.tsx';
import type { SettingsNavPage } from './settings/nav.tsx';
import { settingsPath } from '@polyforge/ui/kit/components';
import type { SettingsPage, SettingsPlace, SettingsTarget, SettingsViewProps } from '@polyforge/ui/settings';
import { Button, DetailFrameProvider, FrameActions, FrameTitle, Icon, PageNotices, PageScope, ReadState } from '@polyforge/ui/kit/components';
import type { DetailFrame } from '@polyforge/ui/kit/components';
import { EmptyState } from '@polyforge/ui/kit/components';
import { useResolvedTheme } from '@polyforge/ui/kit/theme';
import './settings-view.css';

export { useWorkstationSettings } from '@polyforge/ui/settings/read';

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
type At = { page: SettingsPage; target: SettingsTarget; visits: Readonly<Record<string, number>>; list: boolean; detail: boolean; menu?: string };

/**
 * The dialog: its title and ×, the two-column menu on the left (settings/nav.tsx desktopMenu: pages, Harness, AIHub
 * connections with their projects, workspaces), the page on the right with one notice place atop it; the menu and the
 * content scroll on their own. Every change saves where it is made (its row's ✓), so there is no footer and no 「完成」:
 * × and Esc close it (owner Q10).
 *
 * On a phone (mobile-shell.ts usePhone) the same navigation is two levels on the whole screen (dev.30 M-SETTINGS):
 * the first lists the groups' pages, each row with its value (nav.tsx summary), the second is one page under ← and its
 * title with its path (设置 › 界面). A page that lists objects has a third (dev.31 PHONESET): one object, its name over
 * the path to its page (设置 › Harness). ←, Esc and the phone's back go up one level, from the list they close 设置.
 * Opened at a page, it shows that page; at an object of one, that object.
 */
function SettingsDialog({ nav, props }: { nav: Nav; props: SettingsViewProps }) {
  const { landingPage, navPage, settingsPageOf, visibleNav } = nav;
  const { onClose, onNavigate, workstation } = props;
  // The page's own root carries the theme in App; a fixture without App gets it from here.
  const shownTheme = useResolvedTheme(props.preferences?.theme);
  const phone = usePhone();
  const groups = visibleNav(props, phone);
  // Read once here: the desktop menu and the pages share the same project list.
  const projects = nav.useProjectList(Boolean(props.workstation?.connected) && !phone);
  // The page asked for stays asked for: one listed only once a read answers (AIHub › 用户 for an admin) shows then;
  // until it is listed, landingPage gives the page standing in for it.
  const [at, setAt] = useState<At>(() => {
    const { page: remembered, ...target } = props.place ?? {};
    // A page the navigation does not have (App passes the client state's) opens the first page.
    const page = remembered === undefined ? undefined : settingsPageOf(remembered) ?? landingPage(undefined, groups).id;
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
  const [menuOpen, setMenuOpen] = useState(false);
  const [workspacesOpen, setWorkspacesOpen] = useState(false);
  // A desktop menu changes the selected object in place; without a remembered object it lands on the first one.
  const menuData = phone ? undefined : nav.desktopMenu(props, groups, projects);
  let page = at.page;
  let target = at.target;
  if (menuData) {
    const hubs = menuData.hubs;
    const firstHub = hubs[0]?.cell;
    if (target.cell && hubs.length && !hubs.some(hub => hub.cell === target.cell)) target = { ...target, cell: firstHub, project: undefined };
    if (page === 'models' && !target.harness) target = { ...target, harness: menuData.harnesses[0]?.id ?? 'pi' };
    if (page === 'projects' && !target.project) {
      const first = menuData.projects.find(item => item.cell === target.cell) ?? menuData.projects[0];
      if (first) target = { ...target, cell: first.cell, project: first.name };
      else if (projects.list.data && !projects.list.loading) { page = 'cells'; target = { ...target, cell: target.cell ?? firstHub, project: undefined }; }
    }
    if (page === 'cells' && !target.cell) target = { ...target, cell: firstHub };
    if (page === 'users') {
      const adminHub = hubs.find(hub => hub.admin)?.cell;
      if (adminHub) target = { ...target, cell: target.cell ?? adminHub };
      else { page = 'cells'; target = { ...target, cell: target.cell ?? firstHub }; }
    }
    if (page === 'workspaces' && !target.workspace) {
      const workspace = menuData.workspaces.find(item => !item.disabled) ?? menuData.workspaces[0];
      const path = workspace?.path ?? (menuData.unregistered ? 'unregistered' : undefined);
      if (path) target = { ...target, workspace: path };
    }
  }
  const row = landingPage(page, groups);
  const activePage = row.id;
  const selectedCell = activePage === 'cells' || activePage === 'projects' || activePage === 'users' ? target.cell : undefined;
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set(selectedCell ? [selectedCell] : menuData?.hubs[0] ? [menuData.hubs[0].cell] : []));
  useEffect(() => {
    if (!selectedCell) return;
    setUnfolded(previous => previous.has(selectedCell) ? previous : new Set(previous).add(selectedCell));
  }, [selectedCell, at.page, at.target.project]);
  const listing = phone && at.list;
  // A desktop's page a phone was sent to (a link, a jump): it says so in its place, under ←.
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
    setAt(previous => ({ page, target, list: false, detail: Boolean(landing.detail?.(target)), visits: placed
      ? { ...previous.visits, [mount]: (previous.visits[mount] ?? 0) + 1 } : previous.visits }));
  }
  /** A desktop menu row: changes the selected object in place, with no visit and so no remount. */
  function pick(page: SettingsPage, target: SettingsTarget = {}, menu?: string) {
    navigated.current = true;
    setAt(previous => ({ page, target, visits: previous.visits, list: false, detail: false, menu }));
    setMenuOpen(false);
  }
  function setMenu(menu?: string) { setAt(previous => previous.menu === menu ? previous : { ...previous, menu }); }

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
    setAt(previous => ({ ...previous, target: {}, list: true, detail: false, menu: undefined }));
  }

  /**
   * On a phone, out of the object to its page's list (back, or the object gone); the place opened at is left with it. A
   * desktop shows the list beside the object already: its pages get keptLevel below.
   */
  const leaveObject = useCallback(() => {
    navigated.current = true;
    setAt(previous => previous.detail ? { ...previous, target: {}, detail: false, menu: undefined } : previous);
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
  function pageSection(item: SettingsNavPage) {
    const active = !listing && item === row;
    const mount = mountOf(item);
    return <section key={`${mount}:${workstation?.id ?? ''}:${at.visits[mount] ?? 0}`} className="pf-settings-page"
      aria-label={pageLabel(active ? row.label : item.label)} hidden={!active}>
      <FrameTitle value={phone && active ? deeper ? object : row.label : undefined}>
        <FrameActions value={phone && active ? headActions : null}>
          <DetailFrameProvider value={active ? level : keptLevel}>
            <PageScope value={(active ? row : item).scope}>
              {item.render({ props, page: active ? row.id : item.id, active,
                target: mountOf(row) === mount ? target : {}, navigate, projects, menu: active ? at.menu : undefined, setMenu, select: pick })}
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
      <nav className="pf-settings-categories" aria-label="设置分类" ref={categories} hidden={phone && !listing} data-open={menuOpen || undefined}>
        {phone ? groups.map(group => <NavGroup key={group.id} title={group.title}>
          {group.pages.map(item => {
            const summary = item.summary?.(props);
            return <button key={item.id} type="button" data-settings-page={item.id} aria-label={item.label}
              aria-describedby={summary ? `${titleId}-${item.id}` : undefined} onClick={() => navigate(item.id)}>
              {item.label}{summary && <small id={`${titleId}-${item.id}`} className="pf-settings-nav-summary">{summary}</small>}
              <span className="pf-settings-nav-go"><Icon name="chevron" /></span>
            </button>;
          })}
        </NavGroup>) : menuData && <DesktopMenu {...{ menuData, row, activePage, target, at, menuOpen, setMenuOpen, pick, unfolded, setUnfolded,
          workspacesOpen, setWorkspacesOpen, onAddWorkspace: props.onAddWorkspace }} />}
      </nav>
      <div className="pf-settings-content" ref={scroll} hidden={listing}>
        <PageNotices notices={[
          ...(desktopOnly ? [] : row.notices?.(props) ?? []),
          // ReadState announces itself (an alert, or a status while it reads): the notice around it is no second alert.
          read && (read.loading || read.error) ? { id: 'read', tone: read.error ? 'error' : 'note', role: 'note',
            content: <ReadState loading={read.loading} error={read.error} what="主机设置"
              onRetry={props.onRefreshSettings && (() => void props.onRefreshSettings?.())} /> } : undefined,
        ]} />
        {desktopOnly ? <>
          <section className="pf-settings-page" aria-label={pageLabel(desktopOnly.label)}>
            <EmptyState className="pf-settings-desktop-only">{desktopOnlyText}</EmptyState>
          </section>
          {kept.map(pageSection)}
        </> : mounted.map(pageSection)}
      </div>
    </div>
  </dialog>;
}

/** The desktop's own two-column menu: pages from settingsNav, plus the Harness, AIHub, project and workspace data. */
function DesktopMenu({ menuData, row, activePage, target, at, menuOpen, setMenuOpen, pick, unfolded, setUnfolded,
  workspacesOpen, setWorkspacesOpen, onAddWorkspace }: {
  menuData: NonNullable<ReturnType<typeof import('./settings/nav.tsx').desktopMenu>>;
  row: SettingsNavPage; activePage: SettingsPage; target: SettingsTarget;
  at: At; menuOpen: boolean; setMenuOpen: (open: boolean) => void;
  pick: (page: SettingsPage, target?: SettingsTarget, menu?: string) => void;
  unfolded: ReadonlySet<string>; setUnfolded: (update: (previous: ReadonlySet<string>) => ReadonlySet<string>) => void;
  workspacesOpen: boolean; setWorkspacesOpen: (open: boolean) => void;
  onAddWorkspace?: () => void;
}) {
  const baseId = useId();
  const firstHub = menuData.hubs[0]?.cell;
  const disabled = menuData.workspaces.filter(item => item.disabled);
  // The workspace its page shows: the selected one, else the first enabled, the first or the unregistered mappings.
  const selectedWorkspace = menuData.workspaces.some(item => item.path === target.workspace) ? target.workspace
    : target.workspace === 'unregistered' && menuData.unregistered > 0 ? 'unregistered'
    : (menuData.workspaces.find(item => !item.disabled) ?? menuData.workspaces[0])?.path
      ?? (menuData.unregistered > 0 ? 'unregistered' : undefined);
  const fold = (title: string, children: ReactNode) => <NavGroup key={title} title={title}>{children}</NavGroup>;
  return <>
    <button type="button" className="pf-settings-menu-toggle" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}>
      <span>{row.label}</span><Icon name="chevron" />
    </button>
    <div className="pf-settings-menu-body">
      {menuData.pages.filter(group => group.id !== 'help').map(group => fold(group.title, group.pages.map(item =>
        <button key={item.id} type="button" data-settings-page={item.id}
          aria-current={!at.menu && activePage === item.id ? 'page' : undefined} onClick={() => pick(item.id)}>{item.label}</button>)))}
      {fold('Harness', menuData.harnesses.map(item => {
        const noteId = `${baseId}-harness-${item.id}`;
        return <button key={item.id} type="button" data-settings-page="models" data-harness={item.id} aria-label={item.name}
          aria-describedby={item.note ? noteId : undefined}
          aria-current={!at.menu && activePage === 'models' && target.harness === item.id ? 'page' : undefined}
          onClick={() => pick('models', { harness: item.id })}>
          <span>{item.name}</span>{item.note && <span id={noteId} className="pf-menu-note">{item.note}</span>}
        </button>;
      }))}
      {fold('AIHub', <>
        {menuData.hubs.length === 0 && <button type="button" data-settings-page="cells"
          aria-current={!at.menu && activePage === 'cells' ? 'page' : undefined} onClick={() => pick('cells')}>连接</button>}
        {menuData.hubs.map((hub, index) => {
          const open = unfolded.has(hub.cell);
          const projectSelected = activePage === 'projects' && target.cell === hub.cell && Boolean(target.project);
          const current = !at.menu && target.cell === hub.cell && (activePage === 'cells' || activePage === 'users' || (projectSelected && !open));
          const hubTitle = hub.builtin ? hub.label : `AIHub ${hub.label}`;
          const label = `${hubTitle} 的项目`;
          const dotId = `${baseId}-hub-status-${index}`;
          return <div key={hub.cell} className="pf-aihub-tree-item">
            <div className="pf-aihub-tree-head">
              <button type="button" className="pf-aihub-tree-fold" aria-expanded={open} aria-label={label}
                onClick={() => setUnfolded(previous => { const next = new Set(previous); if (!next.delete(hub.cell)) next.add(hub.cell); return next; })}>
                <Icon name="chevron" />
              </button>
              <button type="button" className="pf-settings-list-row pf-menu-aihub-row" data-settings-page="cells" data-cell={hub.cell}
                aria-pressed={current} aria-current={current ? 'page' : undefined} aria-describedby={hub.dot ? dotId : undefined}
                onClick={() => hub.admin && activePage === 'users' ? pick('users', { cell: hub.cell }) : pick('cells', { cell: hub.cell, project: undefined })}>
                <span className="pf-settings-grow">{hub.label}{hub.dot && <span className="pf-menu-dot" title="状态异常" aria-hidden="true" />}</span>
              </button>
              {hub.dot && <span id={dotId} className="pf-settings-sr">状态异常</span>}
            </div>
            {open && <div className="pf-aihub-tree-projects" role="group" aria-label={label}>
              {hub.projects.map(project => {
                const selected = activePage === 'projects' && target.cell === hub.cell && target.project === project.name;
                return <button key={project.name} type="button" className="pf-settings-list-row" data-settings-page="projects"
                  data-status={project.status} aria-pressed={selected} aria-current={selected ? 'page' : undefined}
                  onClick={() => pick('projects', { cell: hub.cell, project: project.name })}>
                  <span className="pf-settings-grow">{project.name}{project.status === 'deactivated' && '（已停用）'}</span>
                </button>;
              })}
            </div>}
          </div>;
        })}
        <button type="button" className="pf-menu-add" data-settings-page="cells" disabled={!menuData.canAddCell}
          aria-current={at.menu === 'add-cell' ? 'page' : undefined}
          onClick={() => pick('cells', { cell: target.cell ?? firstHub, project: undefined }, 'add-cell')}>添加 AIHub</button>
      </>)}
      {fold('工作空间', <>
        {menuData.workspaces.filter(item => !item.disabled).map(item =>
          <button key={item.path} type="button" data-settings-page="workspaces"
            aria-current={activePage === 'workspaces' && selectedWorkspace === item.path ? 'page' : undefined}
            onClick={() => pick('workspaces', { workspace: item.path })}>{item.name}</button>)}
        {menuData.canAddWorkspace
          ? <button type="button" className="pf-menu-add" data-settings-page="workspaces"
              aria-current={!at.menu && activePage === 'workspaces' && !selectedWorkspace ? 'page' : undefined}
              onClick={() => onAddWorkspace?.()}>添加工作空间</button>
          : !selectedWorkspace && <button type="button" data-settings-page="workspaces"
              aria-current={!at.menu && activePage === 'workspaces' ? 'page' : undefined}
              onClick={() => pick('workspaces')}>工作空间</button>}
        {(disabled.length > 0 || menuData.unregistered > 0) && <>
          <button type="button" className="pf-menu-fold" aria-expanded={workspacesOpen} onClick={() => setWorkspacesOpen(!workspacesOpen)}>
            <Icon name="chevron" />已停用与未登记
          </button>
          {workspacesOpen && <>
            {disabled.map(item =>
              <button key={item.path} type="button" className="pf-menu-child" data-settings-page="workspaces"
                aria-current={activePage === 'workspaces' && selectedWorkspace === item.path ? 'page' : undefined}
                onClick={() => pick('workspaces', { workspace: item.path })}>{item.name}</button>)}
            {menuData.unregistered > 0 && <button type="button" className="pf-menu-child" data-settings-page="workspaces"
              aria-current={activePage === 'workspaces' && selectedWorkspace === 'unregistered' ? 'page' : undefined}
              onClick={() => pick('workspaces', { workspace: 'unregistered' })}>未登记的映射<small>{menuData.unregistered}</small></button>}
          </>}
        </>}
      </>)}
      {menuData.pages.filter(group => group.id === 'help').map(group => fold(group.title, group.pages.map(item =>
        <button key={item.id} type="button" data-settings-page={item.id}
          aria-current={!at.menu && activePage === item.id ? 'page' : undefined} onClick={() => pick(item.id)}>{item.label}</button>)))}
    </div>
  </>;
}

/** A group of the navigation: titled (界面, 主机, AIHub) or a run of pages that stand alone. */
function NavGroup({ title, children }: { title?: string; children: ReactNode }) {
  const titleId = useId();
  return <div className="pf-settings-nav-group" role="group" aria-labelledby={title ? titleId : undefined}>
    {title && <div id={titleId} className="pf-settings-nav-title">{title}</div>}
    {children}
  </div>;
}
