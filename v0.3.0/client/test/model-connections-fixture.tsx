import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SettingsOnboarding, SettingsView, useWorkstationSettings } from '../src/renderer/SettingsView.tsx';
import type { SettingsWorkstationInput } from '../src/renderer/SettingsView.tsx';
import { useWorkstationConnections } from '../src/renderer/settings/workstation-connections-client.ts';

// The workstations the add form opens, read by the spec. The first attempt fails like an unreachable workstation.
const opened: SettingsWorkstationInput[] = [];
Object.assign(window, { openedWorkstations: opened });
async function openWorkstation(input: SettingsWorkstationInput) {
  opened.push(input);
  if (opened.length === 1) throw new Error(`无法连接 ${input.address}`);
}

// The E-lane wiring App.tsx takes at integration: every connection callback plus the onboarding guide.
// ?page=workstation-add opens the desktop client's add-workstation form instead.
function Fixture() {
  const connections = useWorkstationConnections(location.origin, true);
  const settings = useWorkstationSettings(location.origin, true);
  const [settingsPage, setSettingsPage] = useState<'models' | 'workstation' | 'workstation-add'>(
    new URLSearchParams(location.search).get('page') === 'workstation-add' ? 'workstation-add' : 'models');
  const [onboarding, setOnboarding] = useState(false);
  return <>
    <SettingsView open initialPage={settingsPage} onClose={() => {}} connections={connections.rows}
      workstation={{ id: 'fixture', name: '连接 Fixture', address: location.origin, connected: true }}
      piAuthorizations={settings.piAuthorizations}
      onRefreshSettings={() => { settings.onRefreshSettings?.(); connections.refresh(); }}
      onAddConnection={connections.onAddConnection}
      onEditConnection={connections.onEditConnection}
      onTestConnection={connections.onTestConnection}
      onAddModel={connections.onAddModel}
      onSetModelMetadata={connections.onSetModelMetadata}
      onSetModelEnabled={connections.onSetModelEnabled}
      onSetProviderKey={connections.onSetProviderKey}
      onConnectWorkstation={openWorkstation}
      onOpenOnboarding={() => setOnboarding(true)} />
    <SettingsOnboarding open={onboarding} onClose={() => setOnboarding(false)} progress={{ workstation: true }}
      onOpenWorkstation={() => setSettingsPage('workstation')} onManageConnections={() => setSettingsPage('models')} />
  </>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
