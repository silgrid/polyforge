import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { releasesUrl } from '../../shared/client-app-bridge.ts';
import { installAppUpdate, useUpdateNews } from '../update-watch.ts';
import { Button } from '@polyforge/ui/kit/components';
import './settings-version.css';

// The host updates through the update card (NativeHostUpdateCard.tsx); the Mac app checks and installs itself from its
// menu, and its newer release shows here.
type Props = {
  /**
   * The rail's brand: its class, accessible name, description (the newer-version mark's words, update-watch.ts),
   * tooltip (the folded rail shows no name) and content. The popover opens left-aligned under it.
   */
  trigger: { className: string; label: string; description?: string; title?: string; children: ReactNode };
};

/** What a click outside may have focused instead: then focus stays there. */
const controls = 'a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';

/**
 * The rail's brand: opens the version popover under it. Esc, the button, a click outside, focus moving elsewhere or the
 * window losing focus closes it; focus goes back to the button unless another control took it.
 */
export function SettingsVersionPopover({ trigger: custom }: Props) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  /** Left-aligned under the trigger, inside the window. */
  function place() {
    const button = trigger.current?.getBoundingClientRect();
    const element = popup.current;
    if (!button || !element) return;
    element.style.top = `${button.bottom + 6}px`;
    // Only the trigger's left edge: settings-version.css keeps it 8px inside the window by its own width, the one source
    // of that width (it is not laid out yet here, before it shows).
    element.style.setProperty('--pf-version-left', `${button.left}px`);
    element.style.maxHeight = `${Math.max(160, window.innerHeight - button.bottom - 14)}px`;
  }

  // It follows the button: on scroll and resize, and after a render that moved it (a status line shown above it).
  useLayoutEffect(() => { if (open) place(); });
  useEffect(() => {
    if (!open) return;
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [open]);

  // popover="auto" closes only on Esc and on a click this page sees outside it. It also closes when focus goes anywhere
  // else (Tab, the terminal), when the window loses focus (another app, an iframe), and on any pointer press outside,
  // seen in the capture phase so no handler can stop it. The button toggles it itself.
  useEffect(() => {
    if (!open) return;
    const element = popup.current;
    const elsewhere = (target: EventTarget | null) =>
      !(target instanceof Node && (element?.contains(target) || trigger.current?.contains(target)));
    const close = () => { if (element?.matches(':popover-open')) element.hidePopover(); };
    const pointer = (event: PointerEvent) => { if (elsewhere(event.target)) close(); };
    const focus = (event: FocusEvent) => { if (elsewhere(event.target)) close(); };
    document.addEventListener('pointerdown', pointer, true);
    document.addEventListener('focusin', focus, true);
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('pointerdown', pointer, true);
      document.removeEventListener('focusin', focus, true);
      window.removeEventListener('blur', close);
    };
  }, [open]);

  return <>
    <button ref={trigger} type="button" className={custom.className} aria-label={custom.label}
      aria-description={custom.description} title={custom.title} popoverTarget={id}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={id}>{custom.children}</button>
    {/* Focusable itself, so a click on its text keeps focus inside it rather than on a focusable ancestor outside. */}
    <div ref={popup} id={id} className="pf-version" data-align="start" popover="auto" role="dialog"
      aria-labelledby={`${id}-title`} tabIndex={-1}
      onBeforeToggle={event => {
        if (event.newState !== 'open') return;
        place();
        // The panel mounts before the popover shows.
        flushSync(() => setOpen(true));
      }}
      onToggle={event => {
        if (event.newState === 'open') return;
        setOpen(false);
        const focused = document.activeElement;
        if (!focused || event.currentTarget.contains(focused) || !focused.matches(controls)) trigger.current?.focus();
      }}>
      {open && <VersionPanel titleId={`${id}-title`} />}
    </div>
  </>;
}

function VersionPanel({ titleId }: { titleId: string }) {
  // The Mac app's own newer release (update-watch.ts): one line and the menu's 「检查更新…」.
  const { app } = useUpdateNews();
  return <>
    <header className="pf-version-head"><h2 id={titleId}>Polyforge</h2></header>
    {app && <div className="pf-version-app">
      <p>Polyforge 应用 {app} 可以安装了</p>
      <Button size="small" onClick={installAppUpdate}>安装…</Button>
    </div>}
    <a className="pf-version-releases" href={releasesUrl} target="_blank" rel="noopener noreferrer"><GitHubMark />查看发布</a>
  </>;
}

/** GitHub's mark (Primer octicon mark-github, 16px), in the text colour. */
function GitHubMark() {
  return <svg className="pf-settings-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0c4.42 0 8 3.58 8 8a8.01 8.01 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82a7.6 7.6 0 0 0-4 0c-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A8 8 0 0 1 0 8c0-4.42 3.58-8 8-8Z" /></svg>;
}
