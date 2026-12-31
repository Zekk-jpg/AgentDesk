import { useEffect, useState } from 'react';
import type { AppInfo } from '../../shared/api';
import type { UpdateState } from '../../shared/domain';
import { PRIVACY_URL, REPORT_AI_CONTENT_URL } from '../../shared/links';
import { errorText, useUpdates } from './data';
import { ActivityLog } from './ActivityLog';
import { SpareAgents } from './DepartmentAgents';
import { ProvidersSettings } from './ProvidersSettings';
import { LANGUAGES, known, locale, setLanguage, t, useLanguage, type Language } from './i18n';

const PLATFORM_NAMES: Record<string, string> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };

export function SettingsView() {
  return (
    <div className="page">
      <h1>{t('Settings')}</h1>
      <LanguageSettings />
      <ProvidersSettings />
      <SpareAgents />
      <section className="card" aria-labelledby="activity-heading">
        <h2 id="activity-heading">{t('Activity')}</h2>
        <p className="muted small">
          {t("Commands agents ran, changes applied and settings that changed what agents may do, in every workspace. Entries can't be changed or removed.")}
        </p>
        <ActivityLog workspaceId={null} categories={['commands', 'changes', 'git', 'workspaces', 'agents', 'providers']} />
      </section>
      <SystemInfo />
    </div>
  );
}

function LanguageSettings() {
  const language = useLanguage();
  return (
    <section className="card language-settings" aria-labelledby="language-heading">
      <h2 id="language-heading">{t('Language')}</h2>
      <select value={language} onChange={(e) => setLanguage(e.target.value as Language)} aria-labelledby="language-heading">
        {LANGUAGES.map((l) => (
          <option key={l.value} value={l.value} lang={l.value}>
            {l.name}
          </option>
        ))}
      </select>
      <p className="muted small">
        {t('The language of the interface. Agents answer in the language you write to them. Error messages, the activity log and Git output are in English.')}
      </p>
    </section>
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
      <h2>{t('About')}</h2>
      {error && <p className="error">{error}</p>}
      {info && (
        <dl className="facts">
          <dt>{t('Version')}</dt>
          <dd>{info.version}</dd>
          <dt>{t('Platform')}</dt>
          <dd>
            {PLATFORM_NAMES[info.platform] ?? info.platform} ({info.arch})
          </dd>
          <dt>Electron</dt>
          <dd>{info.versions.electron}</dd>
          <dt>Node</dt>
          <dd>{info.versions.node}</dd>
          <dt>{t('Data folder')}</dt>
          <dd className="mono">{info.dataDir}</dd>
        </dl>
      )}
      <Updates />
      <p className="small muted">
        {t("Agents' replies are written by AI models and can be wrong.")}{' '}
        <a href={REPORT_AI_CONTENT_URL} target="_blank" rel="noreferrer">
          {t('Report AI content')}
        </a>{' '}
        ·{' '}
        <a href={PRIVACY_URL} target="_blank" rel="noreferrer">
          {t('Privacy policy')}
        </a>
      </p>
    </div>
  );
}

function stateText(state: UpdateState): string {
  switch (state.kind) {
    case 'unsupported':
      return known(state.reason);
    case 'idle':
      return t('Not checked yet.');
    case 'checking':
      return t('Checking for updates…');
    case 'up-to-date':
      return t('You have the latest version (checked {time}).', { time: new Date(state.checkedAt).toLocaleString(locale()) });
    case 'downloading':
      return t('Downloading version {version}… {percent}%', { version: state.version, percent: state.percent });
    case 'ready':
      return t('Version {version} is ready. It is installed when you quit, or now with Restart to update.', { version: state.version });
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
    <section className="updates" aria-label={t('Updates')}>
      <h3 className="field-label">{t('Updates')}</h3>
      <p className={`small update-state ${state.kind === 'error' ? 'error' : 'muted'}`} aria-live="polite">
        {stateText(state)}
      </p>
      {!unsupported && (
        <div className="form-actions">
          {state.kind === 'ready' ? (
            <button onClick={() => run(() => window.agentDesk.updates.install())}>{t('Restart to update')}</button>
          ) : (
            <button className="secondary" disabled={busy} onClick={() => run(() => window.agentDesk.updates.check())}>
              {t('Check for updates')}
            </button>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={autoCheck}
              onChange={(e) => run(() => window.agentDesk.updates.setAutoCheck(e.target.checked))}
            />
            {t('Check automatically')}
          </label>
        </div>
      )}
      {error && <p className="error small">{error}</p>}
    </section>
  );
}
