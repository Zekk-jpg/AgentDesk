import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { Agent, Conversation, Message, ToolStep, Workspace } from '../../shared/domain';
import { errorText, useAgents, useChangeSets, useMembers, useMessages, useRunSteps } from './data';

export function ChatView({
  workspace,
  conversation,
  onReviewChanges
}: {
  workspace: Workspace;
  conversation: Conversation;
  onReviewChanges(changeSetId: string): void;
}) {
  return (
    <div className="chat">
      <ChatHeader conversation={conversation} workspace={workspace} />
      <AgentsBar conversationId={conversation.id} />
      <MessageList conversationId={conversation.id} workspaceId={workspace.id} onReviewChanges={onReviewChanges} />
      <Composer conversationId={conversation.id} />
    </div>
  );
}

function ChatHeader({ conversation, workspace }: { conversation: Conversation; workspace: Workspace }) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(conversation.title);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setTitle(conversation.title), [conversation.title]);

  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    if (title.trim() === conversation.title) return setEditing(false);
    try {
      await window.agentDesk.conversations.rename(conversation.id, title);
      setEditing(false);
      setError(null);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const remove = async () => {
    if (!window.confirm(`Delete "${conversation.title}" and all of its messages? This cannot be undone.`)) return;
    try {
      await window.agentDesk.conversations.delete(conversation.id);
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <header className="chat-header">
      {editing ? (
        <form onSubmit={save} className="title-form">
          <input
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={() => void save()}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setTitle(conversation.title);
                setEditing(false);
              }
            }}
            aria-label="Conversation name"
          />
        </form>
      ) : (
        <h2 title="Double-click to rename" onDoubleClick={() => setEditing(true)}>
          # {conversation.title}
        </h2>
      )}
      <span className="muted small header-path">{workspace.name}</span>
      <div className="header-actions">
        <button className="secondary small-btn" onClick={() => setEditing(true)}>
          Rename
        </button>
        <button className="secondary small-btn" onClick={remove}>
          Delete
        </button>
      </div>
      {error && <p className="error small header-error">{error}</p>}
    </header>
  );
}

function MessageList({
  conversationId,
  workspaceId,
  onReviewChanges
}: {
  conversationId: string;
  workspaceId: string;
  onReviewChanges(changeSetId: string): void;
}) {
  const query = useMessages(conversationId);
  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  // Pages are newest-first; show oldest at the top.
  const messages = query.data ? query.data.pages.slice().reverse().flatMap((p) => p.messages) : [];
  const last = messages.at(-1);
  const followKey = `${last?.id}:${last?.content.length}:${last?.status}`;
  const firstStreaming = messages.find((m) => m.status === 'streaming')?.id;

  // Follow new messages and streaming text only when the user is already at the bottom.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [followKey]);

  const onScroll = () => {
    const el = scroller.current;
    if (el) stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };

  return (
    <div className="messages" ref={scroller} onScroll={onScroll}>
      {query.hasNextPage && (
        <button className="secondary load-older" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          {query.isFetchingNextPage ? 'Loading…' : 'Load older messages'}
        </button>
      )}
      {query.isError && <p className="error">{errorText(query.error)}</p>}
      {query.isSuccess && messages.length === 0 && (
        <p className="muted empty-chat">No messages yet. Add an agent above, then write to it; with more than one agent, mention who should answer with @name.</p>
      )}
      {messages.map((m) => (
        <MessageItem
          key={m.id}
          message={m}
          // Replies take turns: any reply after the first one still streaming is waiting.
          waiting={m.status === 'streaming' && m.id !== firstStreaming}
          workspaceId={workspaceId}
          onReviewChanges={onReviewChanges}
        />
      ))}
    </div>
  );
}

function AgentsBar({ conversationId }: { conversationId: string }) {
  const members = useMembers(conversationId);
  const agents = useAgents();
  const [error, setError] = useState<string | null>(null);
  const others = (agents.data ?? []).filter((a) => !members.data?.some((m) => m.id === a.id));

  const act = async (action: () => Promise<void>) => {
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorText(err));
    }
  };

  return (
    <div className="agents-bar">
      <span className="muted small">Agents:</span>
      {members.data?.length === 0 && <span className="muted small">none yet</span>}
      {members.data?.map((agent) => (
        <span className="chip" key={agent.id} title={`${agent.description || agent.model}`}>
          @{agent.name}
          <button
            className="chip-x"
            aria-label={`Remove @${agent.name} from this conversation`}
            title="Remove from this conversation"
            onClick={() => void act(() => window.agentDesk.agents.removeMember(conversationId, agent.id))}
          >
            ×
          </button>
        </span>
      ))}
      {others.length > 0 && (
        <select
          className="add-agent"
          value=""
          aria-label="Add an agent to this conversation"
          onChange={(e) => {
            const agentId = e.target.value;
            if (agentId) void act(() => window.agentDesk.agents.addMember(conversationId, agentId));
          }}
        >
          <option value="">+ Add agent</option>
          {others.map((a) => (
            <option key={a.id} value={a.id}>
              @{a.name}
            </option>
          ))}
        </select>
      )}
      {agents.data?.length === 0 && <span className="muted small">Create agents in Settings.</span>}
      {error && <span className="error small">{error}</span>}
    </div>
  );
}

