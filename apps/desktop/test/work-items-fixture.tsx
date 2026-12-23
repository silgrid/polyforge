import { useState, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { PageTransport } from '@polyforge/ui/kit/requests';
import { RunPane, useButlers, useCards } from '@polyforge/ui/execution';
import { candidateLabel, stepLabel, WorkStatus } from '@polyforge/ui';
import { MemoryView } from '@polyforge/ui/memory';
import { WorkItemsView, type WorkItemFocus } from '@polyforge/ui/workitem';
import { SessionPanel } from '@polyforge/ui/session/pane';
import { PrepDecision, ReleaseDecision } from '@polyforge/ui/execution';
import { availableLanes, projectSettings } from '../src/renderer/lanes.ts';
import type { Connection, Session as ContractSession } from '@polyforge/contract';
import { useDispatchModels, useJobRunSettings, WorkExecution } from '../src/renderer/pages/work-execution.tsx';
import { ToastHost } from '@polyforge/ui/kit/components';
import { FeedbackContext } from '@polyforge/ui/kit/browser';
import { call } from '@polyforge/ui/kit/browser';
import { workstationTransport } from '../src/renderer/workstation-transport.ts';
import '../src/renderer/style.css';
import '../src/renderer/app-shell.css';

const paths = {
  arrow: 'M2.5 8h11m0 0L9 3.5M13.5 8 9 12.5',
  back: 'M13.5 8h-11m0 0 4.5-4.5M2.5 8 7 12.5',
  folder: 'M1.5 3.5H6l1.2 1.5h7.3v7.5h-13z',
  link: 'm6.5 10-1 1a2.5 2.5 0 0 1-3.5-3.5l2-2a2.5 2.5 0 0 1 3.5 0m1 0 1-1A2.5 2.5 0 0 1 13 8l-2 2a2.5 2.5 0 0 1-3.5 0M5.5 10.2l5-5',
  search: 'M11 11l3 3M12 7.4a4.6 4.6 0 1 1-9.2 0 4.6 4.6 0 0 1 9.2 0Z',
  jobs: 'M4 5v6m2-4h4l2-2M2.5 3h3v3h-3zm0 8h3v3h-3zm9-9h3v3h-3z',
};

function Icon({ name }: { name: keyof typeof paths }) {
  return <svg className="shell-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.3"><path d={paths[name]} /></svg>;
}

// `scope=<path>|none` is the session's workspace the data views start from (none: a general conversation).
const scoped = new URLSearchParams(location.search).get('scope') ?? '/workspace/polyforge';
const scope = { workspace: scoped === 'none' ? undefined : scoped };

// The 运行态 pane on its own, connected through the browser transport, with the work page's focus wired the way App does.
// The decisions App injects into the work page: ui/execution's parts.
const decide: ComponentProps<typeof WorkItemsView>['decide'] = (item, workspace, onDecided, chat) => !item.version
  ? <PrepDecision item={item} workspace={workspace} chat={chat} onDecided={onDecided} />
  : item.status === 'needs_owner'
    ? <ReleaseDecision wi={item.id} profile={item.profile} workspace={workspace} version={item.version} onDecided={onDecided} /> : undefined;

function PaneFixture({ transport, connection }: { transport: ReturnType<typeof workstationTransport>; connection: Connection }) {
  const connectionKey = connection.key;
  const [focus, setFocus] = useState<WorkItemFocus>();
  const [open, setOpen] = useState(true);
  const butlers = useButlers(true);
  const cards = useCards(transport, connectionKey, open, [{ profile: 'public', project: 'polyforge' }, { profile: 'lab', project: 'sandbox' }]);
  const models = useDispatchModels('fixture');
  const renderStep = (session: string) => <SessionPanel transport={transport} connection={connection} sessionId={session} record label="步骤记录" showLocation={false} />;
  const renderButlerPast = (session: string) => <SessionPanel transport={transport} connection={connection} sessionId={session} record label="管家会话记录" showLocation={false} />;
  const ticketButler = {
    transport, connectionKey: connection.key,
    renderSession: (session: ContractSession, { beforeComposer }: { beforeComposer: React.ReactNode }) => <SessionPanel transport={transport}
      connection={connection} sessionId={session.id} session={session} record={session.archived}
      label={session.archived ? '票管家记录' : '票管家会话'} showLocation={false} beforeComposer={beforeComposer} />,
  };
  return <div className="app-shell" data-theme="light" style={{ '--shell-rail-width': '224px', '--shell-panel-width': '400px' } as React.CSSProperties}>
    <div className="shell-rail"><div className="shell-brand">Polyforge</div></div>
    <header className="shell-topbar"><span>本机</span>
      {!open && <button type="button" className="shell-button" onClick={() => setOpen(true)}>打开运行态</button>}</header>
    <div className="shell-main">
      <div className="shell-center"><WorkItemsView scope={scope} focusRequest={focus} onFocusDone={() => setFocus(undefined)}
        decide={decide} lanes={availableLanes} projectSettings={projectSettings} catalogs={models?.catalogs}
        runView={(item, workspace) => <WorkExecution item={{ id: item.id, profile: item.profile, project: item.project, workspace }}
          models={models} phone={false} renderStep={renderStep} ticketButler={ticketButler} />} /></div>
      <div className="shell-panel-slot">
        <RunPane transport={transport} connectionKey={connectionKey} open={open} onClose={() => setOpen(false)}
          catalogs={models?.catalogs} useSettings={target => useJobRunSettings(target, models)} ticketButler={ticketButler}
          labels={{ stepLabel, workStatus: WorkStatus, candidateLabel }}
          cards={cards} butlers={butlers} renderButler={session => <p>{session.title}</p>}
          renderStep={renderStep} renderButlerPast={renderButlerPast}
          onOpenWorkItem={wi => setFocus({ wi })} onOpenTask={task => setFocus({ task: task.id, profile: task.profile })}
          closeIcon={<Icon name="back" />} />
      </div>
    </div>
  </div>;
}

function Fixture() {
  const query = new URLSearchParams(location.search);
  const [view, setView] = useState(query.get('view') === 'memory' ? 'memory' : 'work');
  const [opened, setOpened] = useState('');
  // The shell's workspace signal, moved by the test as a change on the host would: the page reads its scope and list again.
  const [revision, setRevision] = useState(0);
  // The session 「在会话里建」 or 「在会话里聊」 asked for, the way App's newSession gets it.
  const [session, setSession] = useState('');
  // What a 「反馈」 of the page asked the dialog for, the way App's FeedbackProvider is asked.
  const [feedback, setFeedback] = useState('');
  return <FeedbackContext.Provider value={seed => setFeedback(JSON.stringify(seed))}>
  <div className="app-shell" data-theme="light" style={{ '--shell-rail-width': '224px' } as React.CSSProperties}>
    <div className="shell-rail">
      <div className="shell-brand">Polyforge</div>
      <nav className="shell-rail-links" aria-label="Fixture 导航">
        <button className="shell-button" type="button" aria-current={view === 'work' ? 'page' : undefined}
          onClick={() => setView('work')}><Icon name="jobs" />工单</button>
        <button className="shell-button shell-memory-nav" type="button" aria-current={view === 'memory' ? 'page' : undefined}
          onClick={() => setView('memory')}><Icon name="folder" />记忆</button>
        {/* The shell's session list: a session row is how the sidebar leaves these pages (no 「返回会话」, owner 2026-12-02). */}
        <button className="shell-button" type="button" aria-current={view === 'session' ? 'page' : undefined}
          onClick={() => setView('session')}>当前会话</button>
        <button className="shell-visually-hidden" type="button" onClick={() => setRevision(value => value + 1)}>主机有变化</button>
      </nav>
    </div>
    <header className="shell-topbar"><span>本机</span></header>
    <div className="shell-main"><div className="shell-center">
      {view === 'work' && <WorkItemsView onOpenRunning={setOpened} blocked={query.get('blocked') ?? undefined} scope={scope}
        connectionAction={{ label: '设置 Polyforge', run: () => setOpened('settings') }} decide={decide} lanes={availableLanes} projectSettings={projectSettings}
        workspaceRevision={revision} onFileInSession={query.get('chat') === 'none' ? undefined : (cwd, draft) => setSession(JSON.stringify([cwd, draft]))} />}
      {view === 'memory' && <MemoryView icon={Icon} target="当前会话" scope={scope} sessionWorkspace={scope.workspace}
        onToggleReference={() => undefined} />}
      {view === 'session' && <h1>会话</h1>}
    </div></div>
    <output className="shell-visually-hidden" aria-label="打开的运行工单">{opened}</output>
    <output className="shell-visually-hidden" aria-label="新会话">{session}</output>
    <output className="shell-visually-hidden" aria-label="反馈">{feedback}</output>
    <ToastHost />
  </div></FeedbackContext.Provider>;
}

async function renderFixture() {
  const root = createRoot(document.getElementById('root')!);
  if (new URLSearchParams(location.search).has('pane')) {
    const transport = workstationTransport(() => new PageTransport(location.origin, 'browser'));
    const connection = await call(transport, 'connect', { address: location.origin, auth: 'none', password: '' });
    root.render(<PaneFixture transport={transport} connection={connection} />);
    return;
  }
  if (!new URLSearchParams(location.search).has('app')) {
    root.render(<Fixture />);
    return;
  }
  const { App } = await import('../src/renderer/App.tsx');
  const origin = location.origin;
  const transport = workstationTransport(() => new PageTransport(origin, 'browser'));
  root.render(<App transport={{
    ...transport, origin,
    resume: () => call(transport, 'connect', { address: origin, auth: 'none', password: '' }),
    signOut: () => call(transport, 'disconnect', null),
  }} />);
}

void renderFixture();
