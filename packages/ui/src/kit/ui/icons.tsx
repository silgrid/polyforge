export function CloseIcon() {
  return <svg className="desktop-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>;
}

export function WorkspaceIcon() {
  return <svg className="desktop-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M1.8 4.2h4.3l1.4 1.5h6.7v7.1H1.8z" /></svg>;
}

type ArrowProps = { className?: string; strokeWidth?: number };
const arrow = (path: string) => function Arrow({ className = 'shell-icon', strokeWidth = 1.3 }: ArrowProps) {
  return <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={strokeWidth}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path} /></svg>;
};
export const BackIcon = arrow('M13.5 8h-11m0 0 4.5-4.5M2.5 8 7 12.5');
export const DownIcon = arrow('m4 6 4 4 4-4');
export const CheckIcon = arrow('m3.2 8.3 3 3 6.6-6.6');
export const NextIcon = arrow('M2.5 8h11m0 0L9 3.5M13.5 8 9 12.5');

export const paneFoldPaths = {
  foldLeft: 'M2 2.5h12v11H2zM6 2.5v11M11 6 9 8l2 2',
  unfoldLeft: 'M2 2.5h12v11H2zM6 2.5v11M9 6l2 2-2 2',
  foldRight: 'M2 2.5h12v11H2zM10 2.5v11M5 6l2 2-2 2',
  unfoldRight: 'M2 2.5h12v11H2zM10 2.5v11M7 6 5 8l2 2',
} as const;

export function PaneFoldIcon({ side, collapsed, className = 'shell-icon', strokeWidth = 1.25 }: {
  side: 'left' | 'right';
  collapsed: boolean;
  className?: string;
  strokeWidth?: number;
}) {
  const path = side === 'right'
    ? (collapsed ? paneFoldPaths.unfoldRight : paneFoldPaths.foldRight)
    : (collapsed ? paneFoldPaths.unfoldLeft : paneFoldPaths.foldLeft);
  return <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={strokeWidth}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path} /></svg>;
}
