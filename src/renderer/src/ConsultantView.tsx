import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import type { Benchmark, CompanyPlan, ConsultantMessage, ConsultantSettings, PlanAgent, PlanDecision, PlanReview, Workspace } from '../../shared/domain';
import { NO_REVIEW, decisions, partKey } from '../../shared/planParts';
import { limitIn } from '../../shared/ruleLimit';
import { describeLimit } from './limitText';
import { errorText, useConsultantMessages, useConsultantSettings, useProviders } from './data';
import { ACCESS_LABEL } from './DepartmentAgents';
import { ModelPicker } from './ModelPicker';
import { NewProviderForm } from './ProvidersSettings';
import { known, locale, number, t, type Label } from './i18n';

/** Chats with the consultant, who proposes how to set up and change companies. */
export function ConsultantView({
  workspaces,
  company,
  onCompany,
  onOpenWorkspace
}: {
  workspaces: Workspace[];
  /** The company talked about; null for a new one. */
  company: string | null;
  onCompany(workspaceId: string | null): void;
  onOpenWorkspace(workspaceId: string): void;
}) {
  const settings = useConsultantSettings();
  const messages = useConsultantMessages(company);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const workspace = workspaces.find((w) => w.id === company) ?? null;
  const ready = !!settings.data?.providerId;
  const list = messages.data ?? [];
  const busy = list.some((m) => m.status === 'streaming');

  const run = async (action: () => Promise<unknown>) => {
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorText(err));
    }
  };
  const clear = () => {
    if (!window.confirm(t('Clear this chat with the consultant?\n\nWhat was set up stays as it is.'))) return;
    void run(() => window.agentDesk.consultant.clear(company));
  };

  return (
    <div className="chat consultant">
      <div className="chat-header">
        <h2>{t('Consultant')}</h2>
        <select value={company ?? ''} onChange={(e) => onCompany(e.target.value || null)} aria-label={t('Company to talk about')}>
          <option value="">{t('New company')}</option>
          {workspaces.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </select>
        <div className="header-actions">
          {ready && (
            <button className="secondary small-btn" onClick={() => setEditing(!editing)} title={t('Choose another model for the consultant')}>
              {settings.data!.model}
            </button>
          )}
          {list.length > 0 && (
            <button className="secondary small-btn" disabled={busy} onClick={clear}>
              {t('Clear chat')}
            </button>
          )}
        </div>
        {(error || settings.isError) && <p className="error small header-error">{error ?? errorText(settings.error)}</p>}
      </div>
      {settings.data && (!ready || editing) && <ConsultantSetup settings={settings.data} onDone={() => setEditing(false)} />}
      {ready && (
        <>
          <Messages key={company ?? ''} messages={list} loaded={messages.isSuccess} workspace={workspace} onSetUp={onCompany} onOpenWorkspace={onOpenWorkspace} />
          <Composer key={`c${company ?? ''}`} company={company} busy={busy} />
        </>
      )}
    </div>
  );
}

