import { createRoot } from 'react-dom/client';
import { SettingsView } from '../src/renderer/SettingsView.tsx';
import { useWorkstationConnections, useWorkstationSettings } from '@polyforge/ui/settings/read';
import { ToastHost } from '@polyforge/ui/kit/components';
import '../src/renderer/style.css';

// Wired as App.tsx wires it: every connection callback, and 入门 with its first step done.
function Fixture() {
  const connections = useWorkstationConnections(location.origin, true);
  const settings = useWorkstationSettings(location.origin, true);
  return <>
    <SettingsView open place={{ page: 'models' }} onClose={() => {}} connections={connections.rows}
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
      onboarding={{ workstation: true }} />
    <ToastHost />
  </>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
