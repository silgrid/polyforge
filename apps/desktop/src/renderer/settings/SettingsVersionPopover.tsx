import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { copyText } from '@polyforge/ui/kit/browser';
import { Button } from '@polyforge/ui/kit/components';
import { WORKSTATION_COPY } from '../../shared/workstation-copy.ts';
import './settings-version.css';

type Props = {
  trigger: { className: string; label: string; title?: string; children: ReactNode };
  clientVersion?: string;
  hostVersion?: string;
};

const controls = 'a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';

export function SettingsVersionPopover({ trigger: custom, clientVersion, hostVersion }: Props) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  function place() {
    const button = trigger.current?.getBoundingClientRect();
    const element = popup.current;
    if (!button || !element) return;
    element.style.top = `${button.bottom + 6}px`;
    element.style.setProperty('--pf-version-left', `${button.left}px`);
    element.style.maxHeight = `${Math.max(160, window.innerHeight - button.bottom - 14)}px`;
  }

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

  // popover="auto" misses focus going elsewhere (Tab, the terminal), a window that loses focus and a stopped press.
  useEffect(() => {
    if (!open) return;
    const element = popup.current;
    const elsewhere = (target: EventTarget | null) =>
      !(target instanceof Node && (element?.contains(target) || trigger.current?.contains(target)));
    const close = () => { if (element?.matches(':popover-open')) element.hidePopover(); };
    const pointer = (event: PointerEvent) => { if (elsewhere(event.target)) close(); };
    // The clipboard fallback focuses a hidden textarea outside the popover.
    const focus = (event: FocusEvent) => {
      const hidden = event.target instanceof Element && event.target.closest('[aria-hidden="true"]');
      if (!hidden && elsewhere(event.target)) close();
    };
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
      title={custom.title} popoverTarget={id}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={id}>{custom.children}</button>
    <div ref={popup} id={id} className="pf-version" data-align="start" popover="auto" role="dialog"
      aria-labelledby={`${id}-title`} tabIndex={-1}
      onBeforeToggle={event => {
        if (event.newState !== 'open') return;
        place();
        flushSync(() => setOpen(true));
      }}
      onToggle={event => {
        if (event.newState === 'open') return;
        setOpen(false);
        const focused = document.activeElement;
        if (!focused || event.currentTarget.contains(focused) || !focused.matches(controls)) trigger.current?.focus();
      }}>
      {open && <VersionPanel titleId={`${id}-title`} clientVersion={clientVersion} hostVersion={hostVersion} />}
    </div>
  </>;
}

function VersionPanel({ titleId, clientVersion, hostVersion }: { titleId: string; clientVersion?: string; hostVersion?: string }) {
  const copy = WORKSTATION_COPY.version;
  return <>
    <header className="pf-version-head"><h2 id={titleId}>Polyforge</h2></header>
    <div className="pf-version-list">
      {clientVersion && <VersionRow label={copy.client} value={clientVersion} />}
      <VersionRow label={copy.host} value={hostVersion} />
    </div>
  </>;
}

function VersionRow({ label, value }: { label: string; value?: string }) {
  const copy = WORKSTATION_COPY.version;
  const [state, setState] = useState<'copied' | 'failed'>();
  useEffect(() => {
    if (!state) return;
    const timer = setTimeout(() => setState(undefined), 1_500);
    return () => clearTimeout(timer);
  }, [state]);
  return <div className="pf-version-row">
    <span className="pf-version-label">{label}</span>
    <code className="pf-version-value">{value ?? copy.unknown}</code>
    {value && <Button kind="plain" size="small" className="pf-version-copy" aria-label={`${copy.copy}${label}`} title={copy.copy}
      onClick={() => { void copyText(value).then(() => setState('copied'), () => setState('failed')); }}>{copy.copy}</Button>}
    <span className="pf-version-copy-state" role="status" aria-live="polite">
      {state === 'copied' ? copy.copied : state === 'failed' ? copy.copyFailed : ''}
    </span>
  </div>;
}
