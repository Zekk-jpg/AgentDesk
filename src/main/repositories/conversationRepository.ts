import type { Conversation } from '../../shared/domain';
import { runNamed, type Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

interface ConversationRow {
  id: string;
  workspace_id: string;
  title: string;
  contact_agent_id: string | null;
  created_at: string;
  updated_at: string;
}

const toConversation = (row: ConversationRow): Conversation => ({
  id: row.id,
  workspaceId: row.workspace_id,
  title: row.title,
  contactAgentId: row.contact_agent_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

export class ConversationRepository {
  constructor(private readonly db: Db) {}

  listByWorkspace(workspaceId: string): Conversation[] {
    const rows = this.db
      .prepare('SELECT * FROM conversations WHERE workspace_id = ? ORDER BY created_at, rowid')
      .all(workspaceId);
    return rows.map((row) => toConversation(row as unknown as ConversationRow));
  }

  get(id: string): Conversation | null {
    const row = this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
    return row ? toConversation(row as unknown as ConversationRow) : null;
  }

  create(workspaceId: string, title: string): Conversation {
    const now = nowIso();
    const conversation: Conversation = { id: newId(), workspaceId, title, contactAgentId: null, createdAt: now, updatedAt: now };
    runNamed(
      this.db,
      `INSERT INTO conversations (id, workspace_id, title, created_at, updated_at)
       VALUES (@id, @workspaceId, @title, @createdAt, @updatedAt)`,
      conversation
    );
    return conversation;
  }

  rename(id: string, title: string): Conversation {
    const existing = this.get(id);
    if (!existing) throw new Error('Conversation not found');
    const next: Conversation = { ...existing, title, updatedAt: nowIso() };
    runNamed(this.db, 'UPDATE conversations SET title = @title, updated_at = @updatedAt WHERE id = @id', next);
    return next;
  }

  setContact(id: string, agentId: string | null): void {
    this.db.prepare('UPDATE conversations SET contact_agent_id = ? WHERE id = ?').run(agentId, id);
  }

  /** Marks the conversation as active now (e.g. a new message arrived). */
  touch(id: string): void {
    this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(nowIso(), id);
  }

  delete(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id).changes) > 0;
  }
}