const formatTokens = (n: number) => n.toLocaleString();

function MessageItem({
  message,
  waiting,
  workspaceId,
  onReviewChanges
}: {
  message: Message;
  waiting: boolean;
  workspaceId: string;
  onReviewChanges(changeSetId: string): void;
}) {
  const time = new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const author =
    message.authorKind === 'agent' ? `@${message.authorName ?? 'agent'}` : message.authorKind === 'user' ? 'You' : 'System';
  const streaming = message.status === 'streaming';
  const [stopping, setStopping] = useState(false);
  const steps = useRunSteps(message.authorKind === 'agent' ? message.runId : null).data ?? [];
  const current = streaming ? steps.findLast((s) => s.status === 'running') : undefined;
  const activity = waiting
    ? 'waiting for its turn…'
    : current
      ? `${current.name} ${current.target}…`
      : steps.length
        ? 'working…'
        : message.content
          ? 'writing…'
          : 'thinking…';

  if (message.authorKind === 'system') {
    return (
      <p className="msg-system small" role="note">
        {message.content}
      </p>
    );
  }

  const stop = async () => {
    if (!message.runId) return;
    setStopping(true);
    try {
      await window.agentDesk.runs.cancel(message.runId);
    } catch {
      setStopping(false);
    }
  };

  return (
    <article className={`msg msg-${message.authorKind} msg-${message.status}`} aria-busy={streaming}>
      <div className="msg-meta">
        <span className="msg-author">{author}</span>
        <time dateTime={message.createdAt} title={new Date(message.createdAt).toLocaleString()}>
          {time}
        </time>
        {streaming && (
          <>
            <span className="muted small activity">{activity}</span>
            <button className="secondary small-btn stop-btn" disabled={stopping} onClick={() => void stop()}>
              Stop
            </button>
          </>
        )}
      </div>
      {steps.length > 0 && <ToolSteps steps={steps} live={streaming} />}
      {(message.content || (streaming && !current && !waiting)) && (
        <div className="msg-body">
          {message.content}
          {streaming && <span className="cursor" aria-hidden="true" />}
        </div>
      )}
      {message.changeSetId && (
        <ChangesNote workspaceId={workspaceId} changeSetId={message.changeSetId} onReview={onReviewChanges} />
      )}
      {message.status === 'cancelled' && <p className="muted small msg-note">Stopped.</p>}
      {message.error && <p className={`small msg-note ${message.status === 'error' ? 'error' : 'muted'}`}>{message.error}</p>}
      {message.usage && (
        <p className="muted small msg-usage" title="Tokens used for this reply">
          {formatTokens(message.usage.inputTokens)} in · {formatTokens(message.usage.outputTokens)} out
        </p>
      )}
    </article>
  );
}
const STEP_ICON: Record<ToolStep['status'], string> = { running: '…', ok: '✓', error: '✗' };

/** The tools a reply used: open while it works, folded afterwards. */
function ToolSteps({ steps, live }: { steps: ToolStep[]; live: boolean }) {
  const failed = steps.filter((s) => s.status === 'error').length;
  const [open, setOpen] = useState(live);
  useEffect(() => {
    if (!live) setOpen(false);
  }, [live]);
  const shown = live ? steps.slice(-8) : steps;
  return (
    <details className="steps" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="small muted">
        {steps.length} tool call{steps.length === 1 ? '' : 's'}
        {failed > 0 && ` · ${failed} failed`}
      </summary>
      <ol className="step-list">
        {live && steps.length > shown.length && <li className="muted small">… {steps.length - shown.length} earlier</li>}
        {shown.map((step) => (
          <li key={step.id} className={`step step-${step.status}`} title={step.detail ?? undefined}>
            <span className="step-icon" aria-label={step.status}>
              {STEP_ICON[step.status]}
            </span>
            <span className="mono">{step.name}</span> <span className="step-target">{step.target}</span>
            {step.detail && <span className="muted step-detail"> — {step.detail}</span>}
          </li>
        ))}
      </ol>
    </details>
  );
}

