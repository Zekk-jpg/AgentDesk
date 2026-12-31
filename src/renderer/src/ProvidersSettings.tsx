import { useState, type FormEvent } from 'react';
import type { LocalServerState, Provider, ProviderKind, Workspace } from '../../shared/domain';
import { errorText, useLocalServers, useProviders } from './data';
import { t, type Label } from './i18n';

const START_COMMANDS = 'ollama serve · vllm serve Qwen/Qwen2.5-7B-Instruct --port 8000';

interface Preset {
  id: string;
  label: string;
  kind: ProviderKind;
  baseUrl: string | null;
  /** Whether the user should be able to edit the base URL. */
  editableUrl: boolean;
  keyRequired: boolean;
}

const PRESETS: Preset[] = [
  { id: 'anthropic', label: 'Anthropic', kind: 'anthropic', baseUrl: null, editableUrl: false, keyRequired: true },
  { id: 'openai', label: 'OpenAI', kind: 'openai', baseUrl: null, editableUrl: false, keyRequired: true },
  { id: 'openrouter', label: 'OpenRouter', kind: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', editableUrl: false, keyRequired: true },
  { id: 'local', label: 'Local or other (OpenAI-compatible)', kind: 'openai-compatible', baseUrl: '', editableUrl: true, keyRequired: false }
];

const presetLabel = (preset: Preset) => (preset.id === 'local' ? t('Local or other (OpenAI-compatible)') : preset.label);

const KIND_LABEL: Record<ProviderKind, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  'openai-compatible': 'OpenAI-compatible'
};

/** General providers, for every workspace. */
export function ProvidersSettings() {
  const providers = useProviders();
  const [adding, setAdding] = useState(false);
  const general = providers.data?.filter((p) => p.workspaceId === null);

  return (
    <div className="card">
      <h2>{t('General providers')}</h2>
      <p className="muted">
        {t('Where agents get their models. These can be used in every workspace; to give a workspace its own API key, add a provider in its Workspace tab instead. API keys are encrypted by your operating system and stored only on this computer; they can be replaced or removed, but never shown again.')}
      </p>
      {providers.isError && <p className="error">{errorText(providers.error)}</p>}
      {general?.length === 0 && !adding && <p className="muted">{t('No general providers.')}</p>}
      <div className="item-list">
        {general?.map((provider) => (
          <ProviderRow key={provider.id} provider={provider} />
        ))}
      </div>
      {adding ? (
        <NewProviderForm workspaceId={null} onDone={() => setAdding(false)} />
      ) : (
        <button onClick={() => setAdding(true)}>{t('Add provider…')}</button>
      )}
    </div>
  );
}

/** A workspace's own providers, in its Workspace tab. */
export function WorkspaceProviders({ workspace }: { workspace: Workspace }) {
  const providers = useProviders();
  const [adding, setAdding] = useState(false);
  const own = providers.data?.filter((p) => p.workspaceId === workspace.id) ?? [];
  const general = providers.data?.filter((p) => p.workspaceId === null) ?? [];

  return (
    <section aria-labelledby="workspace-providers">
      <h3 className="field-label" id="workspace-providers">
        {t('Providers (API keys)')}
      </h3>
      {providers.isError && <p className="error small">{errorText(providers.error)}</p>}
      {providers.isSuccess && own.length === 0 && !adding && (
        <p className="muted small">{t('None of its own. Add one, such as OpenRouter, and its models can be used by agents in this workspace only.')}</p>
      )}
      <div className="item-list">
        {own.map((provider) => (
          <ProviderRow key={provider.id} provider={provider} />
        ))}
      </div>
      {general.length > 0 && <p className="muted small">{t('Also usable here, from Settings: {names}.', { names: general.map((p) => p.name).join(', ') })}</p>}
      {adding ? (
        <NewProviderForm workspaceId={workspace.id} onDone={() => setAdding(false)} />
      ) : (
        <button className="secondary small-btn" onClick={() => setAdding(true)}>
          {t('Add provider…')}
        </button>
      )}
    </section>
  );
}

