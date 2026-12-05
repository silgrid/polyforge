import { createRoot } from 'react-dom/client';
import { SettingsView, useWorkstationSettings } from '../src/renderer/SettingsView.tsx';
import type { SettingsPlace } from '../src/renderer/SettingsView.tsx';
import { useUsersAccess } from '../src/renderer/settings/users-client.ts';
import '../src/renderer/style.css';

// 设置 opened at a place, as App opens it with openSettings(page, target): the place is the page's `place` query (JSON),
// the settings read and the project routes are the browser fixture's (test/fixture.mjs), signed in by the spec.
const place = JSON.parse(new URLSearchParams(location.search).get('place') ?? '{}') as SettingsPlace;

function Fixture() {
  const settings = useWorkstationSettings(location.origin, true);
  const usersAccess = useUsersAccess(location.origin, true);
  return <SettingsView {...settings} usersAccess={usersAccess} open place={place} onClose={() => {}}
    workstation={{ id: 'fixture', name: 'Fixture', address: location.origin, connected: true }} />;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