function ChangesNote({
  workspaceId,
  changeSetId,
  onReview
}: {
  workspaceId: string;
  changeSetId: string;
  onReview(changeSetId: string): void;
}) {
  const set = useChangeSets(workspaceId).data?.find((s) => s.id === changeSetId);
  if (!set) return null;
  const state = { pending: 'waiting for review', applied: 'applied', rejected: 'rejected', reverted: 'reverted' }[set.status];
  return (
    <div className={`changes-note changes-${set.status}`}>
      <span className="small">
        Changed {set.files.length} file{set.files.length === 1 ? '' : 's'} · {state}
      </span>
      <button className="secondary small-btn" onClick={() => onReview(set.id)}>
        {set.status === 'pending' ? 'Review' : 'View'}
      </button>
    </div>
  );
}

/** The `@partial` being typed just before the caret, if any. */
function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const match = /(?:^|[^\w@])@([A-Za-z0-9_-]*)$/.exec(text.slice(0, caret));
  if (!match) return null;
  return { start: caret - match[1]!.length - 1, query: match[1]! };
}

function Composer({ conversationId }: { conversationId: string }) {
  const [text, setText] = useState('');
  const [caret, setCaret] = useState(0);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const agents = useAgents();
  const members = useMembers(conversationId);
  const messages = useMessages(conversationId);
  // Replies in progress; their Stop buttons live here so they never scroll out of view.
  const replying = (messages.data?.pages[0]?.messages ?? []).filter((m) => m.status === 'streaming' && m.runId);

  useEffect(() => input.current?.focus(), [conversationId]);

  // Members first, then every other agent (mentioning one adds it to the conversation).
  const mention = mentionAt(text, caret);
  const candidates: Agent[] = mention
    ? [
        ...(members.data ?? []),
        ...(agents.data ?? []).filter((a) => !members.data?.some((m) => m.id === a.id))
      ].filter((a) => a.name.toLowerCase().startsWith(mention.query.toLowerCase()))
    : [];

  const complete = (agent: Agent) => {
    if (!mention) return;
    const next = `${text.slice(0, mention.start)}@${agent.name} ${text.slice(caret)}`;
    const position = mention.start + agent.name.length + 2;
    setText(next);
    setCaret(position);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(position, position);
    });
  };

  const send = async () => {
    if (!text.trim() || sending) return;
    setSending(true);
    setError(null);
    try {
      await window.agentDesk.messages.send(conversationId, text);
      setText('');
      setCaret(0);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
      input.current?.focus();
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Tab completes a mention.
    if (event.key === 'Tab' && candidates[0]) {
      event.preventDefault();
      complete(candidates[0]);
      return;
    }
    // Enter sends; Shift+Enter adds a line. Don't send while an IME is composing (e.g. CJK input).
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  const memberCount = members.data?.length ?? 0;
  const placeholder =
    memberCount === 1
      ? `Message @${members.data![0]!.name}…`
      : memberCount > 1
        ? 'Mention who should answer with @name…'
        : 'Write a message…';

  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      {error && <p className="error small">{error}</p>}
      {replying.length > 0 && (
        <div className="replying" aria-live="polite">
          {replying.length > 1 && (
            <button
              type="button"
              className="secondary small-btn"
              onClick={() =>
                void window.agentDesk.runs.cancelConversation(conversationId).catch((err: unknown) => setError(errorText(err)))
              }
            >
              Stop all
            </button>
          )}
          {replying.map((m) => (
            <span key={m.id} className="replying-item">
              <span className="muted small">@{m.authorName ?? 'agent'} is replying…</span>
              <button
                type="button"
                className="secondary small-btn"
                onClick={() => void window.agentDesk.runs.cancel(m.runId!).catch((err: unknown) => setError(errorText(err)))}
              >
                Stop
              </button>
            </span>
          ))}
        </div>
      )}
      {candidates.length > 0 && (
        <div className="mention-list" role="listbox" aria-label="Mention an agent">
          {candidates.slice(0, 6).map((agent, i) => (
            <button
              type="button"
              role="option"
              aria-selected={i === 0}
              key={agent.id}
              className={i === 0 ? 'mention active' : 'mention'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => complete(agent)}
            >
              @{agent.name}
              {agent.description && <span className="muted small"> {agent.description}</span>}
            </button>
          ))}
          <span className="muted small mention-hint">Tab to complete</span>
        </div>
      )}
      <div className="composer-row">
        <textarea
          ref={input}
          rows={Math.min(8, Math.max(1, text.split('\n').length))}
          placeholder={placeholder}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setCaret(e.target.selectionStart);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          aria-label="Message"
          title="Enter sends, Shift+Enter adds a line"
        />
        <button type="submit" disabled={sending || !text.trim()}>
          Send
        </button>
      </div>
    </form>
  );
}