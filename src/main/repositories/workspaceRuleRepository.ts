import type { RuleLimit, WorkspaceRule } from '../../shared/domain';
import { runNamed, type Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

interface RuleRow {
  id: string;
  workspace_id: string;
  text: string;
  created_by: string;
  created_at: string;
  conversation_id: string | null;
  message_id: string | null;
  message_author: string | null;
  message_text: string | null;
  limit_kind: RuleLimit['kind'] | null;
  limit_tokens: number | null;
}

const toRule = (row: RuleRow): WorkspaceRule => ({
  id: row.id,
  workspaceId: row.workspace_id,
  text: row.text,
  conversationId: row.conversation_id,
  about: row.message_id ? { messageId: row.message_id, author: row.message_author ?? 'you', text: row.message_text ?? '' } : null,
  limit: row.limit_kind && row.limit_tokens !== null ? { kind: row.limit_kind, tokens: row.limit_tokens } : null,
  createdBy: row.created_by,
  createdAt: row.created_at
});

export class WorkspaceRuleRepository {
  constructor(private readonly db: Db) {}

  /** Oldest first. */
  list(workspaceId: string): WorkspaceRule[] {
    return this.db
      .prepare('SELECT * FROM workspace_rules WHERE workspace_id = ? ORDER BY rowid')
      .all(workspaceId)
      .map((row) => toRule(row as unknown as RuleRow));
  }

  get(id: string): WorkspaceRule | null {
    const row = this.db.prepare('SELECT * FROM workspace_rules WHERE id = ?').get(id);
    return row ? toRule(row as unknown as RuleRow) : null;
  }

  create(input: Omit<WorkspaceRule, 'id' | 'createdAt'>): WorkspaceRule {
    const rule: WorkspaceRule = { id: newId(), ...input, createdAt: nowIso() };
    runNamed(
      this.db,
      `INSERT INTO workspace_rules (id, workspace_id, text, created_by, created_at, conversation_id, message_id, message_author, message_text, limit_kind, limit_tokens)
       VALUES (@id, @workspaceId, @text, @createdBy, @createdAt, @conversationId, @messageId, @author, @quote, @kind, @tokens)`,
      {
        id: rule.id,
        workspaceId: rule.workspaceId,
        text: rule.text,
        createdBy: rule.createdBy,
        createdAt: rule.createdAt,
        conversationId: rule.conversationId,
        messageId: rule.about?.messageId ?? null,
        author: rule.about?.author ?? null,
        quote: rule.about?.text ?? null,
        kind: rule.limit?.kind ?? null,
        tokens: rule.limit?.tokens ?? null
      }
    );
    return rule;
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM workspace_rules WHERE id = ?').run(id);
  }
}
