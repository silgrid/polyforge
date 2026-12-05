import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { SettingsOnboarding, SettingsView, useWorkstationSettings } from '../src/renderer/SettingsView.tsx';
import { useWorkstationConnections } from '../src/renderer/settings/workstation-connections-client.ts';
import { ToastHost } from '../src/renderer/ui/index.ts';
// The client's color tokens, so the page looks as in the app (light, or dark under <html data-theme=dark>).
import '../src/renderer/style.css';

// The settings dialog wired as App.tsx wires it: every connection callback plus the onboarding guide.
function Fixture() {
  const connections = useWorkstationConnections(location.origin, true);
  const settings = useWorkstationSettings(location.origin, true);
  const [settingsPage, setSettingsPage] = useState<'models' | 'workstation'>('models');
  const [onboarding, setOnboarding] = useState(false);
  return <>
    <SettingsView open place={{ page: settingsPage }} onClose={() => {}} connections={connections.rows}
      workstation={{ id: 'fixture', name: '连接 Fixture', address: location.origin, connected: true }}
      piAuthorizations={settings.piAuthorizations}
      onRefreshSettings={() => { settings.onRefreshSettings?.(); connections.refresh(); }}
      onAddConnection={connections.onAddConnection}
      onEditConnection={connections.onEditConnection}
      onRemoveConnection={connections.onRemoveConnection}
      onTestConnection={connections.onTestConnection}
      onSetModels={connections.onSetModels}
      onProbeModels={connections.onProbeModels}
      onSetModelMetadata={connections.onSetModelMetadata}
      onSetModelEnabled={connections.onSetModelEnabled}
      onSetProviderKey={connections.onSetProviderKey}
      onOpenOnboarding={() => setOnboarding(true)} />
    <SettingsOnboarding open={onboarding} onClose={() => setOnboarding(false)} progress={{ workstation: true }}
      onOpenWorkstation={() => setSettingsPage('workstation')} onManageConnections={() => setSettingsPage('models')} />
    <ToastHost />
  </>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
