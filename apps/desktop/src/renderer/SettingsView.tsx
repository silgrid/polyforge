import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { registerRefreshParticipant } from './refresh-check.ts';
import { lazyView, loadCopy, LoadState } from './lazy-view.tsx';
import { desktopOnlyText, usePhone } from '@polyforge/ui/kit/browser';
import './lazy-styles.ts?of=./settings/nav.tsx';
import type { SettingsNavPage } from './settings/nav.tsx';
import { settingsPath } from '@polyforge/ui/kit/components';
import type { SettingsPage, SettingsPlace, SettingsTarget, SettingsViewProps } from '@polyforge/ui/settings';
import { Button, DetailFrameProvider, FrameActions, FrameTitle, Icon, PageNotices, PageNoticesPlace, PageScope, ReadState, TabMemory, UnsavedProvider, useUnsavedStore } from '@polyforge/ui/kit/components';
import type { DetailFrame } from '@polyforge/ui/kit/components';
import { ConfirmDialog, EmptyState } from '@polyforge/ui/kit/components';
import { useResolvedTheme } from '@polyforge/ui/kit/theme';
import './settings-view.css';
import type { SettingsProps } from '@polyforge/ui/models';

const placeKey = (place?: SettingsPlace) => place ? JSON.stringify(place) : '';
const pageLabel = (label: string) => /^[A-Za-z]/.test(label) ? `${label} 设置` : `${label}设置`;
const backTo = (label: string) => /^[A-Za-z]/.test(label) ? `返回 ${label}` : `返回${label}`;

export function SettingsView(props: SettingsProps) {
  return props.open ? <LazySettings key={placeKey(props.place)} props={props} /> : null;
}

type Nav = typeof import('./settings/nav.tsx');
const LazySettings = lazyView(() => import('./settings/nav.tsx').then(nav => ({ props }: { props: SettingsProps }) =>
  <SettingsDialog nav={nav} props={props} />), ({ props }, failed) => <SettingsFrame props={props} failed={failed} />);

