import { useEffect, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { AgentInput } from '../../shared/api';
import type { Agent, Provider, ToolAccess } from '../../shared/domain';
import { cacheAgent, errorText, useAgents, useProviders } from './data';

const ACCESS_LABEL: Record<ToolAccess, string> = {
  write: 'Read and change files, tasks',
  read: 'Read files, tasks',
  none: 'No tools (chat only)'
};

/** A sensible first model per provider kind; the user can pick any other. */
const DEFAULT_MODEL: Partial<Record<Provider['kind'], string>> = { anthropic: 'claude-opus-5-5' };

export function AgentsSettings() {
  const agents = useAgents();
  const providers = useProviders();
  const [editing, setEditing] = useState<Agent | 'new' | null>(null);
  const providerName = (id: string | null) => providers.data?.find((p) => p.id === id)?.name;

  return (
    <div className="card">
      <h2>Agents</h2>
      <p className="muted">
        Agents answer in conversations when you mention them (<code>@name</code>), or on their own when they are the
        only agent in the conversation.
      </p>
      {agents.isError && <p className="error">{errorText(agents.error)}</p>}
      {agents.data?.length === 0 && editing === null && <p className="muted">No agents yet.</p>}
      <div className="item-list">
        {agents.data?.map((agent) =>
          editing !== 'new' && editing?.id === agent.id ? (
            <AgentForm key={agent.id} agent={agent} providers={providers.data ?? []} onDone={() => setEditing(null)} />
          ) : (
            <div className="item" key={agent.id}>
              <div className="item-head">
                <strong>@{agent.name}</strong>
                <span className="muted small">
                  {providerName(agent.providerId) ?? <span className="error">no provider</span>} · {agent.model} ·{' '}
                  {ACCESS_LABEL[agent.toolAccess].toLowerCase()}
                  {agent.canRunCommands && agent.toolAccess === 'write' && ', commands'}
                </span>
                <div className="item-actions">
                  <button className="secondary small-btn" onClick={() => setEditing(agent)}>
                    Edit
                  </button>
                  <RemoveAgent agent={agent} />
                </div>
              </div>
              {agent.description && <p className="muted small item-desc">{agent.description}</p>}
            </div>
          )
        )}
      </div>
      {editing === 'new' ? (
        <AgentForm providers={providers.data ?? []} onDone={() => setEditing(null)} />
      ) : (
        <button
          onClick={() => setEditing('new')}
          disabled={!providers.data?.length}
          title={providers.data?.length ? undefined : 'Add a provider first'}
        >
          New agent…
        </button>
      )}
    </div>
  );
}

function RemoveAgent({ agent }: { agent: Agent }) {
  const [error, setError] = useState<string | null>(null);
  const remove = async () => {
    if (!window.confirm(`Remove @${agent.name}? It leaves every conversation; its past messages stay.`)) return;
    try {
      await window.agentDesk.agents.remove(agent.id);
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <>
      <button className="secondary danger small-btn" onClick={() => void remove()}>
        Remove
      </button>
      {error && <span className="error small">{error}</span>}
    </>
  );
}

function AgentForm({ agent, providers, onDone }: { agent?: Agent; providers: Provider[]; onDone(): void }) {
  const client = useQueryClient();
  const [form, setForm] = useState<AgentInput>(() => {
    const provider = providers.find((p) => p.id === agent?.providerId) ?? providers[0];
    return {
      name: agent?.name ?? '',
      description: agent?.description ?? '',
      systemPrompt: agent?.systemPrompt ?? '',
      providerId: provider?.id ?? null,
      model: agent?.model ?? (provider ? (DEFAULT_MODEL[provider.kind] ?? '') : ''),
      toolAccess: agent?.toolAccess ?? 'write',
      canRunCommands: agent?.canRunCommands ?? false,
      maxSteps: agent?.maxSteps ?? 25
    };
  });
  const [models, setModels] = useState<string[]>([]);
  const [modelsNote, setModelsNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof AgentInput>(field: K, value: AgentInput[K]) => setForm((f) => ({ ...f, [field]: value }));

  // Offer the provider's models as suggestions; typing any other name is fine too.
  useEffect(() => {
    if (!form.providerId) return;
    let stale = false;
    setModels([]);
    setModelsNote('Loading models…');
    window.agentDesk.providers.listModels(form.providerId).then(
      (list) => {
        if (stale) return;
        setModels(list);
        setModelsNote(list.length ? null : 'The provider listed no models; type the model name.');
      },
      (err: unknown) => !stale && setModelsNote(`Couldn't load models: ${errorText(err)}`)
    );
    return () => {
      stale = true;
    };
  }, [form.providerId]);

  const chooseProvider = (id: string) => {
    const provider = providers.find((p) => p.id === id);
    setForm((f) => ({ ...f, providerId: id, model: provider ? (DEFAULT_MODEL[provider.kind] ?? '') : '' }));
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const saved = agent ? await window.agentDesk.agents.update(agent.id, form) : await window.agentDesk.agents.create(form);
      cacheAgent(client, saved);
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const listId = `models-${agent?.id ?? 'new'}`;
  return (
    <form className="sub-form" onSubmit={submit}>
      <div className="form-grid">
        <label>
          Name (used as @mention)
          <input value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="coder" spellCheck={false} />
        </label>
        <label>
          Provider
          <select value={form.providerId ?? ''} onChange={(e) => chooseProvider(e.target.value)}>
            {!form.providerId && <option value="">Choose…</option>}
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Model
          <input
            value={form.model}
            onChange={(e) => set('model', e.target.value)}
            list={listId}
            spellCheck={false}
            placeholder="Model name"
          />
          <datalist id={listId}>
            {models.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          {modelsNote && <span className="muted small">{modelsNote}</span>}
        </label>
        <label>
          Description
          <input value={form.description} onChange={(e) => set('description', e.target.value)} placeholder="What this agent is for" />
        </label>
        <label>
          Tools
          <select value={form.toolAccess} onChange={(e) => set('toolAccess', e.target.value as ToolAccess)}>
            {(Object.keys(ACCESS_LABEL) as ToolAccess[]).map((access) => (
              <option key={access} value={access}>
                {ACCESS_LABEL[access]}
              </option>
            ))}
          </select>
          <span className="muted small">Changes wait for your approval unless the workspace applies them automatically.</span>
        </label>
        <div className="field">
          <label className="check">
            <input
              type="checkbox"
              checked={form.canRunCommands === true && form.toolAccess === 'write'}
              disabled={form.toolAccess !== 'write'}
              onChange={(e) => set('canRunCommands', e.target.checked)}
            />
            Can ask to run commands
          </label>
          <span className="muted small">
            {form.toolAccess === 'write'
              ? 'Shell commands such as builds and tests. Each one waits for your approval before it runs.'
              : 'Needs the "Read and change files" tools.'}
          </span>
        </div>
        <label>
          Max steps per reply
          <input
            type="number"
            min={1}
            max={200}
            value={form.maxSteps}
            disabled={form.toolAccess === 'none'}
            onChange={(e) => set('maxSteps', e.target.valueAsNumber)}
          />
          <span className="muted small">Each step is one model call; at the limit the agent sums up and stops.</span>
        </label>
      </div>
      <label>
        Instructions (system prompt)
        <textarea
          rows={5}
          value={form.systemPrompt}
          onChange={(e) => set('systemPrompt', e.target.value)}
          placeholder="e.g. You are a careful senior TypeScript developer. Keep answers short."
        />
      </label>
      {error && <p className="error">{error}</p>}
      <div className="form-actions">
        <button type="submit" disabled={busy || !form.name.trim() || !form.model.trim() || !form.providerId || !Number.isInteger(form.maxSteps)}>
          {agent ? 'Save' : 'Create agent'}
        </button>
        <button type="button" className="secondary" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}
