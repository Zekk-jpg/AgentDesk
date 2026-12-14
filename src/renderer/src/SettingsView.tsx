import { useEffect, useState } from 'react';
import type { AppInfo } from '../../shared/api';
import { errorText } from './data';
import { AgentsSettings } from './AgentsSettings';
import { ProvidersSettings } from './ProvidersSettings';

const PLATFORM_NAMES: Record<string, string> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };

export function SettingsView() {
  return (
    <div className="page">
      <h1>Settings</h1>
      <ProvidersSettings />
      <AgentsSettings />
      <SystemInfo />
    </div>
  );
}

function SystemInfo() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    window.agentDesk.app.info().then(setInfo, (err: unknown) => setError(errorText(err)));
  }, []);

  return (
    <div className="card">
      <h2>About</h2>
      {error && <p className="error">{error}</p>}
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
  );
}
