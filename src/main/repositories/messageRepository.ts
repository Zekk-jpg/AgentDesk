import type { MessagePage } from '../../shared/api';
import type { ImageMime, Message, MessageAuthorKind, MessageStatus } from '../../shared/domain';
import { runNamed, type Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

interface MessageRow {
  id: string;
  conversation_id: string;
  author_kind: MessageAuthorKind;
  author_id: string | null;
  author_name: string | null;
  content: string;
  status: MessageStatus;
  error: string | null;
  run_id: string | null;
  created_at: string;
  input_tokens: number | null;
  output_tokens: number | null;
  change_set_id: string | null;
  from_conversation_id: string | null;
  from_department: string | null;
}

const toMessage = (row: MessageRow): Message => ({
  id: row.id,
  conversationId: row.conversation_id,
  authorKind: row.author_kind,
  authorId: row.author_id,
  authorName: row.author_name,
  content: row.content,
  status: row.status,
  error: row.error,
  runId: row.run_id,
  usage:
    row.input_tokens !== null || row.output_tokens !== null
      ? { inputTokens: row.input_tokens ?? 0, outputTokens: row.output_tokens ?? 0 }
      : null,
  changeSetId: row.change_set_id,
  attachments: [],
  from: row.from_department === null ? null : { conversationId: row.from_conversation_id, department: row.from_department },
  createdAt: row.created_at
});

// Token usage lives on the run; messages carry it for display.
const SELECT = `
  SELECT m.*, r.input_tokens, r.output_tokens, r.change_set_id
  FROM messages m LEFT JOIN agent_runs r ON r.id = m.run_id`;

export type { MessagePage };

export class MessageRepository {
  constructor(private readonly db: Db) {}

  /**
   * Returns up to `limit` messages in chronological order: the newest ones, or the ones just
   * before `beforeId` when paging back through history.
   */
  list(conversationId: string, options: { limit?: number; beforeId?: string } = {}): MessagePage {
    const limit = options.limit ?? 100;
    const params: (string | number)[] = [conversationId];
    let beforeClause = '';
    if (options.beforeId) {
      beforeClause = 'AND m.rowid < (SELECT rowid FROM messages WHERE id = ?)';
      params.push(options.beforeId);
    }
    params.push(limit + 1);
    const rows = this.db
      .prepare(`${SELECT} WHERE m.conversation_id = ? ${beforeClause} ORDER BY m.rowid DESC LIMIT ?`)
      .all(...params) as unknown as MessageRow[];
    const hasMore = rows.length > limit;
    return { messages: this.withAttachments(rows.slice(0, limit).reverse().map(toMessage)), hasMore };
  }

  get(id: string): Message | null {
    const row = this.db.prepare(`${SELECT} WHERE m.id = ?`).get(id) as unknown as MessageRow | undefined;
    return row ? this.withAttachments([toMessage(row)])[0]! : null;
  }

  /**
   * Finished messages after `afterId` (all, when null) up to and including `untilId`, oldest
   * first; at most the newest `limit` (-1 for no limit).
   */
  finishedBetween(conversationId: string, afterId: string | null, untilId: string, limit: number): Message[] {
    const after = afterId ? 'AND m.rowid > (SELECT rowid FROM messages WHERE id = ?)' : '';
    const params = [conversationId, ...(afterId ? [afterId] : []), untilId, limit];
    const rows = this.db
      .prepare(
        `${SELECT} WHERE m.conversation_id = ? AND m.status IN ('complete', 'cancelled') ${after}
           AND m.rowid <= (SELECT rowid FROM messages WHERE id = ?)
         ORDER BY m.rowid DESC LIMIT ?`
      )
      .all(...params) as unknown as MessageRow[];
    return this.withAttachments(rows.reverse().map(toMessage));
  }

  /** Fills in the attachment list of each message. */
  private withAttachments(messages: Message[]): Message[] {
    if (messages.length === 0) return messages;
    const byMessage = new Map(messages.map((m) => [m.id, m]));
    // One JSON parameter: a whole chat can have more messages than SQLite allows parameters.
    const rows = this.db
      .prepare(
        `SELECT id, message_id, name, mime, size FROM attachments
         WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY message_id, position`
      )
      .all(JSON.stringify([...byMessage.keys()])) as unknown as { id: string; message_id: string; name: string; mime: ImageMime; size: number }[];
    for (const row of rows) byMessage.get(row.message_id)?.attachments.push({ id: row.id, name: row.name, mime: row.mime, size: row.size });
    return messages;
  }

  create(input: {
    conversationId: string;
    authorKind: MessageAuthorKind;
    authorId?: string | null;
    authorName?: string | null;
    content: string;
    status?: MessageStatus;
    error?: string | null;
    runId?: string | null;
    from?: Message['from'];
  }): Message {
    const message: Message = {
      id: newId(),
      conversationId: input.conversationId,
      authorKind: input.authorKind,
      authorId: input.authorId ?? null,
      authorName: input.authorName ?? null,
      content: input.content,
      status: input.status ?? 'complete',
      error: input.error ?? null,
      runId: input.runId ?? null,
      usage: null,
      changeSetId: null,
      attachments: [],
      from: input.from ?? null,
      createdAt: nowIso()
    };
    runNamed(
      this.db,
      `INSERT INTO messages (id, conversation_id, author_kind, author_id, author_name, content, status, error, run_id, from_conversation_id, from_department, created_at)
       VALUES (@id, @conversationId, @authorKind, @authorId, @authorName, @content, @status, @error, @runId, @fromConversationId, @fromDepartment, @createdAt)`,
      { ...message, fromConversationId: message.from?.conversationId ?? null, fromDepartment: message.from?.department ?? null }
    );
    return message;
  }

  /** Updates the text and/or outcome of a message (used while an agent reply streams). */
  update(id: string, changes: { content?: string; status?: MessageStatus; error?: string | null }): void {
    const sets: string[] = [];
    if (changes.content !== undefined) sets.push('content = @content');
    if (changes.status !== undefined) sets.push('status = @status');
    if (changes.error !== undefined) sets.push('error = @error');
    if (sets.length === 0) return;
    runNamed(this.db, `UPDATE messages SET ${sets.join(', ')} WHERE id = @id`, { ...changes, id });
  }
}