/** Chooses the consultant's model, from a general provider. */
function ConsultantSetup({ settings, onDone }: { settings: ConsultantSettings; onDone(): void }) {
  const providers = useProviders();
  const general = providers.data?.filter((p) => p.workspaceId === null) ?? [];
  const [providerId, setProviderId] = useState(settings.providerId);
  const [model, setModel] = useState(settings.model);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chosen = providerId ?? general[0]?.id ?? null;

  if (!providers.data) return null;
  const intro = t('The consultant helps you set up and run your companies: describe your project, and it proposes departments, agents and how they work together. You decide what is set up.');
  if (adding || general.length === 0) {
    return (
      <div className="consultant-setup">
        <p className="muted">{intro} {t('It works for all your companies, so it uses a general provider.')}</p>
        <NewProviderForm
          workspaceId={null}
          cancel={general.length > 0}
          onDone={(created) => {
            setAdding(false);
            if (created) {
              setProviderId(created.id);
              setModel('');
            }
          }}
        />
      </div>
    );
  }
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    try {
      await window.agentDesk.consultant.setSettings({ providerId: chosen!, model });
      onDone();
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <div className="consultant-setup">
      <p className="muted">{intro}</p>
      <form className="sub-form" onSubmit={save}>
        <div className="form-grid">
          <label>
            {t('Provider')}
            <select
              value={chosen ?? ''}
              onChange={(e) => {
                setProviderId(e.target.value);
                setModel('');
              }}
            >
              {general.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <ModelPicker providerId={chosen} value={model} onChange={setModel} onPick={setModel} />
        </div>
        <span className="muted small">
          {t('A strong model gives better advice. It gets this chat and the setup of the company you talk about (agents, rules, open tasks, token use), but not your files, the chats in the departments or your API keys.')}{' '}
          {t("To compare models, AgentDesk reads test scores and prices from OpenRouter's public list; nothing of yours is sent there.")}
        </span>
        {error && <p className="error">{error}</p>}
        <div className="form-actions">
          <button type="submit" disabled={!chosen || !model.trim()}>
            {settings.providerId ? t('Save') : t('Start')}
          </button>
          {settings.providerId && (
            <button type="button" className="secondary" onClick={onDone}>
              {t('Cancel')}
            </button>
          )}
          <button type="button" className="link-btn small" onClick={() => setAdding(true)}>
            {t('Add another general provider…')}
          </button>
        </div>
      </form>
    </div>
  );
}

function Messages({
  messages,
  loaded,
  workspace,
  onSetUp,
  onOpenWorkspace
}: {
  messages: ConsultantMessage[];
  loaded: boolean;
  workspace: Workspace | null;
  onSetUp(workspaceId: string): void;
  onOpenWorkspace(workspaceId: string): void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const last = messages.at(-1);
  const answering = messages.some((m) => m.status === 'streaming');
  // Follow the chat only when the user is already at its end.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [last?.id, last?.content.length, last?.status, last?.plan]);

  return (
    <div
      className="messages"
      ref={scroller}
      onScroll={(e) => {
        const el = e.currentTarget;
        atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
    >
      {loaded && messages.length === 0 && (
        <p className="muted empty-chat">
          {workspace
            ? t('Ask about {workspace}: what to change, which agents it needs, or how the departments should work together.', { workspace: workspace.name })
            : t('Describe the project you want to build. The consultant asks what it needs to know and then proposes a company for it.')}
        </p>
      )}
      {messages.map((m) =>
        m.role === 'note' ? (
          <div className="msg msg-system small" key={m.id}>
            {m.content}{' '}
            {workspace && (
              <button className="link-btn small" onClick={() => onOpenWorkspace(workspace.id)}>
                {t('Open {workspace}', { workspace: workspace.name })}
              </button>
            )}
          </div>
        ) : (
          <div className={m.role === 'user' ? 'msg msg-user' : 'msg msg-agent'} key={m.id}>
            <div className="msg-meta">
              <span className="msg-author">{m.role === 'user' ? t('You') : t('Consultant')}</span>
              <span>{new Date(m.createdAt).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })}</span>
            </div>
            <div className="msg-body">
              {m.content}
              {m.status === 'streaming' && !m.activity && <span className="cursor" aria-label={t('Writing')} />}
            </div>
            {m.activity && <p className="muted small consultant-activity">{known(m.activity)}</p>}
            {m.status === 'cancelled' && <p className="muted small">{t('Stopped.')}</p>}
            {m.error && <p className="error small">{m.error}</p>}
            {m.plan && <PlanCard message={m} plan={m.plan} answering={answering} workspace={workspace} onSetUp={onSetUp} />}
            {m.usage && (
              <p className="muted small msg-usage" title={t('Tokens used for this answer')}>
                {t('{input} in · {output} out', { input: number(m.usage.inputTokens), output: number(m.usage.outputTokens) })}
              </p>
            )}
          </div>
        )
      )}
    </div>
  );
}

const agentKey = (department: string, agent: string) => `${department}\n${agent}`;

/**
 * A proposed plan. The user accepts or declines each part, may choose other models and ticks
 * the rules they want. With parts declined, the consultant is asked for a new plan.
 */
function PlanCard({
  message,
  plan,
  answering,
  workspace,
  onSetUp
}: {
  message: ConsultantMessage;
  plan: CompanyPlan;
  /** The consultant is writing, so the plan can't be decided on. */
  answering: boolean;
  workspace: Workspace | null;
  onSetUp(workspaceId: string): void;
}) {
  const review = plan.review ?? NO_REVIEW;
  const ticked = review.rules ?? [];
  const { declined, open: undecided } = decisions(plan);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const providers = useProviders().data?.filter((p) => p.workspaceId === null || p.workspaceId === message.workspaceId) ?? [];
  const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? t('removed provider');
  const pending = message.planStatus === 'pending';
  const open = pending && !answering;

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorText(err));
    }
    setBusy(false);
  };
  const save = (change: Partial<PlanReview>) => void run(() => window.agentDesk.consultant.review(message.id, { ...review, ...change }));
  const setUp = () =>
    run(async () => {
      const made = await window.agentDesk.consultant.apply(message.id);
      if (made) onSetUp(made.id);
    });

  const decision = (key: string, what: string) =>
    message.planStatus !== 'applied' && (
      <Decision
        what={what}
        value={review.parts[key]}
        adjusted={!!plan.adjusted?.includes(key)}
        editable={open && !busy}
        onChange={(value) => save({ parts: { ...review.parts, [key]: value } })}
      />
    );
  const agent = (department: string, a: PlanAgent, key: string) => {
    const chosen = review.models.find((m) => m.department === department && m.agent === a.name);
    return (
      <PlanAgentRow
        key={a.name}
        agent={chosen ? { ...a, providerId: chosen.providerId, model: chosen.model, modelFacts: undefined } : a}
        declined={pending && review.parts[key] === 'declined'}
        decision={decision(key, t('@{agent} in #{department}', { agent: a.name, department }))}
        providers={providers}
        editable={open && !busy}
        onModel={(providerId, model) => save({ models: [...review.models.filter((m) => m !== chosen), { department, agent: a.name, providerId, model }] })}
      />
    );
  };

  return (
    <section className={pending ? 'plan' : 'plan plan-done'} aria-label={t('Proposed plan')}>
      <header className="plan-head">
        <strong>{plan.companyName
          ? t('Plan for {company}', { company: plan.companyName })
          : t('Changes to {company}', { company: workspace?.name ?? t('the company') })}</strong>
        <span className="badge">{t(({ pending: 'Not set up yet', applied: 'Set up', replaced: 'Replaced by a newer plan' } as const)[message.planStatus ?? 'pending'])}</span>
      </header>
      <p>{plan.summary}</p>

      {plan.departments.map((d, i) => (
        <div className="plan-part" key={d.name}>
          <h3>
            #{d.name} <span className="muted small">{plan.companyName ? '' : t('new department')}</span>
          </h3>
          <p className="muted small">
            {d.purpose}
            {d.agents.length > 1 && ` ${t('@{agent} answers other departments.', { agent: d.contact ?? d.agents[0]!.name })}`}
          </p>
          {d.agents.map((a, j) => agent(d.name, a, partKey.departmentAgent(i, j)))}
        </div>
      ))}
      {plan.newAgents.map(({ department, agent: a }, i) => (
        <div className="plan-part" key={agentKey(department, a.name)}>
          <h3>
            #{department} <span className="muted small">{t('new agent')}</span>
          </h3>
          {agent(department, a, partKey.newAgent(i))}
        </div>
      ))}
      {(plan.changes.length > 0 || plan.removals.length > 0 || plan.renames.length > 0) && (
        <div className="plan-part">
          <h3>{t('Changes')}</h3>
          <ul>
            {plan.renames.map((r, i) => (
              <li key={r.department}>
                {t("Rename #{department} to #{name} (also in the agents' instructions)", { department: r.department, name: r.name })}
                {decision(partKey.rename(i), t('renaming #{department}', { department: r.department }))}
              </li>
            ))}
            {plan.changes.map(({ department, agent: name, set }, i) => (
              <li key={agentKey(department, name)}>
                {t('Change @{agent} in #{department}:', { agent: name, department })}{' '}
                {[
                  set.name && t('name @{name}', { name: set.name }),
                  set.description !== undefined && t('role "{role}"', { role: set.description }),
                  set.providerId && t('provider {provider}', { provider: providerName(set.providerId) }),
                  set.model && t('model {model}', { model: set.model }),
                  set.toolAccess && t('tools: {tools}', { tools: t(ACCESS_LABEL[set.toolAccess]) }),
                  set.canRunCommands !== undefined && t(set.canRunCommands ? 'can ask to run commands' : 'can no longer ask to run commands')
                ]
                  .filter(Boolean)
                  .join(', ')}
                {set.instructions !== undefined && <Instructions text={set.instructions} label={t('New instructions')} />}
                {decision(partKey.change(i), t('the change to @{agent} in #{department}', { agent: name, department }))}
              </li>
            ))}
            {plan.removals.map((r, i) => (
              <li key={agentKey(r.department, r.agent)}>
                {t('Remove @{agent} from #{department} (its settings are deleted; its messages stay)', { agent: r.agent, department: r.department })}
                {decision(partKey.removal(i), t('removing @{agent} from #{department}', { agent: r.agent, department: r.department }))}
              </li>
            ))}
          </ul>
        </div>
      )}
      {plan.communication.length > 0 && (
        <div className="plan-part">
          <h3>{t('Working together')}</h3>
          <ul>
            {plan.communication.map((c, i) => (
              <li key={i}>
                #{c.from} → #{c.to}: {c.about}
              </li>
            ))}
          </ul>
        </div>
      )}
      {plan.rules.length > 0 && (
        <div className="plan-part">
          <h3>{message.planStatus === 'applied' ? t('Your rules') : t('Suggested rules')}</h3>
          {plan.rules.map((r, i) => {
            const limit = limitIn(r.text);
            return (
              <label className="check plan-rule" key={i}>
                {message.planStatus !== 'applied' && (
                  <input
                    type="checkbox"
                    disabled={!open || busy}
                    checked={ticked.includes(i)}
                    onChange={(e) => save({ rules: e.target.checked ? [...ticked, i] : ticked.filter((x) => x !== i) })}
                  />
                )}
                <span>
                  {r.text} <span className="muted small">{r.department ? t('Only #{department}', { department: r.department }) : t('All departments')}.</span>
                  {limit && <span className="muted small"> {describeLimit(limit)}</span>}
                </span>
              </label>
            );
          })}
          {pending && <p className="muted small">{t('Tick the ones you want. Only those become rules.')}</p>}
        </div>
      )}
      {error && <p className="error">{error}</p>}
      {pending && (
        <div className="form-actions">
          {declined.length > 0 ? (
            <button disabled={!open || busy || undecided.length > 0} onClick={() => void run(() => window.agentDesk.consultant.revise(message.id))}>
              {t('Ask for a new plan')}
            </button>
          ) : (
            <button disabled={!open || busy || undecided.length > 0} onClick={() => void setUp()}>
              {message.workspaceId === null ? t('Choose folder and set up…') : t('Set up this plan')}
            </button>
          )}
          {undecided.length > 0 && (
            <button
              className="secondary"
              disabled={!open || busy}
              onClick={() => save({ parts: { ...review.parts, ...Object.fromEntries(undecided.map((p) => [p.key, 'accepted' as const])) } })}
            >
              {undecided.length === 1 ? t('Accept the last one') : t('Accept the other {n}', { n: undecided.length })}
            </button>
          )}
          <span className="muted small">
            {undecided.length > 0
              ? t('{n} still to decide.', { n: undecided.length })
              : declined.length > 0
                ? t('The consultant keeps what you accepted and shares out the work of the rest, or offers another way.')
                : t('Want something different? Tell the consultant.')}
          </span>
        </div>
      )}
    </section>
  );
}

