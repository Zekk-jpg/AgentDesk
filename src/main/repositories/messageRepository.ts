import type { MessagePage } from '../../shared/api';
import type { Message, MessageAuthorKind, MessageStatus } from '../../shared/domain';
import { runNamed, type Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

interface MessageRow {
  id: string;
  conversation_id: string;
  author_kind: MessageAuthorKind;
  author_id: string | null;
  content: string;
  status: MessageStatus;
  created_at: string;
}

const toMessage = (row: MessageRow): Message => ({
  id: row.id,
  conversationId: row.conversation_id,
  authorKind: row.author_kind,
  authorId: row.author_id,
  content: row.content,
  status: row.status,
  createdAt: row.created_at
});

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
      beforeClause = 'AND rowid < (SELECT rowid FROM messages WHERE id = ?)';
      params.push(options.beforeId);
    }
    params.push(limit + 1);
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE conversation_id = ? ${beforeClause} ORDER BY rowid DESC LIMIT ?`
      )
      .all(...params) as unknown as MessageRow[];
    const hasMore = rows.length > limit;
    return { messages: rows.slice(0, limit).reverse().map(toMessage), hasMore };
  }

  create(input: {
    conversationId: string;
    authorKind: MessageAuthorKind;
    authorId?: string | null;
    content: string;
    status?: MessageStatus;
  }): Message {
    const message: Message = {
      id: newId(),
      conversationId: input.conversationId,
      authorKind: input.authorKind,
      authorId: input.authorId ?? null,
      content: input.content,
      status: input.status ?? 'complete',
      createdAt: nowIso()
    };
    runNamed(
      this.db,
      `INSERT INTO messages (id, conversation_id, author_kind, author_id, content, status, created_at)
       VALUES (@id, @conversationId, @authorKind, @authorId, @content, @status, @createdAt)`,
      message
    );
    return message;
  }
}
