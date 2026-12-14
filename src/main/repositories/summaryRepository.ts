import type { ConversationSummary } from '../../shared/domain';
import { runNamed, type Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

interface Row {
  id: string;
  conversation_id: string;
  through_message_id: string;
  message_count: number;
  content: string;
  agent_name: string | null;
  model: string | null;
  created_at: string;
}

const toSummary = (row: Row): ConversationSummary => ({
  id: row.id,
  conversationId: row.conversation_id,
  content: row.content,
  messageCount: row.message_count,
  throughMessageId: row.through_message_id,
  agentName: row.agent_name,
  model: row.model,
  createdAt: row.created_at
});

export class SummaryRepository {
  constructor(private readonly db: Db) {}

  /** The summary in use: the newest one. */
  latest(conversationId: string): ConversationSummary | null {
    const row = this.db
      .prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(conversationId) as unknown as Row | undefined;
    return row ? toSummary(row) : null;
  }

  create(input: Omit<ConversationSummary, 'id' | 'createdAt'>): ConversationSummary {
    const summary: ConversationSummary = { id: newId(), ...input, createdAt: nowIso() };
    runNamed(
      this.db,
      `INSERT INTO conversation_summaries (id, conversation_id, through_message_id, message_count, content, agent_name, model, created_at)
       VALUES (@id, @conversationId, @throughMessageId, @messageCount, @content, @agentName, @model, @createdAt)`,
      summary
    );
    return summary;
  }
}
