import { useEffect, useState } from 'react';
import type { AppInfo } from '../../shared/api';
import { ProviderKeys } from './ProviderKeys';

type View = 'home' | 'settings';

const PLATFORM_NAMES: Record<string, string> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };

export function App() {
  const [view, setView] = useState<View>('home');

  return (
    <div className="shell">
      <nav className="sidebar" aria-label="Main">
        <div className="brand">AgentDesk</div>
        <button className={view === 'home' ? 'nav-item active' : 'nav-item'} onClick={() => setView('home')}>
          Home
        </button>
        <button
          className={view === 'settings' ? 'nav-item active' : 'nav-item'}
          onClick={() => setView('settings')}
        >
          Settings
        </button>
      </nav>
      <main className="content">{view === 'home' ? <Home /> : <Settings />}</main>
    </div>
  );
}

function Home() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    window.agentDesk.app.info().then(setInfo, (err: unknown) => setError(String(err)));
  }, []);

  return (
    <section>
      <h1>Welcome to AgentDesk</h1>
      <p className="muted">
        A desktop workspace where you and a team of AI agents build software projects together.
      </p>
      <div className="card">
        <h2>System</h2>
        {error && <p className="error">{error}</p>}
        {!info && !error && <p className="muted">Loading…</p>}
        {info && (
          <dl className="facts">
            <dt>Version</dt>
            <dd>{info.version}</dd>
            <dt>Platform</dt>
            <dd>
              {PLATFORM_NAMES[info.platform] ?? info.platform} ({info.arch})
            </dd>
            <dt>Electron</dt>
            <dd>{info.versions.electron}</dd>
            <dt>Node</dt>
            <dd>{info.versions.node}</dd>
            <dt>Data folder</dt>
            <dd className="mono">{info.dataDir}</dd>
          </dl>
        )}
      </div>
    </section>
  );
}

function Settings() {
  return (
    <section>
      <h1>Settings</h1>
      <ProviderKeys />
    </section>
  );
}
