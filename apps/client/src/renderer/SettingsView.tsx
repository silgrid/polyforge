import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { landingPage, visibleNav } from './settings/nav.tsx';
import type { SettingsNavPage } from './settings/nav.tsx';
import type { SettingsPage, SettingsPlace, SettingsTarget, SettingsViewProps } from './settings/types.ts';
import { Button, Icon, PageNotices, ReadState } from './settings/ui.tsx';
import { useResolvedTheme } from './ui/theme.ts';
import './settings-view.css';

export type * from './settings/types.ts';
export { SettingsOnboarding } from './settings/SettingsOnboarding.tsx';
export { useWorkstationSettings } from './settings/workstation-settings-client.ts';
export { settingsPageOf } from './settings/nav.tsx';

/** A place as a key: the dialog opens again at a new one. */
const placeKey = (place?: SettingsPlace) => place ? JSON.stringify(place) : '';
/** A label after Chinese text: a space before one that starts with a Latin letter. */
const pageLabel = (label: string) => /^[A-Za-z]/.test(label) ? `${label} 设置` : `${label}设置`;

/** Keep this component mounted; set open to false in onClose. See SettingsViewProps for data ownership. */
export function SettingsView(props: SettingsViewProps) {
  return props.open ? <SettingsDialog key={placeKey(props.place)} props={props} /> : null;
}

/**
 * The page shown and where on it; `visits` counts, per mount, the navigations naming a place on it: each mounts that
 * page afresh at its place.
 */
type At = { page: SettingsPage; target: SettingsTarget; visits: Readonly<Record<string, number>> };

/**
 * The dialog: its title and ×, the grouped navigation on the left (settings/nav.tsx), the page on the right with one
 * notice place atop it. Every change saves where it is made (its row's ✓), so there is no footer and no 「完成」:
 * × and Esc close it (owner Q10).
 */
function SettingsDialog({ props }: { props: SettingsViewProps }) {
  const { onClose, onNavigate, workstation } = props;
  // The page's own root carries the theme in App; a fixture without App gets it from here.
  const shownTheme = useResolvedTheme(props.preferences?.theme);
  const groups = visibleNav(props);
  // The page asked for stays asked for: one listed only once a read answers (AIHub › 用户 for an admin) shows then;
  // until it is listed, landingPage gives the page standing in for it.
  const [at, setAt] = useState<At>(() => {
    const { page, ...target } = props.place ?? {};
    return { page: page ?? landingPage(undefined, groups).id, target, visits: {} };
  });
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const navigated = useRef(false);
  const row = landingPage(at.page, groups);
  const mountOf = (page: SettingsNavPage) => page.mount ?? page.id;

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const opener = document.activeElement;
    element.showModal();
    element.querySelector<HTMLElement>('[data-settings-focus]')?.focus({ preventScroll: true });
    return () => {
      element.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  // Each page shown, the one this dialog opens on included, is the one it opens on next time (S17).
  useEffect(() => { onNavigate?.(row.id); }, [row.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    if (!navigated.current) return;
    scroll.current?.scrollTo(0, 0);
    const shown = scroll.current?.querySelector('.pf-settings-page:not([hidden])');
    const target = shown?.querySelector('.pf-settings-page-head h2');
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
  }, [at]);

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
    if (page === at.page && !placed) return;
    navigated.current = true;
    const mount = mountOf(landingPage(page, groups));
    setAt(previous => ({ page, target, visits: placed ? { ...previous.visits, [mount]: (previous.visits[mount] ?? 0) + 1 } : previous.visits }));
  }

  // The page shown, and those kept mounted while hidden; rows sharing a mount render as one.
  const rows = groups.flatMap(group => group.pages);
  const mounted = [row, ...rows.filter(item => item.keep && mountOf(item) !== mountOf(row))];
  const read = row.read?.(props);
  return <dialog className="pf-settings" data-view={row.id} data-theme={shownTheme}
    ref={dialog} aria-labelledby={titleId} onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}
    // React bubbles a nested dialog's cancel here; Escape in an edit dialog closes only that dialog.
    onCancel={event => { if (event.target !== event.currentTarget) return; event.preventDefault(); onClose(); }}>
    <header className="pf-settings-head">
      <h2 id={titleId} tabIndex={-1} data-settings-focus><Icon name="settings" />设置</h2>
      <Button icon={<Icon name="close" />} kind="icon" size="small" aria-label="关闭设置" onClick={onClose} />
    </header>
    <div className="pf-settings-layout">
      <nav className="pf-settings-categories" aria-label="设置分类">
        {groups.map(group => <NavGroup key={group.id} title={group.title}>
          {group.pages.map(page => <button key={page.id} type="button" aria-current={page.id === row.id ? 'page' : undefined}
            onClick={() => navigate(page.id)}><Icon name={page.icon} />{page.label}</button>)}
        </NavGroup>)}
      </nav>
      <div className="pf-settings-content" ref={scroll}>
        <PageNotices notices={[
          props.issues?.station ? { id: 'station', tone: 'error', role: 'note', content: props.issues.station } : undefined,
          ...row.notices?.(props) ?? [],
          read && (read.loading || read.error) ? { id: 'read', tone: read.error ? 'error' : 'note',
            content: <ReadState loading={read.loading} error={read.error} what="主机设置"
              onRetry={props.onRefreshSettings && (() => void props.onRefreshSettings?.())} /> } : undefined,
        ]} />
        {mounted.map(page => {
          const active = page === row;
          const mount = mountOf(page);
          return <section key={`${mount}:${workstation?.id ?? ''}:${at.visits[mount] ?? 0}`} className="pf-settings-page"
            aria-label={pageLabel(active ? row.label : page.label)} hidden={!active}>
            {page.render({ props, page: active ? row.id : page.id, active,
              target: mountOf(row) === mount ? at.target : {}, navigate })}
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
