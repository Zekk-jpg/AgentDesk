import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { errorText } from './data';

const PROVIDERS = [
  { id: 'openai', label: 'OpenAI' },
  { id: 'anthropic', label: 'Anthropic' },
  { id: 'openrouter', label: 'OpenRouter' }
] as const;

const secretId = (providerId: string) => `provider.${providerId}.api-key`;

export function ProviderKeys() {
  return (
    <div className="card">
      <h2>AI provider keys</h2>
      <p className="muted">
        Keys are encrypted by your operating system and stored only on this computer. They can be
        replaced or removed here, but never shown again.
      </p>
      {PROVIDERS.map((provider) => (
        <ProviderKeyRow key={provider.id} id={provider.id} label={provider.label} />
      ))}
    </div>
  );
}

function ProviderKeyRow({ id, label }: { id: string; label: string }) {
  const [saved, setSaved] = useState<boolean | null>(null);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setSaved(await window.agentDesk.secrets.has(secretId(id)));
  }, [id]);

  useEffect(() => {
    refresh().catch((err: unknown) => setError(errorText(err)));
  }, [refresh]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    const key = value.trim();
    if (!key) return;
    void run(async () => {
      await window.agentDesk.secrets.set(secretId(id), key);
      setValue('');
    });
  };

  return (
    <form className="key-row" onSubmit={onSubmit}>
      <span className="key-label">{label}</span>
      <span className={saved ? 'badge ok' : 'badge'}>{saved === null ? '…' : saved ? 'Saved' : 'Not set'}</span>
      <input
        type="password"
        autoComplete="off"
        spellCheck={false}
        placeholder={saved ? 'Enter a new key to replace' : 'Paste API key'}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        disabled={busy}
        aria-label={`${label} API key`}
      />
      <button type="submit" disabled={busy || !value.trim()}>
        Save
      </button>
      <button
        type="button"
        className="secondary"
        disabled={busy || !saved}
        onClick={() => void run(() => window.agentDesk.secrets.delete(secretId(id)))}
      >
        Remove
      </button>
      {error && <p className="error key-error">{error}</p>}
    </form>
  );
}
