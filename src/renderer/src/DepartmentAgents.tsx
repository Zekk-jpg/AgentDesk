import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { AgentInput } from '../../shared/api';
import { suggestAgentName } from '../../shared/agentName';
import type { Agent, Conversation, Provider, ToolAccess, Workspace } from '../../shared/domain';
import { errorText, useAgents, useConversations, useMembers, useProviders } from './data';
import { ModelPicker } from './ModelPicker';
import { NewProviderForm } from './ProvidersSettings';
import { t, type Label } from './i18n';

export const ACCESS_LABEL: Record<ToolAccess, Label> = {
  write: 'Read and change files, tasks',
  read: 'Read files, tasks',
  none: 'No tools (chat only)'
};

/** A sensible first model per provider kind; the user can pick any other. */
const DEFAULT_MODEL: Partial<Record<Provider['kind'], string>> = { anthropic: 'claude-opus-5-5' };

/** The agents of a department, above its chat: add, change and remove them here. */
export function AgentsBar({ workspace, conversation }: { workspace: Workspace; conversation: Conversation }) {
  const members = useMembers(conversation.id);
  const [editing, setEditing] = useState<Agent | 'new' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const remove = async (agent: Agent) => {
    if (!window.confirm(t('Remove @{agent} from #{department}?\n\nIts settings are deleted; its past messages stay.', { agent: agent.name, department: conversation.title }))) return;
    setError(null);
    try {
      await window.agentDesk.agents.remove(agent.id);
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <div className="agents-bar">
      <span className="muted small">{t('Agents:')}</span>
      {members.data?.length === 0 && <span className="muted small">{t('none yet')}</span>}
      {members.data?.map((agent) => (
        <span className="chip" key={agent.id}>
          <button
            className="chip-name"
            onClick={() => setEditing(agent)}
            title={`${agent.description ? `${agent.description}\n` : ''}${agent.model}\n${t(ACCESS_LABEL[agent.toolAccess])}\n${t('Click to change')}`}
          >
            @{agent.name}
            {!agent.providerId && <span className="error"> {t('(no provider)')}</span>}
          </button>
          <button className="chip-x" aria-label={t('Remove @{agent}', { agent: agent.name })} title={t('Remove')} onClick={() => void remove(agent)}>
            ×
          </button>
        </span>
      ))}
      <button className="secondary small-btn" onClick={() => setEditing('new')}>
        {t('+ Add agent')}
      </button>
      {members.isError && <span className="error small">{errorText(members.error)}</span>}
      {error && <span className="error small">{error}</span>}
      {editing && (
        <Dialog
          title={editing === 'new' ? t('Add an agent to #{department}', { department: conversation.title }) : t('@{agent} in #{department}', { agent: editing.name, department: conversation.title })}
          onClose={() => setEditing(null)}
        >
          <AgentSetup
            workspace={workspace}
            conversation={conversation}
            agent={editing === 'new' ? null : editing}
            members={members.data ?? []}
            onDone={() => setEditing(null)}
          />
        </Dialog>
      )}
    </div>
  );
}

/** A modal dialog; Escape closes it. */
function Dialog({ title, onClose, children }: { title: string; onClose(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <h2>{title}</h2>
      {children}
    </dialog>
  );
}

interface SetupProps {
  workspace: Workspace;
  conversation: Conversation;
  /** Null to add one. */
  agent: Agent | null;
  members: Agent[];
  onDone(): void;
}

/** Waits for the providers, so the form can start with the right one chosen. */
function AgentSetup(props: SetupProps) {
  const providers = useProviders();
  if (providers.isError) return <p className="error">{errorText(providers.error)}</p>;
  if (!providers.data) return <p className="muted">{t('Loading…')}</p>;
  // The workspace's own providers come first, then the general ones.
  const own = providers.data.filter((p) => p.workspaceId === props.workspace.id);
  const general = providers.data.filter((p) => p.workspaceId === null);
  return <AgentForm {...props} own={own} general={general} />;
}

function AgentForm({ workspace, conversation, agent, members, onDone, own, general }: SetupProps & { own: Provider[]; general: Provider[] }) {
  const providers = [...own, ...general];
  const [form, setForm] = useState<AgentInput>(() => {
    // An agent that lost its provider starts with none, so its model isn't sent elsewhere unnoticed.
    const provider = agent ? providers.find((p) => p.id === agent.providerId) : providers[0];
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
  const [nameTyped, setNameTyped] = useState(agent !== null);
  const isContact = agent !== null && (members.find((m) => m.id === conversation.contactAgentId) ?? members[0])?.id === agent.id;
  const [contact, setContact] = useState(isContact);
  const [addingProvider, setAddingProvider] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof AgentInput>(field: K, value: AgentInput[K]) => setForm((f) => ({ ...f, [field]: value }));

  const taken = members.filter((m) => m.id !== agent?.id).map((m) => m.name);

  const chooseProvider = (provider: Provider) =>
    setForm((f) => (f.providerId === provider.id ? f : { ...f, providerId: provider.id, model: DEFAULT_MODEL[provider.kind] ?? '' }));

  const pickModel = (model: string) =>
    setForm((f) => ({ ...f, model, ...(!nameTyped && { name: suggestAgentName(model, taken) }) }));

  const copyFrom = (source: Agent) => {
    const usable = providers.some((p) => p.id === source.providerId);
    setNameTyped(true);
    setForm((f) => ({
      name: suggestAgentName(source.name, taken),
      description: source.description,
      systemPrompt: source.systemPrompt,
      providerId: usable ? source.providerId : f.providerId,
      model: usable ? source.model : f.model,
      toolAccess: source.toolAccess,
      canRunCommands: source.canRunCommands,
      maxSteps: source.maxSteps
    }));
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const saved = agent ? await window.agentDesk.agents.update(agent.id, form) : await window.agentDesk.agents.create(conversation.id, form);
      if (contact && !isContact) await window.agentDesk.conversations.setContact(conversation.id, saved.id);
      onDone();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  if (addingProvider || providers.length === 0) {
    return (
      <>
        <p className="muted">
          {providers.length === 0
            ? t('Agents get their models from a provider, such as OpenRouter. Add one for {workspace} with its API key first.', { workspace: workspace.name })
            : t('The new provider is for {workspace} only.', { workspace: workspace.name })}
        </p>
        <NewProviderForm
          workspaceId={workspace.id}
          onDone={(created) => {
            setAddingProvider(false);
            if (created) chooseProvider(created);
            else if (providers.length === 0) onDone();
          }}
        />
      </>
    );
  }

  const option = (p: Provider) => (
    <option key={p.id} value={p.id}>
      {p.name}
    </option>
  );

  return (
    <form className="sub-form" onSubmit={submit}>
      {!agent && <CopyFrom workspaceId={workspace.id} onCopy={copyFrom} />}
      <div className="form-grid">
        <div className="model-picker">
          <label htmlFor="agent-provider">{t('Provider')}</label>
          <select
            id="agent-provider"
            value={form.providerId ?? ''}
            onChange={(e) => {
              const provider = providers.find((p) => p.id === e.target.value);
              if (provider) chooseProvider(provider);
            }}
          >
            {!form.providerId && <option value="">{t('Choose…')}</option>}
            {own.length > 0 && <optgroup label={workspace.name}>{own.map(option)}</optgroup>}
            {general.length > 0 && <optgroup label={t('General')}>{general.map(option)}</optgroup>}
          </select>
          <button type="button" className="link-btn small add-provider" onClick={() => setAddingProvider(true)}>
            {t('Add another provider…')}
          </button>
        </div>
        <ModelPicker providerId={form.providerId} value={form.model} onChange={(model) => set('model', model)} onPick={pickModel} />
        <label>
          {t('Name (used as @mention)')}
          <input
            value={form.name}
            onChange={(e) => {
              setNameTyped(e.target.value !== '');
              set('name', e.target.value);
            }}
            placeholder="coder"
            spellCheck={false}
          />
        </label>
        <label>
          {t('Description')}
          <input value={form.description} onChange={(e) => set('description', e.target.value)} placeholder={t('What this agent is for')} />
        </label>
        <label>
          {t('Tools')}
          <select value={form.toolAccess} onChange={(e) => set('toolAccess', e.target.value as ToolAccess)}>
            {(Object.keys(ACCESS_LABEL) as ToolAccess[]).map((access) => (
              <option key={access} value={access}>
                {t(ACCESS_LABEL[access])}
              </option>
            ))}
          </select>
          <span className="muted small">{t('Changes wait for your approval unless the workspace applies them automatically.')}</span>
        </label>
        <div className="field">
          <label className="check">
            <input
              type="checkbox"
              checked={form.canRunCommands === true && form.toolAccess === 'write'}
              disabled={form.toolAccess !== 'write'}
              onChange={(e) => set('canRunCommands', e.target.checked)}
            />
            {t('Can ask to run commands')}
          </label>
          <span className="muted small">
            {form.toolAccess === 'write'
              ? t('Shell commands such as builds and tests. Each one waits for your approval, unless you allowed that exact command.')
              : t('Needs the "Read and change files" tools.')}
          </span>
        </div>
        {members.some((m) => m.id !== agent?.id) && (
          <div className="field">
            <label className="check">
              <input type="checkbox" checked={contact} disabled={isContact} onChange={(e) => setContact(e.target.checked)} />
              {t('Answers for #{department}', { department: conversation.title })}
            </label>
            <span className="muted small">
              {isContact
                ? t('Gets what other departments write to this one. Choose another agent for it there.')
                : t('Gets what other departments write to this one, unless they name another agent.')}
            </span>
          </div>
        )}
        <label>
          {t('Max steps per reply')}
          <input
            type="number"
            min={1}
            max={200}
            value={Number.isNaN(form.maxSteps) ? '' : form.maxSteps}
            disabled={form.toolAccess === 'none'}
            onChange={(e) => set('maxSteps', e.target.valueAsNumber)}
          />
          <span className="muted small">{t('Each step is one model call; at the limit the agent sums up and stops.')}</span>
        </label>
      </div>
      <label>
        {t('Instructions for this department (system prompt)')}
        <textarea
          rows={4}
          value={form.systemPrompt}
          onChange={(e) => set('systemPrompt', e.target.value)}
          placeholder={t('e.g. You are a careful senior TypeScript developer. Keep answers short.')}
        />
      </label>
      {error && <p className="error">{error}</p>}
      <div className="form-actions">
        <button type="submit" disabled={busy || !form.name.trim() || !form.model.trim() || !form.providerId || !Number.isInteger(form.maxSteps)}>
          {agent ? t('Save') : t('Add agent')}
        </button>
        <button type="button" className="secondary" onClick={onDone}>
          {t('Cancel')}
        </button>
      </div>
    </form>
  );
}

/** Fills the form from an agent of another department, or one left without a department. */
function CopyFrom({ workspaceId, onCopy }: { workspaceId: string; onCopy(agent: Agent): void }) {
  const agents = useAgents(workspaceId).data ?? [];
  const spare = useAgents(null).data ?? [];
  const departments = useConversations(workspaceId).data ?? [];
  const all = [...agents, ...spare];
  if (all.length === 0) return null;
  const where = (agent: Agent) => departments.find((d) => d.id === agent.conversationId)?.title;
  return (
    <label>
      {t('Copy settings from (optional)')}
      <select
        defaultValue=""
        onChange={(e) => {
          const source = all.find((a) => a.id === e.target.value);
          if (source) onCopy(source);
        }}
      >
        <option value="">{t('Start fresh')}</option>
        {all.map((a) => (
          <option key={a.id} value={a.id}>
            @{a.name} {where(a) ? t('in #{department}', { department: where(a)! }) : t('(no department)')} · {a.model}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Agents from versions where agents were shared, that no conversation used. Shown only if any. */
export function SpareAgents() {
  const agents = useAgents(null).data ?? [];
  const [error, setError] = useState<string | null>(null);
  if (agents.length === 0) return null;

  const remove = (agent: Agent) => {
    if (!window.confirm(t('Delete @{agent} and its settings?', { agent: agent.name }))) return;
    setError(null);
    window.agentDesk.agents.remove(agent.id).catch((err: unknown) => setError(errorText(err)));
  };

  return (
    <div className="card">
      <h2>{t('Agents without a department')}</h2>
      <p className="muted">
        {t("Agents now belong to a department. These weren't in any conversation; to use one, choose it under \"Copy settings from\" when you add an agent to a department.")}
      </p>
      <div className="item-list">
        {agents.map((agent) => (
          <div className="item" key={agent.id}>
            <div className="item-head">
              <strong>@{agent.name}</strong>
              <span className="muted small">{agent.model}</span>
              <div className="item-actions">
                <button className="secondary danger small-btn" onClick={() => remove(agent)}>
                  {t('Delete')}
                </button>
              </div>
            </div>
            {agent.description && <p className="muted small item-desc">{agent.description}</p>}
          </div>
        ))}
      </div>
      {error && <p className="error small">{error}</p>}
    </div>
  );
}
