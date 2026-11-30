import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Connection } from '../src/shared/contract.ts';
import { fixtureTransport } from '../src/renderer/fixture-transport.ts';
import { call } from '../src/renderer/transport.ts';
import { emptyComposer, SessionView, toggleReference } from '../src/renderer/SessionView.tsx';
import type { ComposerState } from '../src/renderer/SessionView.tsx';
import '../src/renderer/style.css';

// Mounts one SessionView with the props App.tsx passes, so they can be exercised without the shell.
const query = new URLSearchParams(location.search);
const transport = fixtureTransport();
const memory = { id: 'memory-1', title: '首期平台评审', text: '首期只支持 Linux 与 macOS。\n远端连接走 HTTPS。' };
const other = { id: 'memory-2', title: '连接名称和标识分开', text: '显示名称可以修改，模型引用仍用稳定标识。' };

function Fixture() {
  const [connection, setConnection] = useState<Connection>();
  const [error, setError] = useState('');
  const [composer, setComposer] = useState<ComposerState>(emptyComposer);
  const [managed, setManaged] = useState(0);
  useEffect(() => {
    call(transport, 'connect', { address: location.origin, auth: 'cookie', password: 'fixture-secret' })
      .then(setConnection, failure => setError(String(failure)));
  }, []);
  const session = connection?.list.sessions.find(row => row.id === (query.get('session') ?? 'seed-pi'));
  const referenced = composer.references.some(item => item.id === memory.id);
  return <div style={{ display: 'grid', gridTemplateRows: 'auto minmax(0, 1fr)', height: '100dvh' }}>
    <div>
      <button type="button" onClick={() => setComposer(current => toggleReference(current, memory))}>{referenced ? '取消引用' : '引用到当前会话'}</button>
      <button type="button" onClick={() => setComposer(current => toggleReference(current, other))}>引用另一条记忆</button>
      <output aria-label="管理连接次数">{managed}</output>
      {error && <p role="alert">{error}</p>}
    </div>
    {connection && session && <SessionView transport={transport} session={session} connection={connection} onSettled={() => undefined}
      composer={composer} updateComposer={setComposer} onFork={() => undefined}
      sendKey={query.get('sendKey') === 'modifier' ? 'modifier' : 'enter'}
      location={{ project: query.get('project') ?? undefined, workstation: '开发工作机' }}
      onManageConnections={() => setManaged(count => count + 1)} />}
  </div>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
