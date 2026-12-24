import { useEffect, useState, type FormEvent } from 'react';
import type { TokenUsage, Workspace } from '../../shared/domain';
import { errorText, useActiveReplies, useUsage, useWorkspaceRules } from './data';

/** Standing rules every agent of the workspace gets, in every department. */
export function CompanyRules({ workspace }: { workspace: Workspace }) {
  const rules = useWorkspaceRules(workspace.id);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);

  const run = async (action: () => Promise<unknown>) => {
    setError(null);
    try {
      await action();
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    }
  };
  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (text.trim() && (await run(() => window.agentDesk.workspaceRules.add(workspace.id, text)))) setText('');
  };

  return (
    <section aria-labelledby="company-rules">
      <h3 className="field-label" id="company-rules">
        Company rules
      </h3>
      <p className="muted small">You make the rules: every agent in every department keeps to these. What you tell agents about how to work is saved here too.</p>
      {rules.isError && <p className="error small">{errorText(rules.error)}</p>}
      {rules.data && rules.data.length > 0 && (
        <ul className="rule-list">
          {rules.data.map((rule) => (
            <li key={rule.id} className="rule">
              <p className="rule-text small">{rule.text}</p>
              <div className="rule-meta small muted">
                <span>
                  {rule.createdBy === 'you' ? 'Added by you' : `You told ${rule.createdBy}`} · {new Date(rule.createdAt).toLocaleDateString()}
                </span>
                <button
                  className="secondary small-btn"
                  onClick={() => void run(() => window.agentDesk.workspaceRules.remove(rule.id))}
                  aria-label={`Remove the rule ${rule.text}`}
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <form className="rule-add" onSubmit={add}>
        <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. Always write tests." aria-label="New rule" />
        <button type="submit" className="secondary small-btn" disabled={!text.trim()}>
          Add rule
        </button>
      </form>
      {error && <p className="error small">{error}</p>}
    </section>
  );
}

const total = (usage: TokenUsage) => (usage.inputTokens + usage.outputTokens).toLocaleString();

/** A number that can be left empty; saved on Enter or when it loses focus. */
function LimitInput(props: {
  id: string;
  label: string;
  help: string;
  placeholder: string;
  min: number;
  value: number | null;
  onSave(limit: number | null): Promise<unknown>;
}) {
  const saved = props.value === null ? '' : String(props.value);
  const [text, setText] = useState(saved);
  const [error, setError] = useState<string | null>(null);

  // An agent may have changed it, from what the user said in chat.
  useEffect(() => setText(saved), [saved]);

  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    if (text.trim() === saved) return setError(null);
    try {
      await props.onSave(text.trim() ? Number(text) : null);
      setError(null);
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <form onSubmit={save} noValidate>
      <label className="small" htmlFor={props.id}>
        {props.label}
      </label>
      <input
        id={props.id}
        type="number"
        min={props.min}
        step={1}
        value={text}
        placeholder={props.placeholder}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => void save()}
      />
      <p className="muted small">{props.help}</p>
      {error && <p className="error small">{error}</p>}
    </form>
  );
}

/** What the agents used, the optional limit, and a way to stop them all. */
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
      <LimitInput
        id="token-limit"
        label="Most tokens per message you send"
        help="Counts every reply it leads to, in all departments. AgentDesk stops the agents there."
        placeholder="No limit"
        min={1000}
        value={workspace.tokenLimit}
        onSave={(limit) => window.agentDesk.workspaceRules.setTokenLimit(workspace.id, limit)}
      />
      <LimitInput
        id="chat-limit"
        label="Most tokens of a chat sent to another department"
        help="The newest messages are kept. 0 sends only the message itself."
        placeholder="The whole chat"
        min={0}
        value={workspace.chatTokenLimit}
        onSave={(limit) => window.agentDesk.workspaceRules.setChatLimit(workspace.id, limit)}
      />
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