/** Accept or decline one part of a plan. */
function Decision({
  what,
  value,
  adjusted,
  editable,
  onChange
}: {
  what: string;
  value: PlanDecision | undefined;
  /** The user accepted it in the plan before, but it is different now. */
  adjusted: boolean;
  editable: boolean;
  onChange(value: PlanDecision): void;
}) {
  const button = (choice: PlanDecision, label: string) => (
    <button
      type="button"
      className={`secondary small-btn decision-${choice}`}
      aria-pressed={value === choice}
      aria-label={`${label}: ${what}`}
      disabled={!editable}
      onClick={() => onChange(choice)}
    >
      {label}
    </button>
  );
  return (
    <div className="plan-decision">
      {button('accepted', t('Accept'))}
      {button('declined', t('Decline'))}
      {adjusted && !value && <span className="muted small">{t('You accepted this before; the consultant changed it.')}</span>}
    </div>
  );
}

function Instructions({ text, label = t('Instructions') }: { text: string; label?: string }) {
  return (
    <details>
      <summary className="small muted">{label}</summary>
      <div className="plan-instructions small">{text || t('None.')}</div>
    </details>
  );
}

const BENCHMARK_LABEL: Record<Benchmark, Label> = {
  general: 'Artificial Analysis intelligence score',
  coding: 'Artificial Analysis coding agent score',
  security: 'Artificial Analysis cyber score',
  web: 'Design Arena website score',
  mobile: 'Design Arena mobile app score',
  games: 'Design Arena game score',
  '3d': 'Design Arena 3D score',
  charts: 'Design Arena chart score',
  languages: 'Artificial Analysis multilingual score',
  engineering: 'Artificial Analysis engineering score',
  finance: 'Artificial Analysis finance score',
  legal: 'Artificial Analysis legal score',
  health: 'Artificial Analysis health score',
  strategy: 'Artificial Analysis strategy score',
  economics: 'Artificial Analysis economics score'
};

