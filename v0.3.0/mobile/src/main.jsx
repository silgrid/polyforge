import React, { useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { createConnection } from './connection.js';
import { createPiWebApi } from './pi-web.js';
import { bindAppState, createNativeTransport, isIPhoneApp, originPreference } from './platform.js';
import './style.css';

const phaseLabels = {
  disconnected: 'Disconnected', syncing: 'Syncing', ready: 'Synced', paused: 'Paused',
  'sign-in': 'Sign-in required', retrying: 'Reconnecting', error: 'Connection error',
};

function Lab({ connection, preference, savedOrigin }) {
  const state = useSyncExternalStore(connection.subscribe, connection.snapshot);
  const [origin, setOrigin] = useState(savedOrigin);
  const [remember, setRemember] = useState(Boolean(savedOrigin));
  const [formError, setFormError] = useState('');
  const password = useRef(null);

  async function connect(event) {
    event.preventDefault();
    setFormError('');
    let canonical;
    try {
      canonical = connection.connect(origin);
    } catch (error) {
      setFormError(error.message);
      return;
    }
    setOrigin(canonical);
    try {
      await (remember ? preference.set(canonical) : preference.clear());
    } catch {
      setFormError('Could not update the saved workstation address.');
    }
  }

  function signIn(event) {
    event.preventDefault();
    const value = password.current.value;
    password.current.value = '';
    connection.signIn(value);
  }

  return <main>
    <h1>Polyforge Connection Lab</h1>
    <p>iPhone connection and session sync experiment</p>
    <form onSubmit={connect}>
      <label htmlFor="origin">Workstation HTTPS origin</label>
      <input id="origin" type="url" placeholder="https://workstation.local:8443" required
        autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck="false"
        value={origin} onChange={(event) => setOrigin(event.target.value)} />
      <label className="remember">
        <input type="checkbox" checked={remember} onChange={(event) => {
          setRemember(event.target.checked);
          if (!event.target.checked) void preference.clear().catch(() => setFormError('Could not forget the saved address.'));
        }} /> Remember workstation address
      </label>
      <button type="submit">Connect</button>
      {formError && <p role="alert">{formError}</p>}
    </form>
    <section aria-label="Connection">
      <strong role="status">{phaseLabels[state.phase]}</strong>
      {state.origin && <p className="origin">{state.origin}</p>}
      {state.notice && <p role="status">{state.notice}</p>}
      {state.authEnabled === false && <p>Pi Web password authentication is disabled.</p>}
      {state.phase === 'sign-in' && <form onSubmit={signIn}>
        <label htmlFor="password">Pi Web password</label>
        <input id="password" type="password" autoComplete="off" required ref={password} />
        <button type="submit">Sign in</button>
      </form>}
      {state.origin && <div className="actions">
        <button type="button" onClick={connection.refresh}>Refresh</button>
        <button type="button" onClick={() => {
          setFormError('');
          void connection.disconnect().catch(() => setFormError('Could not close the workstation connection.'));
        }}>Disconnect</button>
      </div>}
    </section>
    {state.origin && <section>
      <h2>Sessions</h2>
      <p role="status">Subscription: {state.subscription}{state.version !== null && ` · List version ${state.version}`}</p>
      {state.selectedId && <button type="button" onClick={connection.cancelSubscription}>Cancel subscription</button>}
      {state.sessions.length > 0 ? <ul>
        {state.sessions.map(({ id, name, running }) => <li key={id}>
          <button type="button" disabled={state.phase !== 'ready'} aria-pressed={id === state.selectedId}
            onClick={() => connection.select(id)}>{name || id}{running ? ' · Running' : ''}</button>
        </li>)}
      </ul> : state.phase === 'ready' && <p>No sessions.</p>}
    </section>}
  </main>;
}

const root = createRoot(document.getElementById('root'));
function message(text) {
  root.render(<main><h1>Polyforge Connection Lab</h1><p>{text}</p></main>);
}

async function boot() {
  if (!isIPhoneApp()) {
    message('Open the iOS app to connect to a workstation.');
    return;
  }
  const preference = originPreference();
  const [transport, savedOrigin] = await Promise.all([createNativeTransport(), preference.get()]);
  const connection = createConnection(createPiWebApi(transport));
  await bindAppState(connection);
  root.render(<Lab connection={connection} preference={preference} savedOrigin={savedOrigin} />);
}

boot().catch(() => message('Could not initialize the iOS connection lab.'));
