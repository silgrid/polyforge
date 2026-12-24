// 「添加远程主机」, the page's and the launcher's: one dialog with the SSH wizard and the form for a running host as tabs.
import { useState } from 'react';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { Dialog, PageTabs } from '@polyforge/ui/kit/components';
import type { ClientHosts } from '../client-workstations.ts';
import { NativeRemoteDialog } from './NativeRemoteDialog.tsx';
import type { NativeRemoteDialogProps, WizardStage } from './NativeRemoteDialog.tsx';
import { WorkstationDialog } from './WorkstationDialog.tsx';

const { dialog: copy, wizard: wizardCopy } = WORKSTATION_COPY;
const tabs = [{ id: 'ssh', label: copy.tabs.ssh }, { id: 'existing', label: copy.tabs.existing }] as const;

export type AddHostDialogProps = {
  /** The saved hosts, for 「连接已有主机」; without them it is a saved host's wizard. */
  hosts?: ClientHosts;
  /** 「通过 SSH」; an app without native install has none. */
  wizard?: Omit<NativeRemoteDialogProps, 'onClose' | 'onStage'>;
  onAdded?(): void;
  onClose(): void;
};

/** With both parts, tabs choose one until the wizard is logged in; the other stays mounted, so what was typed stays. */
export function AddHostDialog({ hosts, wizard, onAdded, onClose }: AddHostDialogProps) {
  const [tab, setTab] = useState<'ssh' | 'existing'>('ssh');
  const [stage, setStage] = useState<WizardStage>('login');
  const [busy, setBusy] = useState(false);
  const tabbed = hosts !== undefined && wizard !== undefined && stage !== 'connected';
  const shown = wizard ? tab : 'existing';
  const panel = (index: 0 | 1) => ({ className: 'native-wizard-body', hidden: shown !== tabs[index].id,
    ...(tabbed && { role: 'tabpanel', 'aria-label': tabs[index].label }) });
  return <Dialog title={hosts ? copy.addTitle : wizardCopy.title} size={wizard ? 'large' : 'medium'} onClose={onClose}>
    {tabbed && <PageTabs label={copy.addTitle} tabs={tabs} value={tab} disabled={busy || stage === 'connecting'} onChange={setTab} />}
    {wizard && <div {...panel(0)}><NativeRemoteDialog {...wizard} onStage={setStage} onClose={onClose} /></div>}
    {hosts && <div {...panel(1)}><WorkstationDialog hosts={hosts} onBusy={setBusy} onAdded={onAdded} onClose={onClose} /></div>}
  </Dialog>;
}