/** `workspaceId` null adds a general provider. `onDone` gets the new provider, or null when cancelled. */
export function NewProviderForm({ workspaceId, onDone, cancel = true }: { workspaceId: string | null; onDone(created: Provider | null): void; cancel?: boolean }) {
  const [presetId, setPresetId] = useState(PRESETS[0]!.id);
  const preset = PRESETS.find((p) => p.id === presetId)!;
  const [name, setName] = useState(preset.label);
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [startCommand, setStartCommand] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const choose = (id: string) => {
    const next = PRESETS.find((p) => p.id === id)!;
    // Keep a name the user typed; otherwise follow the preset.
    if (PRESETS.some((p) => p.label === name) || !name.trim()) setName(next.id === 'local' ? t('Local models') : next.label);
    setPresetId(id);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const created = await window.agentDesk.providers.create({
        workspaceId,
        kind: preset.kind,
        name,
        baseUrl: preset.editableUrl ? baseUrl : preset.baseUrl,
        apiKey: apiKey.trim() || null,
        ...(preset.editableUrl && { startCommand: startCommand.trim() || null })
      });
      onDone(created);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <form className="sub-form" onSubmit={submit}>
      <label>
        {t('Type')}
        <select value={presetId} onChange={(e) => choose(e.target.value)}>
          {PRESETS.map((p) => (
            <option key={p.id} value={p.id}>
              {presetLabel(p)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('Name')}
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      {preset.editableUrl && (
        <label>
          {t('Base URL')}
          <input
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="http://localhost:11434/v1  (Ollama) · http://localhost:8000/v1  (vLLM)"
            spellCheck={false}
          />
        </label>
      )}
      {preset.editableUrl && (
        <label>
          {t('Start command (optional)')}
          <input value={startCommand} onChange={(e) => setStartCommand(e.target.value)} placeholder={t('e.g. {commands}', { commands: START_COMMANDS })} spellCheck={false} />
          <span className="muted small">
            {t("Run when an agent needs this provider and the server isn't answering. AgentDesk stops servers it started when it quits.")}
          </span>
        </label>
      )}
      <label>
        {preset.keyRequired ? t('API key') : t('API key (if the server needs one)')}
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder={t('Paste API key')}
        />
      </label>
      {error && <p className="error">{error}</p>}
      <div className="form-actions">
        <button type="submit" disabled={busy || !name.trim() || (preset.keyRequired && !apiKey.trim())}>
          {t('Add provider')}
        </button>
        {cancel && (
          <button type="button" className="secondary" onClick={() => onDone(null)}>
            {t('Cancel')}
          </button>
        )}
      </div>
    </form>
  );
}

function ProviderRow({ provider }: { provider: Provider }) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setStatus(null);
    try {
      await action();
    } catch (err) {
      setStatus({ ok: false, text: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  const test = () =>
    run(async () => {
      const models = await window.agentDesk.providers.listModels(provider.id);
      setStatus({ ok: true, text: t(models.length === 1 ? 'Connected: {n} model available.' : 'Connected: {n} models available.', { n: models.length }) });
    });

  const saveKey = (event: FormEvent) => {
    event.preventDefault();
    if (!key.trim()) return;
    void run(async () => {
      await window.agentDesk.providers.setApiKey(provider.id, key);
      setKey('');
    });
  };

  const remove = () => {
    const question = t('Remove the provider "{name}" and its API key? Agents using it will stop answering until you pick another provider.', { name: provider.name });
    if (!window.confirm(question)) return;
    void run(() => window.agentDesk.providers.remove(provider.id));
  };

  return (
    <div className="item">
      <div className="item-head">
        <strong>{provider.name}</strong>
        <span className="muted small">
          {provider.kind === 'openai-compatible' ? t('OpenAI-compatible') : KIND_LABEL[provider.kind]}
          {provider.baseUrl && ` · ${provider.baseUrl}`}
        </span>
        <span className={provider.hasApiKey ? 'badge ok' : 'badge'}>{provider.hasApiKey ? t('Key saved') : t('No key')}</span>
      </div>
      <form className="key-row" onSubmit={saveKey}>
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={provider.hasApiKey ? t('Enter a new key to replace') : t('Paste API key')}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          disabled={busy}
          aria-label={t('{provider} API key', { provider: provider.name })}
        />
        <button type="submit" disabled={busy || !key.trim()}>
          {t('Save key')}
        </button>
        <button
          type="button"
          className="secondary"
          disabled={busy || !provider.hasApiKey}
          onClick={() => void run(() => window.agentDesk.providers.setApiKey(provider.id, null))}
        >
          {t('Remove key')}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={() => void test()}>
          {t('Test')}
        </button>
        <button type="button" className="secondary danger" disabled={busy} onClick={remove}>
          {t('Remove')}
        </button>
      </form>
      {status && <p className={status.ok ? 'ok-text small' : 'error small'}>{status.text}</p>}
      {provider.kind === 'openai-compatible' && <LocalServer provider={provider} />}
    </div>
  );
}

const STATE_LABEL: Record<LocalServerState, Label> = {
  stopped: 'Not running',
  starting: 'Starting…',
  running: 'Running',
  failed: 'Failed to start'
};

/** The start command of a local provider, and its server's state. */
function LocalServer({ provider }: { provider: Provider }) {
  const servers = useLocalServers();
  const server = servers.data?.find((s) => s.providerId === provider.id);
  const [command, setCommand] = useState(provider.startCommand ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [log, setLog] = useState<string | null>(null);
  const changed = command.trim() !== (provider.startCommand ?? '');

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const save = (event: FormEvent) => {
    event.preventDefault();
    void run(() => window.agentDesk.providers.update(provider.id, { startCommand: command.trim() || null }));
  };

  const showLog = () => void run(async () => setLog(await window.agentDesk.providers.serverLog(provider.id)));

  return (
    <div className="local-server">
      <form className="key-row" onSubmit={save}>
        <input
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          placeholder={t('Start command (optional), e.g. {commands}', { commands: START_COMMANDS })}
          spellCheck={false}
          aria-label={t('{provider} start command', { provider: provider.name })}
          disabled={busy}
        />
        <button type="submit" className="secondary" disabled={busy || !changed}>
          {t('Save command')}
        </button>
      </form>
      {provider.startCommand && (
        <div className="server-row">
          <span className={`badge server-${server?.state ?? 'stopped'}`} aria-live="polite">
            {t(STATE_LABEL[server?.state ?? 'stopped'])}
            {server?.state === 'running' && !server.ownedByApp && ` ${t('(started outside AgentDesk)')}`}
          </span>
          {server?.state !== 'running' && server?.state !== 'starting' && (
            <button type="button" className="secondary small-btn" disabled={busy} onClick={() => void run(() => window.agentDesk.providers.startServer(provider.id))}>
              {t('Start')}
            </button>
          )}
          {server?.ownedByApp && (
            <button type="button" className="secondary small-btn" disabled={busy && server.state !== 'starting'} onClick={() => void run(() => window.agentDesk.providers.stopServer(provider.id))}>
              {t('Stop')}
            </button>
          )}
          <button type="button" className="link-btn small" onClick={log === null ? showLog : () => setLog(null)}>
            {log === null ? t('Show output') : t('Hide output')}
          </button>
        </div>
      )}
      {server?.state === 'failed' && server.error && <p className="error small">{server.error}</p>}
      {error && server?.state !== 'failed' && <p className="error small">{error}</p>}
      {log !== null && <pre className="server-log small">{log || t('No output yet. Output appears here once AgentDesk has started the server.')}</pre>}
    </div>
  );
}
