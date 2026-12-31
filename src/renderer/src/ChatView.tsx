import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent } from 'react';
import type { Agent, AttachmentInfo, CommandDecision, Conversation, LiveCommand, Message, ToolStep, Workspace } from '../../shared/domain';
import { REPORT_AI_CONTENT_URL } from '../../shared/links';
import { RuleForm } from './CompanyRules';
import { AgentsBar } from './DepartmentAgents';
import { errorText, useChangeSets, useImageUrl, useLiveCommands, useMembers, useMessages, useRunSteps, useConversations, useSummary, useWorkspaceRules } from './data';
import { locale, number, rich, t, type Label } from './i18n';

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
  onReviewChanges,
  onOpenConversation
}: {
  workspace: Workspace;
  conversation: Conversation;
  onReviewChanges(changeSetId: string): void;
  onOpenConversation(id: string): void;
}) {
  return (
    <div className="chat">
      <ChatHeader conversation={conversation} workspace={workspace} />
      <AgentsBar workspace={workspace} conversation={conversation} />
      <SummaryNote conversationId={conversation.id} />
      <MessageList conversationId={conversation.id} workspaceId={workspace.id} onReviewChanges={onReviewChanges} onOpenConversation={onOpenConversation} />
      <Composer conversationId={conversation.id} workspaceId={workspace.id} />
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
        {t('Agents see a summary of the first {n} messages instead of the messages themselves.', { n: summary.messageCount })}
      </summary>
      <div className="summary-text small">{summary.content}</div>
      <p className="muted small">
        {t('Written by {author} on {time}.', {
          author: `@${summary.agentName ?? t('agent')}${summary.model ? ` (${summary.model})` : ''}`,
          time: new Date(summary.createdAt).toLocaleString(locale())
        })}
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
    if (!window.confirm(t('Delete "{name}" with its agents and all of its messages? This cannot be undone.', { name: conversation.title }))) return;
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
            aria-label={t('Department name')}
          />
        </form>
      ) : (
        <h2 title={t('Double-click to rename')} onDoubleClick={() => setEditing(true)}>
          # {conversation.title}
        </h2>
      )}
      <span className="muted small header-path">{workspace.name}</span>
      <div className="header-actions">
        <button className="secondary small-btn" onClick={() => setEditing(true)}>
          {t('Rename')}
        </button>
        <button className="secondary small-btn" onClick={remove}>
          {t('Delete')}
        </button>
      </div>
      {error && <p className="error small header-error">{error}</p>}
    </header>
  );
}

function MessageList({
  conversationId,
  workspaceId,
  onReviewChanges,
  onOpenConversation
}: {
  conversationId: string;
  workspaceId: string;
  onReviewChanges(changeSetId: string): void;
  onOpenConversation(id: string): void;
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
          {query.isFetchingNextPage ? t('Loading…') : t('Load older messages')}
        </button>
      )}
      {query.isError && <p className="error">{errorText(query.error)}</p>}
      {query.isSuccess && messages.length === 0 && (
        <p className="muted empty-chat">{t('No messages yet. Add an agent above, then write to it; with more than one agent, mention who should answer with @name. Write #department to ask another department.')}</p>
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
          onOpenConversation={onOpenConversation}
        />
      ))}
    </div>
  );
}

