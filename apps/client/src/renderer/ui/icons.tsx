/** Glyphs the shared components draw themselves; features keep their own icon sets. */
export function CloseIcon() {
  return <svg className="desktop-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>;
}

/** The workspace glyph of an empty state that asks for a workspace (a folder, as the sidebar's workspace rows). */
export function WorkspaceIcon() {
  return <svg className="desktop-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M1.8 4.2h4.3l1.4 1.5h6.7v7.1H1.8z" /></svg>;
}
