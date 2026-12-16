import type { AuditCategory, AuditEvent } from '../../shared/domain';
import type { Db } from '../db/sqlite';
import { nowIso } from '../db/util';

interface AuditRow {
  id: number;
  created_at: string;
  workspace_id: string | null;
  workspace_name: string | null;
  category: AuditCategory;
  action: string;
  actor: AuditEvent['actor'];
  summary: string;
  detail: string | null;
}

const toEvent = (row: AuditRow): AuditEvent => ({
  id: Number(row.id),
  createdAt: row.created_at,
  workspaceId: row.workspace_id,
  workspaceName: row.workspace_name,
  category: row.category,
  action: row.action,
  actor: row.actor,
  summary: row.summary,
  detail: row.detail
});

export type NewAuditEvent = Omit<AuditEvent, 'id' | 'createdAt'>;

/** The activity log table. Append-only: the database refuses updates and deletes. */
export class AuditRepository {
  constructor(private readonly db: Db) {}

  add(input: NewAuditEvent): AuditEvent {
    const createdAt = nowIso();
    const result = this.db
      .prepare(
        `INSERT INTO audit_events (created_at, workspace_id, workspace_name, category, action, actor, summary, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(createdAt, input.workspaceId, input.workspaceName, input.category, input.action, input.actor, input.summary, input.detail);
    return { ...input, id: Number(result.lastInsertRowid), createdAt };
  }

  /** Newest first; `limit + 1` rows are read to tell whether there are more. */
  list(query: { workspaceId?: string; category?: AuditCategory; beforeId?: number; limit: number }): { events: AuditEvent[]; hasMore: boolean } {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (query.workspaceId !== undefined) {
      where.push('workspace_id = ?');
      params.push(query.workspaceId);
    }
    if (query.category !== undefined) {
      where.push('category = ?');
      params.push(query.category);
    }
    if (query.beforeId !== undefined) {
      where.push('id < ?');
      params.push(query.beforeId);
    }
    const rows = this.db
      .prepare(`SELECT * FROM audit_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
      .all(...params, query.limit + 1)
      .map((row) => toEvent(row as unknown as AuditRow));
    return { events: rows.slice(0, query.limit), hasMore: rows.length > query.limit };
  }
}
