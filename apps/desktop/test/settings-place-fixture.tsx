import { useEffect, useState } from 'react';
import { ConfigSections } from '../src/renderer/pages/ConfigSections.tsx';
import { createRoot } from 'react-dom/client';
import { installMobileShell } from '@polyforge/ui/kit/browser';
import { useWorkstationSettings } from '@polyforge/ui/settings/read';
import { SettingsView } from '../src/renderer/SettingsView.tsx';
import { StepStrip, stepUsesSession } from '@polyforge/ui/workflow';
import type { SettingsPlace, SettingsViewProps } from '@polyforge/ui/settings';
import { useUsersAccess } from '@polyforge/ui/hub';
import '../src/renderer/style.css';

// 设置 opened at the page's `place` query (JSON), as App opens it with openSettings(page, target). As App, the page installs
// the phone apps' shell (a spec's fake bridge makes it a phone app with a back button); closing 设置 leaves 「设置已关闭」.
const place = JSON.parse(new URLSearchParams(location.search).get('place') ?? '{}') as SettingsPlace;
installMobileShell();

function Fixture() {
  const settings = useWorkstationSettings(location.origin, true);
  const usersAccess = useUsersAccess(location.origin, true);
  const [open, setOpen] = useState(true);
  const [saved, record] = useState('');
  const [workspaces, setWorkspaces] = useState<SettingsViewProps['workspaces']>();
  useEffect(() => { fetch('/api/workspaces').then(response => response.ok ? response.json() : undefined)
    .then(setWorkspaces, () => undefined); }, []);
  return <ConfigSections.Provider value={{ host: { snapshot: { value: { socket: '/tmp/pf-fixture.sock' }, cas: 'fixture-host' } },
    ...(place.section === 'config' ? { hubs: { team: {
      snapshot: { value: { server: 'https://team.example.test' }, cas: 'fixture-team' },
      update: async (...args) => record(JSON.stringify(['team', ...args])),
    } } } : {}) }}>
    {place.section === 'config' && <output>{saved}</output>}
    <SettingsView {...settings} usersAccess={usersAccess} workspaces={workspaces} open={open} place={place} onClose={() => setOpen(false)}
      renderLaneGraph={props => <StepStrip {...props} />}
      stepUsesSession={stepUsesSession}
      onSignOut={() => setOpen(false)}
      workstation={{ id: 'fixture', name: 'Fixture', address: location.origin, connected: true }} />
    {!open && <p role="status">设置已关闭</p>}
  </ConfigSections.Provider>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