/** "Design Arena website score: needs at least 1300, this model has 1345 · $0.3 in / $1.2 out per 1M tokens" */
function describeFit({ benchmark, minScore, modelFacts }: PlanAgent): string {
  const price = modelFacts?.price;
  const score = modelFacts?.score;
  const scores = [
    minScore != null && t('needs at least {score}', { score: minScore }),
    score != null && t('this model has {score}', { score }),
    score === null && t('this model has no score')
  ].filter(Boolean);
  return [
    benchmark && scores.length > 0 && `${t(BENCHMARK_LABEL[benchmark])}: ${scores.join(', ')}`,
    price && t(price.about ? 'about ${input} in / ${output} out per 1M tokens' : '${input} in / ${output} out per 1M tokens', { input: price.input, output: price.output })
  ]
    .filter(Boolean)
    .join(' · ');
}

function PlanAgentRow({
  agent,
  declined,
  decision,
  providers,
  editable,
  onModel
}: {
  agent: PlanAgent;
  declined: boolean;
  decision: ReactNode;
  providers: { id: string; name: string }[];
  editable: boolean;
  onModel(providerId: string, model: string): void;
}) {
  const [draft, setDraft] = useState<{ providerId: string; model: string } | null>(null);
  return (
    <div className={declined ? 'plan-agent plan-declined' : 'plan-agent'}>
      <div>
        <strong>@{agent.name}</strong> {agent.description}
      </div>
      {agent.reason && <div className="small">{agent.reason}</div>}
      {(agent.minScore != null || agent.modelFacts) && <div className="muted small">{describeFit(agent)}</div>}
      <div className="muted small">
        {agent.model} ({providers.find((p) => p.id === agent.providerId)?.name ?? t('removed provider')}) · {t(ACCESS_LABEL[agent.toolAccess])}
        {agent.canRunCommands && ` · ${t('can ask to run commands')}`}
        {editable && !draft && (
          <>
            {' '}
            <button className="link-btn small" onClick={() => setDraft({ providerId: agent.providerId, model: agent.model })}>
              {t('Change model')}
            </button>
          </>
        )}
      </div>
      {editable && draft && (
        <form
          className="sub-form"
          onSubmit={(e) => {
            e.preventDefault();
            onModel(draft.providerId, draft.model.trim());
            setDraft(null);
          }}
        >
          <div className="form-grid">
            <label>
              {t('Provider')}
              <select value={draft.providerId} onChange={(e) => setDraft({ providerId: e.target.value, model: '' })}>
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <ModelPicker
              providerId={draft.providerId}
              value={draft.model}
              onChange={(model) => setDraft({ ...draft, model })}
              onPick={(model) => setDraft({ ...draft, model })}
            />
          </div>
          <div className="form-actions">
            <button type="submit" disabled={!draft.model.trim()}>
              {t('Use this model')}
            </button>
            <button type="button" className="secondary" onClick={() => setDraft(null)}>
              {t('Cancel')}
            </button>
          </div>
        </form>
      )}
      <Instructions text={agent.instructions} />
      {decision}
    </div>
  );
}

function Composer({ company, busy }: { company: string | null; busy: boolean }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => input.current?.focus(), []);

  const send = async () => {
    if (!text.trim() || busy) return;
    setError(null);
    try {
      await window.agentDesk.consultant.send(company, text);
      setText('');
    } catch (err) {
      setError(errorText(err));
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <div className="composer">
      {error && <p className="error small">{error}</p>}
      <div className="composer-row">
        <textarea
          ref={input}
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={t('Write to the consultant (Enter to send, Shift+Enter for a new line)')}
          aria-label={t('Message to the consultant')}
        />
        {busy ? (
          <button className="secondary" onClick={() => window.agentDesk.consultant.stop(company).catch((err: unknown) => setError(errorText(err)))}>
            {t('Stop')}
          </button>
        ) : (
          <button disabled={!text.trim()} onClick={() => void send()}>
            {t('Send')}
          </button>
        )}
      </div>
    </div>
  );
}
