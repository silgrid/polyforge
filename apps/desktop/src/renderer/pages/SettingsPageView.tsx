import { ConfigProvider } from './ConfigSections.tsx';
import { clientApp } from '../client-workstations.ts';
import { call } from '@polyforge/ui/kit/browser';
import { StepStrip, stepUsesSession } from '@polyforge/ui';
import { WorkspaceAddPage } from '@polyforge/ui/workspace';
import { ButlerHandbook } from '@polyforge/ui/execution';
import { SettingsView } from '../SettingsView.tsx';
import { mergePreferences } from '@polyforge/ui/kit/state';
import type { useDesktop } from '../useDesktop.tsx';

export function SettingsPageView({ state, debugPanel }: { state: ReturnType<typeof useDesktop>; debugPanel: (active: boolean) => React.ReactNode }) {
  const { transport, origin, adoptWorkspaces, settings, setSettings, setSettingsShown, clientState,
    clientStore, theme, preferences, setJobsRevision, currentConnectionKey, harnessSetup, connection,
    loadWorkspaces, workspaceState, workspaceIndex, all, station, localStation, settingsScope,
    workstationSettings, sessionDefaults, managedConnections, usersAccess, connections,
    canCreate, addedWorkspace, setTheme, signOut, refresh, newSession } = state;
  const { onRefreshSettings } = workstationSettings;
  return <ConfigProvider settings={workstationSettings}>
    <SettingsView {...workstationSettings} open={Boolean(settings)} harnessSetup={harnessSetup}
      renderLaneGraph={props => <StepStrip {...props} />} renderHandbook={props => <ButlerHandbook {...props} />}
      stepUsesSession={stepUsesSession}
      onAddCell={connection && workstationSettings.onAddCell && (async input => {
        await workstationSettings.onAddCell?.(input);
        usersAccess.refresh();
        void loadWorkspaces(connection.key, true);
      })}
      onRotateCellKey={connection && workstationSettings.onRotateCellKey && (async input => {
        const result = await workstationSettings.onRotateCellKey!(input);
        usersAccess.refresh();
        void loadWorkspaces(connection.key, true);
        return result;
      })}
      onSetCellServer={connection && workstationSettings.onSetCellServer && (async input => {
        const result = await workstationSettings.onSetCellServer!(input);
        void loadWorkspaces(connection.key, true);
        return result;
      })}
      onRemoveCell={connection && workstationSettings.onRemoveCell && (async input => {
        await workstationSettings.onRemoveCell?.(input);
        void loadWorkspaces(connection.key, true);
      })}
      harnessDefaults={sessionDefaults.harnessDefaults ?? workstationSettings.harnessDefaults}
      sessionDefaultsRead={{ loading: sessionDefaults.sessionDefaultsLoading, error: sessionDefaults.sessionDefaultsError }}
      onChangeHarnessDefault={sessionDefaults.onChangeHarnessDefault}
      connections={connections}
      modelConnectionsError={managedConnections.error}
      onAddConnection={managedConnections.onAddConnection}
      onEditConnection={managedConnections.onEditConnection}
      onRemoveConnection={managedConnections.onRemoveConnection}
      onTestConnection={managedConnections.onTestConnection}
      onSetModels={managedConnections.onSetModels}
      onProbeModels={managedConnections.onProbeModels}
      onSetModelMetadata={managedConnections.onSetModelMetadata}
      onSetModelEnabled={managedConnections.onSetModelEnabled}
      onSetProviderKey={managedConnections.onSetProviderKey}
      onboarding={{ workstation: Boolean(connection), session: all.length > 0,
        // A model connection with a model to use (Pi's catalog lists every Pi provider's), or Claude Code signed in.
        connection: Boolean(connections?.some(row => row.models?.length) || workstationSettings.harnessCatalogs?.pi?.length)
          || connection?.claude === 'available' }}
      onNewSession={canCreate ? () => { setSettings(undefined); newSession(); } : undefined}
      settingsLoading={workstationSettings.settingsLoading || sessionDefaults.sessionDefaultsLoading}
      settingsError={workstationSettings.settingsError ?? sessionDefaults.sessionDefaultsError ?? managedConnections.error}
      onRefreshSettings={settingsScope ? () => {
        workstationSettings.onRefreshSettings?.();
        sessionDefaults.onRefreshSessionDefaults?.();
        managedConnections.refresh();
      } : undefined}
      onClose={() => setSettings(undefined)} place={settings} onNavigate={page => clientStore.update({ settingsPage: page })} onShown={setSettingsShown}
      debugPanel={debugPanel}
      workstation={{ id: connection?.key ?? origin, name: station, address: origin, connected: Boolean(connection), local: localStation }}
      claudeLoginEnabled={Boolean(connection)}
      agyLoginEnabled={Boolean(connection && !connection.device)}
      device={Boolean(connection?.device)}
      // Only a browser signs out: the Mac app signs each of its hosts in by itself.
      onSignOut={connection && !clientApp() ? signOut : undefined}
      // A preference's ✓ in 设置 waits for the host to store it; one it did not store says why (clientStore.save). Only
      // the keys a change names are saved: two changes in one tick (two sliders coming to rest as 设置 closes) both stay.
      preferences={{ theme, ...preferences }} onChangePreferences={patch => {
        if (patch.theme) setTheme(patch.theme);
        const next = mergePreferences(preferences, patch);
        return clientStore.save(Object.fromEntries(Object.keys(patch).filter(key => key in next)
          .map(key => [key, next[key as keyof typeof next]])) as Partial<typeof next>);
      }}
      sessionFilter={{ hideRules: clientState.sessionHideRules, showFiltered: clientState.showFilteredSessions, recentDays: clientState.sessionRecentDays }}
      // The hide rules listed are the ones the host holds: one added or taken away shows once stored.
      onChangeSessionFilter={patch => patch.hideRules ? clientStore.saveFirst({ sessionHideRules: patch.hideRules }) : clientStore.save({
        ...(patch.showFiltered !== undefined && { showFilteredSessions: patch.showFiltered }),
        ...(patch.recentDays !== undefined && { sessionRecentDays: patch.recentDays }),
      })}
      workspaces={workspaceIndex} workspacesRead={workspaceState && { loading: workspaceState.loading, error: workspaceState.error }}
      onRefreshWorkspaces={connection ? () => { onRefreshSettings?.(); void loadWorkspaces(connection.key); } : undefined}
      renderWorkspaceAdd={connection ? ({ path, onAdded }) => <WorkspaceAddPage key={connection.key} transport={transport} connectionKey={connection.key}
        initialPath={path} onUnknown={() => { if (currentConnectionKey.current === connection.key) void refresh(connection.key, true); }}
        onAdded={(workspace, closed) => {
          if (currentConnectionKey.current !== connection.key) return;
          void addedWorkspace(workspace.path, closed);
          if (!closed) onAdded(workspace.path);
        }} /> : undefined}
      usersAccess={usersAccess}
      onLoadProjects={connection ? profile => call(transport, 'workspaceProjects', { key: connection.key, profile }) : undefined}
      onBindWorkspace={connection ? async input => {
        const result = await call(transport, 'bindWorkspace', { key: connection.key, ...input });
        onRefreshSettings?.();
        if (result.kind === 'saved') {
          void loadWorkspaces(connection.key, true);
          setJobsRevision(value => value + 1);
        }
        return result;
      } : undefined}
      onInitWorkspace={connection ? async (path, profile) => {
        const result = await call(transport, 'initWorkspace', { key: connection.key, path, profile });
        onRefreshSettings?.();
        if (result.ok) void loadWorkspaces(connection.key, true);
        return result;
      } : undefined}
      onRenameWorkspace={connection ? async (path, name) => {
        const index = await call(transport, 'renameWorkspace', { key: connection.key, path, name });
        onRefreshSettings?.();
        adoptWorkspaces(connection.key, index);
      } : undefined}
      onSetWorkspaceDisabled={connection ? async (path, disabled) => {
        const index = await call(transport, 'setWorkspaceDisabled', { key: connection.key, path, disabled });
        onRefreshSettings?.();
        adoptWorkspaces(connection.key, index);
      } : undefined}
      onDeregisterWorkspace={connection ? async path => {
        try { return await call(transport, 'deregisterWorkspace', { key: connection.key, path }); }
        finally { if (currentConnectionKey.current === connection.key) void refresh(connection.key, true); }
      } : undefined} />
  </ConfigProvider>;
}
