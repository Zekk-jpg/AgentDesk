import { useState, type FormEvent, type KeyboardEvent } from 'react';
import type { Message, TokenUsage, Workspace } from '../../shared/domain';
import { describeLimit, limitIn, limitProblem, namesSeveralLimits } from '../../shared/ruleLimit';
import { errorText, useActiveReplies, useConversations, useUsage, useWorkspaceRules } from './data';

/** Writes a rule: for all departments or one, on its own or about a message. */
export function RuleForm({
  workspaceId,
  message,
  onDone
}: {
  workspaceId: string;
  /** The message the rule is about. */
  message?: Message;
  /** Called when the rule is saved, or when the user cancels (only offered with this). */
  onDone?(): void;
}) {
  const departments = useConversations(workspaceId).data ?? [];
  const [text, setText] = useState('');
  const [scope, setScope] = useState('');
  const [error, setError] = useState<string | null>(null);
  // A message's rule is for all departments or its own; the others are chosen in the Workspace tab.
  const choices = message ? departments.filter((d) => d.id === message.conversationId) : departments;
  const limit = limitIn(text);
  const problem = limit && limitProblem(limit);

  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!text.trim() || problem) return;
    try {
      await window.agentDesk.workspaceRules.add(workspaceId, { text, conversationId: scope || null, messageId: message?.id ?? null });
      setText('');
      setError(null);
      onDone?.();
    } catch (err) {
      setError(errorText(err));
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && onDone) onDone();
    else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void save();
    }
  };

  return (
    <form className={message ? 'rule-add rule-bubble' : 'rule-add'} onSubmit={save}>
      {message && (
        <p className="small muted">
          Your rule about this message. Agents see the message with it, so they know what you mean.
        </p>
      )}
      <textarea
        rows={2}
        autoFocus={!!message}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={message ? 'e.g. Write at most 250 tokens per message.' : 'e.g. Always write tests.'}
        aria-label="New rule"
      />
      {limit && !problem && (
        <p className="small rule-limit" role="status">
          AgentDesk will enforce this: {describeLimit(limit)}
          {namesSeveralLimits(text) && ' Only one limit fits in a rule: add the other one as its own rule.'}
        </p>
      )}
      {problem && <p className="error small">{problem}</p>}
      <div className="rule-actions">
        <select value={scope} onChange={(e) => setScope(e.target.value)} aria-label="Who the rule is for">
          <option value="">All departments</option>
          {choices.map((d) => (
            <option key={d.id} value={d.id}>
              Only #{d.title}
            </option>
          ))}
        </select>
        <button type="submit" className={message ? 'small-btn' : 'secondary small-btn'} disabled={!text.trim() || !!problem}>
          {message ? 'Save rule' : 'Add rule'}
        </button>
        {onDone && (
          <button type="button" className="secondary small-btn" onClick={onDone}>
            Cancel
          </button>
        )}
      </div>
      {error && <p className="error small">{error}</p>}
    </form>
  );
}

/** Standing rules every agent they are for gets with every reply. */
export function CompanyRules({ workspace }: { workspace: Workspace }) {
  const rules = useWorkspaceRules(workspace.id);
  const departments = useConversations(workspace.id).data ?? [];
  const [error, setError] = useState<string | null>(null);

  const remove = async (id: string) => {
    try {
      await window.agentDesk.workspaceRules.remove(id);
      setError(null);
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <section aria-labelledby="company-rules">
      <h3 className="field-label" id="company-rules">
        Company rules
      </h3>
      <p className="muted small">
        Only you make rules, and agents keep to them. Add one here, or choose Make a rule in the ⋯ menu of a message. What you write in a chat is not a rule.
      </p>
      {rules.isError && <p className="error small">{errorText(rules.error)}</p>}
      {rules.data && rules.data.length > 0 && (
        <ul className="rule-list">
          {rules.data.map((rule) => (
            <li key={rule.id} className="rule">
              <p className="rule-text small">{rule.text}</p>
              {rule.about && (
                <blockquote className="rule-quote small muted" title={rule.about.text}>
                  {rule.about.author === 'you' ? 'You' : rule.about.author}: {rule.about.text}
                </blockquote>
              )}
              {rule.limit && <p className="small muted">Enforced: {describeLimit(rule.limit)}</p>}
              <div className="rule-meta small muted">
                <span>
                  {rule.conversationId ? `Only #${departments.find((d) => d.id === rule.conversationId)?.title ?? '…'}` : 'All departments'} ·{' '}
                  {new Date(rule.createdAt).toLocaleDateString()}
                </span>
                <button className="secondary small-btn" onClick={() => void remove(rule.id)} aria-label={`Remove the rule ${rule.text}`}>
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="error small">{error}</p>}
      <RuleForm workspaceId={workspace.id} />
    </section>
  );
}

const total = (usage: TokenUsage) => (usage.inputTokens + usage.outputTokens).toLocaleString();

/** What the agents used, and a way to stop them all. */
export function TokenUse({ workspace }: { workspace: Workspace }) {
  const usage = useUsage(workspace.id).data;
  const active = useActiveReplies(workspace.id).data ?? [];
  const [error, setError] = useState<string | null>(null);

  return (
    <section aria-labelledby="token-use">
      <h3 className="field-label" id="token-use">
        Token use
      </h3>
      {usage && (
        <>
          <p className="small">
            Today {total(usage.today)} · last 7 days {total(usage.week)}
          </p>
          {usage.departments.length > 1 && (
            <ul className="usage-list small muted">
              {usage.departments.map((d) => (
                <li key={d.conversationId}>
                  <span>#{d.title}</span> <span>{total(d.usage)}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <p className="muted small">To set a limit, make it a rule, e.g. “At most 40,000 tokens per request”.</p>
      {error && <p className="error small">{error}</p>}
      {active.length > 0 && (
        <p className="small">
          {active.length} {active.length === 1 ? 'reply' : 'replies'} in progress{' '}
          <button className="secondary small-btn" onClick={() => void window.agentDesk.runs.cancelWorkspace(workspace.id).catch((err: unknown) => setError(errorText(err)))}>
            Stop all agents
          </button>
        </p>
      )}
    </section>
  );
}