function MessageItem({
  message,
  waiting,
  command,
  workspaceId,
  onReviewChanges,
  onOpenConversation
}: {
  message: Message;
  waiting: boolean;
  /** A command this reply wants to run or is running. */
  command: LiveCommand | undefined;
  workspaceId: string;
  onReviewChanges(changeSetId: string): void;
  onOpenConversation(id: string): void;
}) {
  const time = new Date(message.createdAt).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
  const author =
    message.authorKind === 'agent' ? `@${message.authorName ?? t('agent')}` : message.authorKind === 'user' ? t('You') : t('System');
  const streaming = message.status === 'streaming';
  const from = message.from;
  const open = from?.conversationId ? () => onOpenConversation(from.conversationId!) : null;
  const [stopping, setStopping] = useState(false);
  const [makingRule, setMakingRule] = useState(false);
  const rules = (useWorkspaceRules(workspaceId).data ?? []).filter((r) => r.about?.messageId === message.id);
  const steps = useRunSteps(message.authorKind === 'agent' ? message.runId : null).data ?? [];
  const current = streaming ? steps.findLast((s) => s.status === 'running') : undefined;
  const activity = waiting
    ? t('waiting for its turn…')
    : command?.state === 'awaiting-approval'
      ? t('waiting for your approval…')
      : command?.state === 'running'
        ? t('running a command…')
        : current
      ? `${current.name} ${current.target}…`
      : steps.length
        ? t('working…')
        : message.content
          ? t('writing…')
          : t('thinking…');

  if (message.authorKind === 'system') {
    return (
      <p className="msg-system small" role="note">
        {message.content}
        {open && (
          <>
            {' '}
            <button className="link-btn small" onClick={open}>
              {t('Open #{department}', { department: from!.department })}
            </button>
          </>
        )}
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
    <>
    <article className={`msg msg-${message.authorKind} msg-${message.status}`} aria-busy={streaming}>
      <div className="msg-meta">
        <span className="msg-author">{author}</span>
        {from && (
          <span className="muted small">
            {t('from')}{' '}
            {open ? (
              <button className="link-btn small" onClick={open} title={t('Open #{department}', { department: from.department })}>
                #{from.department}
              </button>
            ) : (
              `#${from.department}`
            )}
          </span>
        )}
        <time dateTime={message.createdAt} title={new Date(message.createdAt).toLocaleString(locale())}>
          {time}
        </time>
        {streaming && (
          <>
            <span className="muted small activity">{activity}</span>
            <button className="secondary small-btn stop-btn" disabled={stopping} onClick={() => void stop()}>
              {t('Stop')}
            </button>
          </>
        )}
        {!streaming && <MessageMenu onMakeRule={() => setMakingRule(true)} reportable={message.authorKind === 'agent'} />}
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
      {message.status === 'cancelled' && <p className="muted small msg-note">{t('Stopped.')}</p>}
      {message.error && <p className={`small msg-note ${message.status === 'error' ? 'error' : 'muted'}`}>{message.error}</p>}
      {message.usage && (
        <p className="muted small msg-usage" title={t('Tokens used for this reply')}>
          {t('{input} in · {output} out', { input: number(message.usage.inputTokens), output: number(message.usage.outputTokens) })}
        </p>
      )}
      {rules.map((r) => (
        <p key={r.id} className="small msg-rule">
          <strong>{t('Rule')}</strong> ({r.conversationId ? t('this department') : t('all departments')}): {r.text}
        </p>
      ))}
    </article>
    {makingRule && <RuleForm workspaceId={workspaceId} message={message} onDone={() => setMakingRule(false)} />}
    </>
  );
}

/** What can be done with a message. */
function MessageMenu({ onMakeRule, reportable }: { onMakeRule(): void; reportable: boolean }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  return (
    <div className="msg-menu" ref={root} onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}>
      <button className="icon-btn msg-menu-btn" onClick={() => setOpen(!open)} aria-label={t('Message menu')} aria-haspopup="menu" aria-expanded={open} title={t('More')}>
        ⋯
      </button>
      {open && (
        <div className="menu" role="menu">
          <button
            role="menuitem"
            autoFocus
            onClick={() => {
              setOpen(false);
              onMakeRule();
            }}
          >
            {t('Make a rule')}
          </button>
          {reportable && (
            <button
              role="menuitem"
              onClick={() => {
                setOpen(false);
                window.open(REPORT_AI_CONTENT_URL);
              }}
            >
              {t('Report AI content…')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function AttachedImage({ attachment }: { attachment: AttachmentInfo }) {
  const url = useImageUrl(attachment.id);
  const [large, setLarge] = useState(false);
  const label = `${attachment.name} (${formatBytes(attachment.size)})`;
  if (!url) return <span className="msg-image placeholder" title={label} />;
  return (
    <button type="button" className={`msg-image${large ? ' large' : ''}`} onClick={() => setLarge(!large)} title={label} aria-label={t(large ? 'Shrink {image}' : 'Enlarge {image}', { image: attachment.name })}>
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
  return seconds < 60 ? t('{seconds} s', { seconds }) : t('{minutes} min {seconds} s', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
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
    <div className={`command-card${running ? ' running' : ' asking'}`} role="group" aria-label={running ? t('Running command') : t('Command waiting for approval')}>
      <p className="small command-head">
        {running ? (
          <>
            {command.cwd ? rich('Running in {folder}', { folder: <span className="mono">{command.cwd}</span> }) : t('Running')} · {formatElapsed(command.startedAt, now)}
            {command.allowedByRule && <span className="muted"> · {t('allowed without asking')}</span>}
          </>
        ) : (
          <>
            {command.cwd
              ? rich('{agent} wants to run in {folder}:', { agent: <strong>@{command.agentName}</strong>, folder: <span className="mono">{command.cwd}</span> })
              : rich('{agent} wants to run:', { agent: <strong>@{command.agentName}</strong> })}
          </>
        )}
      </p>
      <pre className="command-line">{command.command}</pre>
      {running ? (
        <pre className="command-output" ref={output}>
          {command.output || t('No output yet.')}
        </pre>
      ) : (
        <>
          {files.length > 0 && (
            <p className="small">
              {rich('This department has unapplied changes to {count} ({names}). The command sees them only if you apply them first.', {
                count: t(files.length === 1 ? '{n} file' : '{n} files', { n: files.length }),
                names: (
                  <span className="mono">
                    {files.slice(0, 5).join(', ')}
                    {files.length > 5 ? ', …' : ''}
                  </span>
                )
              })}
            </p>
          )}
          <p className="muted small">
            {t('It runs on your computer with your permissions and can change or delete files outside the change review. It is stopped after {seconds} s.', { seconds: command.timeoutSeconds })}
          </p>
          <label className="check small remember">
            <input type="checkbox" checked={remember} disabled={busy} onChange={(e) => setRemember(e.target.checked)} />
            {t('Always allow this exact command here, without asking')}
          </label>
          {remember && (
            <p className="muted small">
              {command.cwd
                ? t('Any agent in this workspace that can run commands may then run it in this folder without asking.')
                : t('Any agent in this workspace that can run commands may then run it without asking.')}{' '}
              {files.length > 0 && `${t('Your choice about unapplied changes is remembered too.')} `}
              {t('You can remove it in the Workspace tab.')}
            </p>
          )}
          <div className="command-actions">
            {files.length > 0 ? (
              <>
                <button disabled={busy} onClick={() => void decide('apply-and-run')}>
                  {t('Apply changes and run')}
                </button>
                <button className="secondary" disabled={busy} onClick={() => void decide('run')}>
                  {t('Run without them')}
                </button>
              </>
            ) : (
              <button disabled={busy} onClick={() => void decide('run')}>
                {t('Run')}
              </button>
            )}
            <button className="secondary" disabled={busy} onClick={() => void decide('deny')}>
              {t("Don't run")}
            </button>
          </div>
        </>
      )}
      {error && <p className="error small">{error}</p>}
    </div>
  );
}

const STEP_LABEL: Record<ToolStep['status'], Label> = { running: 'running', ok: 'ok', error: 'failed' };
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
        {t(steps.length === 1 ? '{n} tool call' : '{n} tool calls', { n: steps.length })}
        {failed > 0 && ` · ${t('{n} failed', { n: failed })}`}
      </summary>
      <ol className="step-list">
        {live && steps.length > shown.length && <li className="muted small">{t('… {n} earlier', { n: steps.length - shown.length })}</li>}
        {shown.map((step) => (
          <li key={step.id} className={`step step-${step.status}`} title={step.detail ?? undefined}>
            <span className="step-icon" aria-label={t(STEP_LABEL[step.status])}>
              {STEP_ICON[step.status]}
            </span>
            <span className="mono">{step.name}</span> <span className="step-target">{step.target}</span>
            {step.detail && <span className="muted step-detail"> — {step.detail}</span>}
            {step.output !== null && (
              <details className="step-output">
                <summary className="small muted">{t('Output')}</summary>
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
  const state = ({ pending: 'waiting for review', applied: 'applied', rejected: 'rejected', reverted: 'reverted' } as const)[set.status];
  return (
    <div className={`changes-note changes-${set.status}`}>
      <span className="small">
        {t(set.files.length === 1 ? 'Changed {n} file' : 'Changed {n} files', { n: set.files.length })} · {t(state)}
      </span>
      <button className="secondary small-btn" onClick={() => onReview(set.id)}>
        {t(set.status === 'pending' ? 'Review' : 'View')}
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

/** The `#partial` department being typed just before the caret, if any (names may have spaces). */
function departmentAt(text: string, caret: number): { start: number; query: string } | null {
  const match = /(?:^|[^\p{L}\p{N}_#/&@])#([^\s#@`][^#@`\n]{0,60})?$/u.exec(text.slice(0, caret));
  if (!match) return null;
  const query = match[1] ?? '';
  return { start: caret - query.length - 1, query };
}

interface Candidate {
  key: string;
  /** What is written into the message. */
  text: string;
  hint: string;
}

function Composer({ conversationId, workspaceId }: { conversationId: string; workspaceId: string }) {
  const [text, setText] = useState('');
  const [caret, setCaret] = useState(0);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [images, setImages] = useState<PendingImage[]>([]);
  const [dragging, setDragging] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const members = useMembers(conversationId);
  const departments = (useConversations(workspaceId).data ?? []).filter((c) => c.id !== conversationId);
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
      if (!IMAGE_TYPES.includes(file.type)) problems.push(t('{file} is not a PNG, JPEG, GIF or WebP image.', { file: file.name || t('That file') }));
      else if (file.size > MAX_IMAGE_BYTES) problems.push(t('{file} is larger than 5 MB.', { file: file.name }));
      else {
        const data = new Uint8Array(await file.arrayBuffer());
        accepted.push({ key: crypto.randomUUID(), name: file.name || 'pasted image.png', data, url: URL.createObjectURL(file) });
      }
    }
    setImages((list) => {
      const room = MAX_IMAGES - list.length;
      if (accepted.length > room) problems.push(t('Attach at most {n} images to a message.', { n: MAX_IMAGES }));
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

  const mention = mentionAt(text, caret);
  const department = mention ? null : departmentAt(text, caret);
  const candidates: Candidate[] = mention
    ? (members.data ?? [])
        .filter((a: Agent) => a.name.toLowerCase().startsWith(mention.query.toLowerCase()))
        .map((a) => ({ key: a.id, text: `@${a.name}`, hint: a.description }))
    : department
      ? departments
          .filter((c) => c.title.toLowerCase().startsWith(department.query.toLowerCase()))
          .map((c) => ({ key: c.id, text: `#${c.title}`, hint: t('Ask this department') }))
      : [];
  const completing = mention ?? department;

  const complete = (candidate: Candidate) => {
    if (!completing) return;
    const next = `${text.slice(0, completing.start)}${candidate.text} ${text.slice(caret)}`;
    const position = completing.start + candidate.text.length + 1;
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
      ? t('Message @{agent}…', { agent: members.data![0]!.name })
      : memberCount > 1
        ? t('Mention who should answer with @name…')
        : t('Write a message…');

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
              {t('Stop all')}
            </button>
          )}
          {replying.map((m) => (
            <span key={m.id} className="replying-item">
              <span className={asking.has(m.runId!) ? 'small attention' : 'muted small'}>
                {t(asking.has(m.runId!) ? '@{agent} is waiting for your approval to run a command' : '@{agent} is replying…', { agent: m.authorName ?? t('agent') })}
              </span>
              <button
                type="button"
                className="secondary small-btn"
                onClick={() => void window.agentDesk.runs.cancel(m.runId!).catch((err: unknown) => setError(errorText(err)))}
              >
                {t('Stop')}
              </button>
            </span>
          ))}
        </div>
      )}
      {candidates.length > 0 && (
        <div className="mention-list" role="listbox" aria-label={mention ? t('Mention an agent') : t('Ask a department')}>
          {candidates.slice(0, 6).map((candidate, i) => (
            <button
              type="button"
              role="option"
              aria-selected={i === 0}
              key={candidate.key}
              className={i === 0 ? 'mention active' : 'mention'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => complete(candidate)}
            >
              {candidate.text}
              {candidate.hint && <span className="muted small"> {candidate.hint}</span>}
            </button>
          ))}
          <span className="muted small mention-hint">{t('Tab to complete')}</span>
        </div>
      )}
      {images.length > 0 && (
        <ul className="pending-images" aria-label={t('Images to send')}>
          {images.map((image) => (
            <li key={image.key} className="pending-image">
              <img src={image.url} alt={image.name} title={image.name} />
              <button type="button" className="icon-btn small" onClick={() => removeImage(image.key)} aria-label={t('Remove {image}', { image: image.name })}>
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
          title={t('Attach images (or paste or drop them here)')}
          aria-label={t('Attach images')}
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
          aria-label={t('Message')}
          title={t('Enter sends, Shift+Enter adds a line')}
        />
        <button type="submit" disabled={sending || !canSend}>
          {t('Send')}
        </button>
      </div>
    </form>
  );
}