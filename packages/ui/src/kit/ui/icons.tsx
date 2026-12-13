/** Glyphs the shared components draw themselves, and the few several features draw alike; features keep their own icon sets. */
export function CloseIcon() {
  return <svg className="desktop-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>;
}

/** The workspace glyph of an empty state that asks for a workspace (a folder, as the sidebar's workspace rows). */
export function WorkspaceIcon() {
  return <svg className="desktop-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M1.8 4.2h4.3l1.4 1.5h6.7v7.1H1.8z" /></svg>;
}

// The work pages' arrows (16 grid), drawn once for every feature (CU11). A family passes its own class and stroke so the
// arrow keeps its row's weight: the work pages' 1.3 (default), the shell's 1.25, the session's 1.6 on a 24 grid (16/24).
type ArrowProps = { className?: string; strokeWidth?: number };
const arrow = (path: string) => function Arrow({ className = 'shell-icon', strokeWidth = 1.3 }: ArrowProps) {
  return <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={strokeWidth}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path} /></svg>;
};
/** 返回, 返回列表, 从此处编辑. */
export const BackIcon = arrow('M13.5 8h-11m0 0 4.5-4.5M2.5 8 7 12.5');
/** 完整工单, 打开运行工单, 在任务页查看. */
export const NextIcon = arrow('M2.5 8h11m0 0L9 3.5M13.5 8 9 12.5');
