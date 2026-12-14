import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { Conversation, Message, Workspace } from '../../shared/domain';
import { errorText, useMessages } from './data';

export function ChatView({ workspace, conversation }: { workspace: Workspace; conversation: Conversation }) {
  return (
    <div className="chat">
      <ChatHeader conversation={conversation} workspace={workspace} />
      <MessageList conversationId={conversation.id} />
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

function MessageList({ conversationId }: { conversationId: string }) {
  const query = useMessages(conversationId);
  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  // Pages are newest-first; show oldest at the top.
  const messages = query.data ? query.data.pages.slice().reverse().flatMap((p) => p.messages) : [];
  const lastId = messages.at(-1)?.id;

  // Follow new messages only when the user is already at the bottom.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [lastId]);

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
        <p className="muted empty-chat">No messages yet. Say hello — agents join in the next phase.</p>
      )}
      {messages.map((m) => (
        <MessageItem key={m.id} message={m} />
      ))}
    </div>
  );
}

const AUTHOR_LABEL: Record<Message['authorKind'], string> = { user: 'You', agent: 'Agent', system: 'System' };

function MessageItem({ message }: { message: Message }) {
  const time = new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return (
    <article className={`msg msg-${message.authorKind}`}>
      <div className="msg-meta">
        <span className="msg-author">{AUTHOR_LABEL[message.authorKind]}</span>
        <time dateTime={message.createdAt} title={new Date(message.createdAt).toLocaleString()}>
          {time}
        </time>
      </div>
      <div className="msg-body">{message.content}</div>
    </article>
  );
}

function Composer({ conversationId }: { conversationId: string }) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);

  useEffect(() => input.current?.focus(), [conversationId]);

  const send = async () => {
    if (!text.trim() || sending) return;
    setSending(true);
    setError(null);
    try {
      await window.agentDesk.messages.send(conversationId, text);
      setText('');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
      input.current?.focus();
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter sends; Shift+Enter adds a line. Don't send while an IME is composing (e.g. CJK input).
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      {error && <p className="error small">{error}</p>}
      <div className="composer-row">
        <textarea
          ref={input}
          rows={Math.min(8, Math.max(1, text.split('\n').length))}
          placeholder="Write a message…  (Enter to send, Shift+Enter for a new line)"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          aria-label="Message"
        />
        <button type="submit" disabled={sending || !text.trim()}>
          Send
        </button>
      </div>
    </form>
  );
}