function SettingsFrame({ props, failed }: { props: SettingsProps; failed: boolean }) {
  const { onClose } = props;
  const shownTheme = useResolvedTheme(props.preferences?.theme);
  const phone = usePhone();
  const dialog = useRef<HTMLDialogElement>(null);
  const closing = useRef(false);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    // The opener gets the focus back before SettingsDialog notes it as its own.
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

type At = { page: SettingsPage; target: SettingsTarget; visits: Readonly<Record<string, number>>; list: boolean; detail: boolean };

function SettingsDialog({ nav, props }: { nav: Nav; props: SettingsProps }) {
  const { landingPage, navPage, settingsPageOf, visibleNav } = nav;
  const { onClose, onNavigate, onShown, workstation } = props;
  const shownTheme = useResolvedTheme(props.preferences?.theme);
  const phone = usePhone();
  const groups = visibleNav(props, phone);
  const projects = nav.useProjectList(Boolean(props.workstation?.connected) && !phone);
  const unsaved = useUnsavedStore();
  const held = useRef(unsaved);
  held.current = unsaved;
  useEffect(() => registerRefreshParticipant({ id: '设置', dirty: () => Boolean(held.current.keys.length || held.current.texts.length) }), []);
  const [leaving, setLeaving] = useState<{ label: string; keys: readonly string[]; texts: readonly string[]; go: () => void }>();
  function leave(label: string, keys: readonly string[], go: () => void) {
    if (keys.length || unsaved.texts.length) setLeaving({ label, keys, texts: unsaved.texts, go });
    else go();
  }
  const close = () => leave('关闭设置', unsaved.keys, onClose);
  const [at, setAt] = useState<At>(() => {
    const { page: remembered, ...target } = props.place ?? {};
    const page = remembered === undefined ? undefined : settingsPageOf(remembered) ?? landingPage(undefined, groups).id;
    return { page: page ?? landingPage(undefined, groups).id, target, visits: {}, list: page === undefined,
      detail: page !== undefined && Boolean(landingPage(page, groups).detail?.(target)) };
  });
  const [object, setObject] = useState<string>();
  const [headActions, setHeadActions] = useState<HTMLDivElement | null>(null);
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const categories = useRef<HTMLElement>(null);
  const navigated = useRef(false);
  const left = useRef(false);
  const closing = useRef(false);
  const hosts = nav.useClientWorkstations();
  const [tabMemory] = useState(() => new Map<string, string>());
  const menu = phone ? undefined : nav.desktopMenu(props, groups, projects, at.target, hosts);
  const { page, target } = menu ? nav.desktopPlace(at.page, at.target, menu) : at;
  const row = landingPage(page, groups);
  const listing = phone && at.list;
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

  useEffect(() => { onShown?.(listing ? undefined : at.page); }, [listing, at.page]);
  useEffect(() => { if (!listing && !desktopOnly && row.remember !== false) onNavigate?.(row.id); }, [row.id, listing, desktopOnly]);

  useLayoutEffect(() => {
    if (!navigated.current) return;
    if (listing) {
      categories.current?.querySelector<HTMLElement>(`[data-settings-page="${row.id}"]`)?.focus();
      return;
    }
    scroll.current?.scrollTo(0, 0);
    if (phone && left.current) {
      left.current = false;
      const object = scroll.current?.querySelector<HTMLElement>('.pf-settings-page:not([hidden]) [aria-pressed="true"]');
      if (object) {
        object.focus();
        return;
      }
    }
    const shown = phone ? dialog.current : scroll.current?.querySelector('.pf-settings-page:not([hidden])');
    const target = shown?.querySelector(phone ? '.pf-settings-head h2' : '.pf-settings-page-head h2');
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
  }, [at]);

  useEffect(() => {
    const { focus, section } = at.target;
    const root = scroll.current;
    if ((!focus && !section) || !root) return;
    const selector = focus ? `[data-settings-target="${focus}"]` : `[data-settings-section="${CSS.escape(section!)}"]`;
    const reach = () => {
      const found = root.querySelector('.pf-settings-page:not([hidden])')?.querySelector<HTMLElement>(selector);
      if (!found) return false;
      found.scrollIntoView({ block: 'center' });
      if (focus) (found.matches('input, textarea, select, button, [tabindex]') ? found
        : found.querySelector<HTMLElement>('input, textarea, select, button'))?.focus({ preventScroll: true });
      return true;
    };
    if (reach()) return;
    const watch = new MutationObserver(() => { if (reach()) watch.disconnect(); });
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
  function pick(page: SettingsPage, target: SettingsTarget = {}) {
    navigated.current = false;
    scroll.current?.scrollTo(0, 0);
    setAt(previous => ({ page, target, visits: previous.visits, list: false, detail: false }));
  }
  function select(page: SettingsPage, target?: SettingsTarget) {
    pick(page, target);
    navigated.current = true;
  }
  const asking = (show: typeof pick) => (to: SettingsPage, place: SettingsTarget = {}) =>
    to === page && place.cell === target.cell && place.project === target.project ? show(to, place) : leave('离开', [], () => show(to, place));

  function back() {
    if (!phone || listing) {
      close();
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

  const leaveObject = useCallback(() => {
    navigated.current = true;
    setAt(previous => previous.detail ? { ...previous, target: {}, detail: false } : previous);
  }, []);
  const enterObject = useCallback(() => {
    navigated.current = true;
    setAt(previous => previous.detail ? previous : { ...previous, detail: true });
  }, []);
  const keptLevel = useMemo<DetailFrame>(() => ({ list: false, detail: false, open: () => {}, close: () => {}, name: () => {} }), []);
  const level = useMemo<DetailFrame>(() => phone ? { list: !listing && !at.detail, detail: deeper, open: enterObject,
    close: leaveObject, name: setObject } : keptLevel, [phone, listing, at.detail, deeper, enterObject, leaveObject, keptLevel]);

  const rows = groups.flatMap(group => group.pages);
  const kept = rows.filter(item => item.keep && (listing || mountOf(item) !== mountOf(row)));
  const mounted = listing ? kept : [row, ...kept];
  const read = desktopOnly ? undefined : row.read?.(props);
  const group = desktopOnly ? nav.settingsNav.find(item => item.pages.includes(desktopOnly)) : groups.find(item => item.pages.includes(row));
  const notices = <PageNotices notices={[
    ...(desktopOnly ? [] : row.notices?.(props) ?? []),
    read && (read.loading || read.error) ? { id: 'read', tone: read.error ? 'error' : 'note', role: 'note',
      content: <ReadState loading={read.loading} error={read.error} what="主机设置"
        onRetry={props.onRefreshSettings && (() => void props.onRefreshSettings?.())} /> } : undefined,
  ]} />;
  function pageSection(item: SettingsNavPage) {
    const active = !listing && item === row;
    const mount = mountOf(item);
    return <section key={`${mount}:${workstation?.id ?? ''}:${at.visits[mount] ?? 0}`} className="pf-settings-page"
      aria-label={pageLabel(active ? row.label : item.label)} hidden={!active}>
      <FrameTitle value={phone && active ? deeper ? object : row.label : undefined}>
        <FrameActions value={phone && active ? headActions : null}>
          <DetailFrameProvider value={active ? level : keptLevel}>
            <PageNoticesPlace value={active && !phone ? notices : undefined}><PageScope value={(active ? row : item).scope}>
              {item.render({ props, page: active ? row.id : item.id, active,
                target: mountOf(row) === mount ? target : {}, navigate: asking(navigate), projects, select: asking(select) })}
            </PageScope></PageNoticesPlace>
          </DetailFrameProvider>
        </FrameActions>
      </FrameTitle>
    </section>;
  }
  return <dialog className="pf-settings" data-view={row.id} data-theme={shownTheme} data-phone={phone || undefined}
    ref={dialog} aria-labelledby={phone ? undefined : titleId} aria-label={phone ? '设置' : undefined}
    onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}
    // React bubbles a nested dialog's cancel here. A cancel the browser will not let be kept closes the dialog anyway.
    onCancel={event => { if (event.target !== event.currentTarget || !event.cancelable) return; event.preventDefault(); back(); }}
    onClose={event => {
      if (event.target !== event.currentTarget || closing.current) return;
      if (unsaved.keys.length || unsaved.texts.length) event.currentTarget.showModal();
      close();
    }}>
    {phone ? <header className="pf-settings-head">
      <Button icon={<Icon name="back" />} kind="icon" aria-label={listing ? '关闭设置' : deeper ? backTo(row.label) : '返回设置列表'} onClick={back} />
      <div className="pf-settings-head-title">
        <h2 id={titleId} tabIndex={-1} data-settings-focus>{listing ? '设置' : desktopOnly ? desktopOnly.label : deeper ? object : row.label}</h2>
        {!listing && <small>{settingsPath(...group?.title ? [group.title] : [], ...deeper ? [row.label] : [])}</small>}
      </div>
      {!listing && !desktopOnly && <div className="pf-settings-head-actions" ref={setHeadActions} />}
    </header> : <header className="pf-settings-head">
      <h2 id={titleId} tabIndex={-1} data-settings-focus><Icon name="settings" />设置</h2>
      <Button icon={<Icon name="close" />} kind="icon" size="small" aria-label="关闭设置" onClick={close} />
    </header>}
    <div className="pf-settings-layout">
      <nav className="pf-settings-categories" aria-label="设置分类" ref={categories} hidden={phone && !listing}>
        {phone ? groups.map(group => <NavGroup key={group.id} title={group.title}>
          {group.pages.map(item => {
            const summary = item.summary?.(props);
            return <button key={item.id} type="button" data-settings-page={item.id} aria-label={item.label}
              aria-describedby={summary ? `${titleId}-${item.id}` : undefined} onClick={() => navigate(item.id)}>
              {item.label}{summary && <small id={`${titleId}-${item.id}`} className="pf-settings-nav-summary">{summary}</small>}
              <span className="pf-settings-nav-go"><Icon name="chevron" /></span>
            </button>;
          })}
        </NavGroup>) : menu && <nav.DesktopMenu menu={menu} page={page} target={target} pick={asking(pick)} />}
      </nav>
      <div className="pf-settings-content" ref={scroll} hidden={listing}>
        {phone && notices}
        {desktopOnly ? <>
          <section className="pf-settings-page" aria-label={pageLabel(desktopOnly.label)}>
            <EmptyState className="pf-settings-desktop-only">{desktopOnlyText}</EmptyState>
          </section>
          {kept.map(pageSection)}
        </> : <TabMemory value={tabMemory}><UnsavedProvider value={unsaved}>{mounted.map(pageSection)}</UnsavedProvider></TabMemory>}
      </div>
    </div>
    {leaving && <ConfirmDialog danger title={`${[leaving.keys.length && '新密钥', leaving.texts.length && '修改'].filter(Boolean).join('和')}还没保存`}
      confirmLabel={leaving.label} cancelLabel="回去保存" onCancel={() => setLeaving(undefined)}
      onConfirm={() => { setLeaving(undefined); leaving.go(); }}
      message={<>{leaving.keys.length > 0 && <p>{leaving.keys.join('、')}的新密钥关掉就看不到了。</p>}
        {leaving.texts.length > 0 && <p>{leaving.texts.join('、')}里没保存的字会丢。</p>}</>} />}
  </dialog>;
}

function NavGroup({ title, children }: { title?: string; children: ReactNode }) {
  const titleId = useId();
  return <div className="pf-settings-nav-group" role="group" aria-labelledby={title ? titleId : undefined}>
    {title && <div id={titleId} className="pf-settings-nav-title">{title}</div>}
    {children}
  </div>;
}
