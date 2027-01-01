import { useEffect, useRef } from 'react';
import type { ComponentProps } from 'react';
import type { Session } from '@polyforge/contract';
import { call } from '@polyforge/ui/kit/browser';
import { SessionPanel } from '@polyforge/ui/session/pane';
import { latestRead } from '../latest-read.ts';

export type EditingSessionBaseProps = Omit<
  ComponentProps<typeof SessionPanel>,
  'sessionId' | 'onSettled' | 'onActivity' | 'label' | 'showLocation'
> & {
  session: Session;
};

export function EditingSessionSlot({
  title,
  onBusy,
  onRefresh,
  onList,
  statusTick,
  ...props
}: EditingSessionBaseProps & {
  title: string;
  statusTick?: number;
  onBusy: (busy: boolean) => void;
  onRefresh: () => void;
  onList?: () => void;
}) {
  const serial = useRef(0);
  const read = () => {
    const apply = latestRead(serial);
    void call(props.transport, 'status', { key: props.connection.key, id: props.session.id }).then(
      value => apply(() => onBusy(Boolean(value.running || value.awaiting || (value.background ?? 0) > 0))),
      () => apply(() => onBusy(false)),
    );
  };
  useEffect(() => { read(); }, [props.connection.key, props.session.id, statusTick]);
  const typingIn = useRef<{ host: Element; field: HTMLTextAreaElement } | null>(null);
  const onSwitched = (to: string) => {
    const at = document.activeElement;
    if (at instanceof HTMLTextAreaElement) {
      const host = at.closest('aside');
      typingIn.current = host ? { host, field: at } : null;
    } else {
      typingIn.current = null;
    }
    props.onSwitched?.(to);
  };
  useEffect(() => {
    const saved = typingIn.current;
    typingIn.current = null;
    if (!saved || document.activeElement !== document.body) return;
    const box = saved.host.querySelector('textarea');
    if (!box) return;
    box.focus({ preventScroll: true });
    box.setSelectionRange(saved.field.selectionStart, saved.field.selectionEnd, saved.field.selectionDirection);
  }, [props.session.id]);
  return <SessionPanel
    {...props}
    sessionId={props.session.id}
    session={{ ...props.session, title }}
    label={title}
    showLocation={false}
    onSwitched={onSwitched}
    onSettled={() => {
      read();
      onRefresh();
    }}
    onActivity={() => {
      read();
      onList?.();
    }}
  />;
}
