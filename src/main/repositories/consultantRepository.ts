import type { CompanyPlan, ConsultantMessage, MessageStatus, PlanStatus, TokenUsage } from '../../shared/domain';
import { runNamed, type Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

interface Row {
  id: string;
  workspace_id: string | null;
  role: ConsultantMessage['role'];
  content: string;
  status: MessageStatus;
  error: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  plan: string | null;
  plan_status: PlanStatus | null;
  created_at: string;
}

const toMessage = (row: Row): ConsultantMessage => ({
  id: row.id,
  workspaceId: row.workspace_id,
  role: row.role,
  content: row.content,
  status: row.status,
  error: row.error,
  usage: row.input_tokens === null ? null : { inputTokens: Number(row.input_tokens), outputTokens: Number(row.output_tokens ?? 0) },
  plan: row.plan ? (JSON.parse(row.plan) as CompanyPlan) : null,
  planStatus: row.plan_status,
  activity: null,
  createdAt: row.created_at
});

/** The chats with the consultant: one per workspace, and one (workspace NULL) about a company that doesn't exist yet. */
export class ConsultantRepository {
  constructor(private readonly db: Db) {}

  /** Oldest first. */
  list(workspaceId: string | null): ConsultantMessage[] {
    return this.db
      .prepare('SELECT * FROM consultant_messages WHERE workspace_id IS ? ORDER BY rowid')
      .all(workspaceId)
      .map((row) => toMessage(row as unknown as Row));
  }

  get(id: string): ConsultantMessage | null {
    const row = this.db.prepare('SELECT * FROM consultant_messages WHERE id = ?').get(id);
    return row ? toMessage(row as unknown as Row) : null;
  }

  create(input: Pick<ConsultantMessage, 'workspaceId' | 'role' | 'content' | 'status'>): ConsultantMessage {
    const id = newId();
    runNamed(
      this.db,
      `INSERT INTO consultant_messages (id, workspace_id, role, content, status, created_at)
       VALUES (@id, @workspaceId, @role, @content, @status, @createdAt)`,
      { ...input, id, createdAt: nowIso() }
    );
    return this.get(id)!;
  }

  setContent(id: string, content: string): void {
    this.db.prepare('UPDATE consultant_messages SET content = ? WHERE id = ?').run(content, id);
  }

  finish(id: string, outcome: { content: string; status: MessageStatus; error: string | null; usage: TokenUsage | null }): void {
    this.db
      .prepare('UPDATE consultant_messages SET content = ?, status = ?, error = ?, input_tokens = ?, output_tokens = ? WHERE id = ?')
      .run(outcome.content, outcome.status, outcome.error, outcome.usage?.inputTokens ?? null, outcome.usage?.outputTokens ?? null, id);
  }

  setPlan(id: string, plan: CompanyPlan, status: PlanStatus): void {
    this.db.prepare('UPDATE consultant_messages SET plan = ?, plan_status = ? WHERE id = ?').run(JSON.stringify(plan), status, id);
  }

  /** Only the newest plan of a chat can be set up. */
  replacePending(workspaceId: string | null): void {
    this.db.prepare(`UPDATE consultant_messages SET plan_status = 'replaced' WHERE workspace_id IS ? AND plan_status = 'pending'`).run(workspaceId);
  }

  /** The chat about a new company goes on as that company's chat. */
  moveToWorkspace(workspaceId: string): void {
    this.db.prepare('UPDATE consultant_messages SET workspace_id = ? WHERE workspace_id IS NULL').run(workspaceId);
  }

  clear(workspaceId: string | null): void {
    this.db.prepare('DELETE FROM consultant_messages WHERE workspace_id IS ?').run(workspaceId);
  }

  failInterrupted(reason: string): void {
    this.db.prepare(`UPDATE consultant_messages SET status = 'error', error = ? WHERE status = 'streaming'`).run(reason);
  }
}
