import { useState, type FormEvent } from 'react';
import type { Provider, ProviderKind } from '../../shared/domain';
import { errorText, useProviders } from './data';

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

export const KIND_LABEL: Record<ProviderKind, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  'openai-compatible': 'OpenAI-compatible'
};

export function ProvidersSettings() {
  const providers = useProviders();
  const [adding, setAdding] = useState(false);

  return (
    <div className="card">
      <h2>Providers</h2>
      <p className="muted">
        Where agents get their models. API keys are encrypted by your operating system and stored only on this
        computer; they can be replaced or removed, but never shown again.
      </p>
      {providers.isError && <p className="error">{errorText(providers.error)}</p>}
      {providers.data?.length === 0 && !adding && <p className="muted">No providers yet.</p>}
      <div className="item-list">
        {providers.data?.map((provider) => (
          <ProviderRow key={provider.id} provider={provider} />
        ))}
      </div>
      {adding ? (
        <NewProviderForm onDone={() => setAdding(false)} />
      ) : (
        <button onClick={() => setAdding(true)}>Add provider…</button>
      )}
    </div>
  );
}

function NewProviderForm({ onDone }: { onDone(): void }) {
  const [presetId, setPresetId] = useState(PRESETS[0]!.id);
  const preset = PRESETS.find((p) => p.id === presetId)!;
  const [name, setName] = useState(preset.label);
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const choose = (id: string) => {
    const next = PRESETS.find((p) => p.id === id)!;
    // Keep a name the user typed; otherwise follow the preset.
    if (PRESETS.some((p) => p.label === name) || !name.trim()) setName(next.id === 'local' ? 'Local models' : next.label);
    setPresetId(id);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await window.agentDesk.providers.create({
        kind: preset.kind,
        name,
        baseUrl: preset.editableUrl ? baseUrl : preset.baseUrl,
        apiKey: apiKey.trim() || null
      });
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="sub-form" onSubmit={submit}>
      <label>
        Type
        <select value={presetId} onChange={(e) => choose(e.target.value)}>
          {PRESETS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        Name
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      {preset.editableUrl && (
        <label>
          Base URL
          <input
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="http://localhost:11434/v1  (Ollama) · http://localhost:8000/v1  (vLLM)"
            spellCheck={false}
          />
        </label>
      )}
      <label>
        API key{preset.keyRequired ? '' : ' (if the server needs one)'}
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="Paste API key"
        />
      </label>
      {error && <p className="error">{error}</p>}
      <div className="form-actions">
        <button type="submit" disabled={busy || !name.trim() || (preset.keyRequired && !apiKey.trim())}>
          Add provider
        </button>
        <button type="button" className="secondary" onClick={onDone}>
          Cancel
        </button>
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
      setStatus({ ok: true, text: `Connected: ${models.length} model${models.length === 1 ? '' : 's'} available.` });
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
    if (!window.confirm(`Remove the provider "${provider.name}" and its API key? Agents using it will stop answering until you pick another provider.`)) return;
    void run(() => window.agentDesk.providers.remove(provider.id));
  };

  return (
    <div className="item">
      <div className="item-head">
        <strong>{provider.name}</strong>
        <span className="muted small">
          {KIND_LABEL[provider.kind]}
          {provider.baseUrl && ` · ${provider.baseUrl}`}
        </span>
        <span className={provider.hasApiKey ? 'badge ok' : 'badge'}>{provider.hasApiKey ? 'Key saved' : 'No key'}</span>
      </div>
      <form className="key-row" onSubmit={saveKey}>
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={provider.hasApiKey ? 'Enter a new key to replace' : 'Paste API key'}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          disabled={busy}
          aria-label={`${provider.name} API key`}
        />
        <button type="submit" disabled={busy || !key.trim()}>
          Save key
        </button>
        <button
          type="button"
          className="secondary"
          disabled={busy || !provider.hasApiKey}
          onClick={() => void run(() => window.agentDesk.providers.setApiKey(provider.id, null))}
        >
          Remove key
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={() => void test()}>
          Test
        </button>
        <button type="button" className="secondary danger" disabled={busy} onClick={remove}>
          Remove
        </button>
      </form>
      {status && <p className={status.ok ? 'ok-text small' : 'error small'}>{status.text}</p>}
    </div>
  );
}
