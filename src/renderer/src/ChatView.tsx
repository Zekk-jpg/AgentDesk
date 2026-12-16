import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent } from 'react';
import type { Agent, AttachmentInfo, CommandDecision, Conversation, LiveCommand, Message, ToolStep, Workspace } from '../../shared/domain';
import { errorText, useAgents, useChangeSets, useImageUrl, useLiveCommands, useMembers, useMessages, useRunSteps, useSummary } from './data';

/** Matches the main process's limits, so mistakes show before sending. */
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

interface PendingImage {
  key: string;
  name: string;
  data: Uint8Array;
  url: string;
}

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
      <SummaryNote conversationId={conversation.id} />
      <MessageList conversationId={conversation.id} workspaceId={workspace.id} onReviewChanges={onReviewChanges} />
      <Composer conversationId={conversation.id} />
    </div>
  );
}

/** Tells the person when agents no longer see the conversation's older messages in full. */
function SummaryNote({ conversationId }: { conversationId: string }) {
  const summary = useSummary(conversationId).data;
  if (!summary) return null;
  return (
    <details className="summary-note">
      <summary className="small muted">
        Agents see a summary of the first {summary.messageCount} messages instead of the messages themselves.
      </summary>
      <div className="summary-text small">{summary.content}</div>
      <p className="muted small">
        Written by @{summary.agentName ?? 'agent'}
        {summary.model && ` (${summary.model})`} on {new Date(summary.createdAt).toLocaleString()}.
      </p>
    </details>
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
  const commands = useLiveCommands(conversationId).data ?? [];
  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  // Pages are newest-first; show oldest at the top.
  const messages = query.data ? query.data.pages.slice().reverse().flatMap((p) => p.messages) : [];
  const last = messages.at(-1);
  const followKey = `${last?.id}:${last?.content.length}:${last?.status}:${commands.map((c) => `${c.id}${c.state}${c.output.length}`).join()}`;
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
          command={m.runId ? commands.find((c) => c.runId === m.runId) : undefined}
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
  command,
  workspaceId,
  onReviewChanges
}: {
  message: Message;
  waiting: boolean;
  /** A command this reply wants to run or is running. */
  command: LiveCommand | undefined;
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
    : command?.state === 'awaiting-approval'
      ? 'waiting for your approval…'
      : command?.state === 'running'
        ? 'running a command…'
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
      {command && <CommandCard command={command} />}
      {message.attachments.length > 0 && (
        <div className="msg-images">
          {message.attachments.map((a) => (
            <AttachedImage key={a.id} attachment={a} />
          ))}
        </div>
      )}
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
function AttachedImage({ attachment }: { attachment: AttachmentInfo }) {
  const url = useImageUrl(attachment.id);
  const [large, setLarge] = useState(false);
  const label = `${attachment.name} (${formatBytes(attachment.size)})`;
  if (!url) return <span className="msg-image placeholder" title={label} />;
  return (
    <button type="button" className={`msg-image${large ? ' large' : ''}`} onClick={() => setLarge(!large)} title={label} aria-label={large ? `Shrink ${attachment.name}` : `Enlarge ${attachment.name}`}>
      <img src={url} alt={attachment.name} />
    </button>
  );
}

function formatBytes(n: number): string {
  return n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function formatElapsed(since: string | null, now: number): string {
  if (!since) return '';
  const seconds = Math.max(0, Math.round((now - Date.parse(since)) / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

/** A command an agent wants to run (with the user's choices) or is running (with its output so far). */
function CommandCard({ command }: { command: LiveCommand }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remember, setRemember] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const running = command.state === 'running';
  const files = command.unappliedFiles;
  const output = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  useLayoutEffect(() => {
    if (output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [command.output]);

  const decide = async (decision: CommandDecision) => {
    setBusy(true);
    setError(null);
    try {
      await window.agentDesk.commands.decide(command.id, decision, { remember: remember && decision !== 'deny' });
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <div className={`command-card${running ? ' running' : ' asking'}`} role="group" aria-label={running ? 'Running command' : 'Command waiting for approval'}>
      <p className="small command-head">
        {running ? (
          <>
            Running{command.cwd && <> in <span className="mono">{command.cwd}</span></>} · {formatElapsed(command.startedAt, now)}
            {command.allowedByRule && <span className="muted"> · allowed without asking</span>}
          </>
        ) : (
          <>
            <strong>@{command.agentName}</strong> wants to run{command.cwd && <> in <span className="mono">{command.cwd}</span></>}:
          </>
        )}
      </p>
      <pre className="command-line">{command.command}</pre>
      {running ? (
        <pre className="command-output" ref={output}>
          {command.output || 'No output yet.'}
        </pre>
      ) : (
        <>
          {files.length > 0 && (
            <p className="small">
              This conversation has unapplied changes to {files.length} file{files.length === 1 ? '' : 's'} (
              <span className="mono">{files.slice(0, 5).join(', ')}{files.length > 5 ? ', …' : ''}</span>). The command sees them only if you apply them
              first.
            </p>
          )}
          <p className="muted small">
            It runs on your computer with your permissions and can change or delete files outside the change review. It is stopped after{' '}
            {command.timeoutSeconds} s.
          </p>
          <label className="check small remember">
            <input type="checkbox" checked={remember} disabled={busy} onChange={(e) => setRemember(e.target.checked)} />
            Always allow this exact command here, without asking
          </label>
          {remember && (
            <p className="muted small">
              Any agent in this workspace that can run commands may then run it
              {command.cwd ? ' in this folder' : ''} without asking.
              {files.length > 0 && ' Your choice about unapplied changes is remembered too.'} You can remove it in the Workspace tab.
            </p>
          )}
          <div className="command-actions">
            {files.length > 0 ? (
              <>
                <button disabled={busy} onClick={() => void decide('apply-and-run')}>
                  Apply changes and run
                </button>
                <button className="secondary" disabled={busy} onClick={() => void decide('run')}>
                  Run without them
                </button>
              </>
            ) : (
              <button disabled={busy} onClick={() => void decide('run')}>
                Run
              </button>
            )}
            <button className="secondary" disabled={busy} onClick={() => void decide('deny')}>
              Don't run
            </button>
          </div>
        </>
      )}
      {error && <p className="error small">{error}</p>}
    </div>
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
            {step.output !== null && (
              <details className="step-output">
                <summary className="small muted">Output</summary>
                <pre className="command-output">{step.output}</pre>
              </details>
            )}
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
  const [images, setImages] = useState<PendingImage[]>([]);
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const agents = useAgents();
  const members = useMembers(conversationId);
  const messages = useMessages(conversationId);
  // Replies in progress; their Stop buttons live here so they never scroll out of view.
  const replying = (messages.data?.pages[0]?.messages ?? []).filter((m) => m.status === 'streaming' && m.runId);
  const asking = new Set((useLiveCommands(conversationId).data ?? []).filter((c) => c.state === 'awaiting-approval').map((c) => c.runId));

  useEffect(() => input.current?.focus(), [conversationId]);
  // Images picked for one conversation don't follow to another.
  useEffect(
    () => () =>
      setImages((list) => {
        for (const image of list) URL.revokeObjectURL(image.url);
        return [];
      }),
    [conversationId]
  );

  const addFiles = async (files: File[]) => {
    const accepted: PendingImage[] = [];
    const problems: string[] = [];
    for (const file of files) {
      if (!IMAGE_TYPES.includes(file.type)) problems.push(`${file.name || 'That file'} is not a PNG, JPEG, GIF or WebP image.`);
      else if (file.size > MAX_IMAGE_BYTES) problems.push(`${file.name} is larger than 5 MB.`);
      else {
        const data = new Uint8Array(await file.arrayBuffer());
        accepted.push({ key: crypto.randomUUID(), name: file.name || 'pasted image.png', data, url: URL.createObjectURL(file) });
      }
    }
    setImages((list) => {
      const room = MAX_IMAGES - list.length;
      if (accepted.length > room) problems.push(`Attach at most ${MAX_IMAGES} images to a message.`);
      for (const extra of accepted.slice(Math.max(0, room))) URL.revokeObjectURL(extra.url);
      return [...list, ...accepted.slice(0, Math.max(0, room))];
    });
    setError(problems[0] ?? null);
  };

  const removeImage = (key: string) =>
    setImages((list) => {
      const gone = list.find((i) => i.key === key);
      if (gone) URL.revokeObjectURL(gone.url);
      return list.filter((i) => i.key !== key);
    });

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files].filter((f) => f.type.startsWith('image/'));
    if (files.length === 0) return;
    event.preventDefault();
    void addFiles(files);
  };

  const onDrop = (event: DragEvent<HTMLFormElement>) => {
    event.preventDefault();
    setDragging(false);
    void addFiles([...event.dataTransfer.files]);
  };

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

  const canSend = Boolean(text.trim() || images.length);
  const send = async () => {
    if (!canSend || sending) return;
    setSending(true);
    setError(null);
    try {
      await window.agentDesk.messages.send(
        conversationId,
        text,
        images.map((i) => ({ name: i.name, data: i.data }))
      );
      setText('');
      setCaret(0);
      for (const image of images) URL.revokeObjectURL(image.url);
      setImages([]);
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
      className={`composer${dragging ? ' dragging' : ''}`}
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
      onDragOver={(e) => {
        if (![...e.dataTransfer.types].includes('Files')) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={onDrop}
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
              <span className={asking.has(m.runId!) ? 'small attention' : 'muted small'}>
                @{m.authorName ?? 'agent'} {asking.has(m.runId!) ? 'is waiting for your approval to run a command' : 'is replying…'}
              </span>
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
      {images.length > 0 && (
        <ul className="pending-images" aria-label="Images to send">
          {images.map((image) => (
            <li key={image.key} className="pending-image">
              <img src={image.url} alt={image.name} title={image.name} />
              <button type="button" className="icon-btn small" onClick={() => removeImage(image.key)} aria-label={`Remove ${image.name}`}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="composer-row">
        <button
          type="button"
          className="secondary attach-btn"
          onClick={() => picker.current?.click()}
          disabled={images.length >= MAX_IMAGES}
          title="Attach images (or paste or drop them here)"
          aria-label="Attach images"
        >
          +
        </button>
        <input
          ref={picker}
          type="file"
          accept={IMAGE_TYPES.join(',')}
          multiple
          hidden
          onChange={(e) => {
            void addFiles([...(e.target.files ?? [])]);
            e.target.value = '';
          }}
        />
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
          onPaste={onPaste}
          aria-label="Message"
          title="Enter sends, Shift+Enter adds a line"
        />
        <button type="submit" disabled={sending || !canSend}>
          Send
        </button>
      </div>
    </form>
  );
}