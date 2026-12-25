import { useEffect, useState } from 'react';
import type { AppInfo } from '../../shared/api';
import type { UpdateState } from '../../shared/domain';
import { PRIVACY_URL, REPORT_AI_CONTENT_URL } from '../../shared/links';
import { errorText, useUpdates } from './data';
import { ActivityLog } from './ActivityLog';
import { SpareAgents } from './DepartmentAgents';
import { ProvidersSettings } from './ProvidersSettings';

const PLATFORM_NAMES: Record<string, string> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };

export function SettingsView() {
  return (
    <div className="page">
      <h1>Settings</h1>
      <ProvidersSettings />
      <SpareAgents />
      <section className="card" aria-labelledby="activity-heading">
        <h2 id="activity-heading">Activity</h2>
        <p className="muted small">
          Commands agents ran, changes applied and settings that changed what agents may do, in every workspace. Entries can't be
          changed or removed.
        </p>
        <ActivityLog workspaceId={null} categories={['commands', 'changes', 'git', 'workspaces', 'agents', 'providers']} />
      </section>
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
      <Updates />
      <p className="small muted">
        Agents' replies are written by AI models and can be wrong.{' '}
        <a href={REPORT_AI_CONTENT_URL} target="_blank" rel="noreferrer">
          Report AI content
        </a>{' '}
        ·{' '}
        <a href={PRIVACY_URL} target="_blank" rel="noreferrer">
          Privacy policy
        </a>
      </p>
    </div>
  );
}

function stateText(state: UpdateState): string {
  switch (state.kind) {
    case 'unsupported':
      return state.reason;
    case 'idle':
      return 'Not checked yet.';
    case 'checking':
      return 'Checking for updates…';
    case 'up-to-date':
      return `You have the latest version (checked ${new Date(state.checkedAt).toLocaleString()}).`;
    case 'downloading':
      return `Downloading version ${state.version}… ${state.percent}%`;
    case 'ready':
      return `Version ${state.version} is ready. It is installed when you quit, or now with Restart to update.`;
    case 'error':
      return state.message;
  }
}

function Updates() {
  const status = useUpdates();
  const [error, setError] = useState<string | null>(null);
  const run = (action: () => Promise<unknown>) => {
    setError(null);
    action().catch((err: unknown) => setError(errorText(err)));
  };
  if (status.isError) return <p className="error small">{errorText(status.error)}</p>;
  if (!status.data) return null;
  const { state, autoCheck } = status.data;
  const unsupported = state.kind === 'unsupported';
  const busy = state.kind === 'checking' || state.kind === 'downloading';

  return (
    <section className="updates" aria-label="Updates">
      <h3 className="field-label">Updates</h3>
      <p className={`small update-state ${state.kind === 'error' ? 'error' : 'muted'}`} aria-live="polite">
        {stateText(state)}
      </p>
      {!unsupported && (
        <div className="form-actions">
          {state.kind === 'ready' ? (
            <button onClick={() => run(() => window.agentDesk.updates.install())}>Restart to update</button>
          ) : (
            <button className="secondary" disabled={busy} onClick={() => run(() => window.agentDesk.updates.check())}>
              Check for updates
            </button>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={autoCheck}
              onChange={(e) => run(() => window.agentDesk.updates.setAutoCheck(e.target.checked))}
            />
            Check automatically
          </label>
        </div>
      )}
      {error && <p className="error small">{error}</p>}
    </section>
  );
}
