import { useLayoutEffect, useRef } from 'react';
import type { ComponentType, ReactNode } from 'react';
import type { Workspace } from '@polyforge/contract';
import { placePopover, projectsIn, roveFocus } from './menu.ts';
export { projectsIn };
import './menu-popup.css';

export type MenuPopupProps = {
  id?: string;
  anchor: HTMLElement;
  label: string;
  className?: string;
  prefer?: 'below';
  align?: 'end';
  onClose: (reason?: 'escape') => void;
  children: ReactNode;
};

export function MenuPopup({ id, anchor, label, className, prefer, align, onClose, children }: MenuPopupProps) {
  const popup = useRef<HTMLDivElement>(null);
  const items = () => [...popup.current!.querySelectorAll<HTMLElement>('[role="menuitem"]:enabled')];
  useLayoutEffect(() => {
    const close = placePopover(popup.current!, anchor, { gap: 4, maxWidth: 260, maxHeight: 520, prefer, align });
    items()[0]?.focus({ preventScroll: true });
    return close;
  }, [anchor, prefer, align]);
  const classes = className ? `pane-new-session-menu ${className}` : 'pane-new-session-menu';
  return <div ref={popup} id={id} popover="auto" role="menu" aria-label={label} className={classes}
    onKeyDown={event => {
      if (event.key !== 'Escape') return void roveFocus(event, items());
      event.preventDefault();
      event.stopPropagation();
      onClose('escape');
    }}
    onToggle={event => {
      if (event.newState === 'closed') onClose();
    }}>{children}</div>;
}

export type MenuIcon = ComponentType<{ name: 'session' | 'agent' | 'folder' | 'settings' | 'search' }>;

export type MenuRowProps = {
  icon?: MenuIcon;
  name: 'session' | 'agent' | 'folder' | 'settings';
  title: string;
  tags?: ReactNode;
  note?: string;
  run?: () => void;
  expanded?: boolean;
};

export function MenuRow({ icon: Icon, name, title, tags, note, run, expanded }: MenuRowProps) {
  return <button type="button" role="menuitem" className="shell-button" aria-expanded={expanded} disabled={!run} onClick={run}>
    {Icon && <Icon name={name} />}<span>
      <span className="agent-menu-title"><strong>{title}</strong>{tags}</span>
      {note && <small>{note}</small>}
    </span></button>;
}

export function ProjectRows({ icon, workspaces, bare, row }: {
  icon?: MenuIcon;
  workspaces: readonly Workspace[];
  bare?: boolean;
  row: (cwd: string, project?: string) => { note?: string; run?: () => void };
}) {
  return workspaces.map(workspace => {
    const { path, name } = workspace;
    const projects = projectsIn(workspace);
    return <div key={path} role="group" aria-label={name}>
      {!bare && <h3 aria-hidden="true">{name}</h3>}
      {projects.map(({ key, name }) => <MenuRow key={key} icon={icon} name="folder" title={name} {...row(path, key)} />)}
      {!projects.length && <MenuRow icon={icon} name="folder" title="就在这个工作空间" {...row(path)} />}
    </div>;
  });
}
