import { useState } from 'react';
import type { CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import type { MemoryView as MemoryViewComponent } from '@polyforge/ui/memory';
import type { TeamMessages as TeamMessagesComponent } from '@polyforge/ui/messaging';
import type { ComposerState, toggleReference as toggleReferenceFn } from '@polyforge/ui/session/pane';
import { FixturePageState, useFixtureWorkspaces } from './fixture-workspaces.ts';
import '../src/renderer/style.css';
import '../src/renderer/app-shell.css';

const paths = {
  arrow: 'M2.5 8h11m0 0L9 3.5M13.5 8 9 12.5',
  back: 'M13.5 8h-11m0 0 4.5-4.5M2.5 8 7 12.5',
  folder: 'M1.5 3.5H6l1.2 1.5h7.3v7.5h-13z',
  link: 'm6.5 10-1 1a2.5 2.5 0 0 1-3.5-3.5l2-2a2.5 2.5 0 0 1 3.5 0m1 0 1-1A2.5 2.5 0 0 1 13 8l-2 2a2.5 2.5 0 0 1-3.5 0M5.5 10.2l5-5',
  search: 'M11 11l3 3M12 7.4a4.6 4.6 0 1 1-9.2 0 4.6 4.6 0 0 1 9.2 0Z',
  close: 'm4.5 4.5 7 7m0-7-7 7',
  refresh: 'M13.3 6.4a5.5 5.5 0 1 0-.7 4.4m.7-7.4v3.2H10',
};

function Icon({ name }: { name: keyof typeof paths }) {
  return <svg className="shell-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.3"><path d={paths[name]} /></svg>;
}

const session = '评审会话';
const shell: CSSProperties = { height: '100vh', position: 'relative', display: 'flex' };
const minimalComposer: ComposerState = { draft: '', attachments: [], references: [] };

function scopeFrom(query: URLSearchParams) {
  const scoped = query.get('scope') ?? '/workspace/polyforge';
  return { workspace: scoped === 'none' ? undefined : scoped };
}

function MemoryFixture({ query, MemoryView, initialComposer, toggleReference }: {
  query: URLSearchParams;
  MemoryView: typeof MemoryViewComponent;
  initialComposer: ComposerState;
  toggleReference?: typeof toggleReferenceFn;
}) {
  const [opened, setOpened] = useState<string[]>([]);
  const workspaces = useFixtureWorkspaces();
  const [composer, setComposer] = useState<ComposerState>(() => ({
    ...initialComposer,
    draft: '草'.repeat(Number(query.get('draft') ?? 0)),
  }));
  const scope = scopeFrom(query);
  const referencing = query.get('sessionWorkspace') ?? scope.workspace;
  const { references } = composer;
  return <div className="app-shell" data-theme="light">
    <div className="shell-center" style={shell}>
      <MemoryView icon={Icon} target={query.get('session') === 'none' ? undefined : session} workspaces={workspaces}
        connectionAction={{ label: '设置 Polyforge', run: () => setOpened(current => [...current, 'settings']) }}
        {...query.get('hub') ? {} : {
          scope,
          sessionWorkspace: referencing === 'none' ? undefined : referencing,
          referencedIds: references.map(row => row.id),
          truncatedIds: references.flatMap(row => row.truncated ? [row.id] : []),
          ...(toggleReference ? { onToggleReference: memory => setComposer(current => toggleReference(current, memory)) } : {}),
        }} />
    </div>
    <output className="shell-visually-hidden" aria-label="已引用的记忆">{JSON.stringify(references)}</output>
    <output className="shell-visually-hidden" aria-label="打开的设置">{opened.join(' ')}</output>
    <button type="button" className="shell-visually-hidden" onClick={workspaces.changed}>重读工作空间</button>
  </div>;
}

function MessagingFixture({ query, TeamMessages }: { query: URLSearchParams; TeamMessages: typeof TeamMessagesComponent }) {
  const [opened, setOpened] = useState<string[]>([]);
  const [unread, setUnread] = useState(0);
  const [contactsWidth, setContactsWidth] = useState<number>();
  const [talking, setTalking] = useState(false);
  const workspaces = useFixtureWorkspaces();
  return <div className="app-shell" data-theme="light">
    <div style={{ ...shell, width: 520 }}>
      <TeamMessages open icon={Icon} scope={scopeFrom(query)} workspaces={workspaces} onClose={() => undefined} onUnread={setUnread}
        onOpenWorkItem={id => setOpened(current => [...current, id])} contactsWidth={contactsWidth} onContactsWidth={setContactsWidth}
        onOpenSession={() => undefined} liaison={{ sessions: [], create: () => new Promise(() => {}), render: () => null,
          onEdit: () => undefined, restart: null, open: talking, onOpen: setTalking, pass: () => null }} />
    </div>
    <output className="shell-visually-hidden" aria-label="打开的工单">{opened.join(' ')}</output>
    <output className="shell-visually-hidden" aria-label="未读总数">{unread}</output>
  </div>;
}

async function mount() {
  const query = new URLSearchParams(location.search);
  const root = createRoot(document.getElementById('root')!);
  if (query.get('view') === 'memory') {
    const [{ MemoryView }, pane] = await Promise.all([
      import('@polyforge/ui/memory'),
      query.get('mode') === 'scope' ? Promise.resolve(undefined) : import('@polyforge/ui/session/pane'),
    ]);
    root.render(<FixturePageState>
      <MemoryFixture query={query} MemoryView={MemoryView} initialComposer={pane ? pane.emptyComposer : minimalComposer}
        toggleReference={pane?.toggleReference} />
    </FixturePageState>);
    return;
  }
  const { TeamMessages } = await import('@polyforge/ui/messaging');
  root.render(<FixturePageState><MessagingFixture query={query} TeamMessages={TeamMessages} /></FixturePageState>);
}

void mount();
