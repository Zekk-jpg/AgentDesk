import type { Task, TaskStatus } from '../../shared/domain';
import { transaction, type Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

interface TaskRow {
  id: string;
  workspace_id: string;
  number: number;
  title: string;
  notes: string;
  status: TaskStatus;
  assignee_kind: 'user' | 'agent' | null;
  assignee_agent_id: string | null;
  agent_name: string | null;
  agent_conversation_id: string | null;
  agent_department: string | null;
  created_by: string;
  conversation_id: string | null;
  due_at: string | null;
  created_at: string;
  updated_at: string;
}

const SELECT = `SELECT t.*, a.name AS agent_name, c.id AS agent_conversation_id, c.title AS agent_department
  FROM tasks t LEFT JOIN agents a ON a.id = t.assignee_agent_id LEFT JOIN conversations c ON c.id = a.conversation_id`;

const toTask = (row: TaskRow): Task => ({
  id: row.id,
  workspaceId: row.workspace_id,
  number: Number(row.number),
  title: row.title,
  notes: row.notes,
  status: row.status,
  assignee:
    row.assignee_kind === 'user'
      ? { kind: 'user' }
      : // An agent that was removed leaves the task unassigned.
        row.assignee_kind === 'agent' && row.assignee_agent_id && row.agent_name
        ? {
            kind: 'agent',
            agentId: row.assignee_agent_id,
            name: row.agent_name,
            conversationId: row.agent_conversation_id,
            department: row.agent_department
          }
        : null,
  createdBy: row.created_by,
  conversationId: row.conversation_id,
  dueAt: row.due_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

/** Stored form of an assignee: null, 'user', or an agent id. */
export type AssigneeRef = null | { kind: 'user' } | { kind: 'agent'; agentId: string };

export class TaskRepository {
  constructor(private readonly db: Db) {}

  /** Board order: by number. */
  list(workspaceId: string): Task[] {
    return this.db
      .prepare(`${SELECT} WHERE t.workspace_id = ? ORDER BY t.number`)
      .all(workspaceId)
      .map((r) => toTask(r as unknown as TaskRow));
  }

  get(id: string): Task | null {
    const row = this.db.prepare(`${SELECT} WHERE t.id = ?`).get(id);
    return row ? toTask(row as unknown as TaskRow) : null;
  }

  byNumber(workspaceId: string, number: number): Task | null {
    const row = this.db.prepare(`${SELECT} WHERE t.workspace_id = ? AND t.number = ?`).get(workspaceId, number);
    return row ? toTask(row as unknown as TaskRow) : null;
  }

  create(input: {
    workspaceId: string;
    title: string;
    notes: string;
    status: TaskStatus;
    assignee: AssigneeRef;
    createdBy: string;
    conversationId: string | null;
    dueAt: string | null;
  }): Task {
    const id = newId();
    const now = nowIso();
    transaction(this.db, () => {
      const next = Number(
        this.db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM tasks WHERE workspace_id = ?').get(input.workspaceId)!.n
      );
      this.db
        .prepare(
          `INSERT INTO tasks (id, workspace_id, number, title, notes, status, assignee_kind, assignee_agent_id, created_by, conversation_id, due_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.workspaceId,
          next,
          input.title,
          input.notes,
          input.status,
          input.assignee?.kind ?? null,
          input.assignee?.kind === 'agent' ? input.assignee.agentId : null,
          input.createdBy,
          input.conversationId,
          input.dueAt,
          now,
          now
        );
    });
    return this.get(id)!;
  }

  update(id: string, changes: { title?: string; notes?: string; status?: TaskStatus; assignee?: AssigneeRef; dueAt?: string | null }): Task {
    const fields: [string, string | null][] = [];
    if (changes.title !== undefined) fields.push(['title', changes.title]);
    if (changes.notes !== undefined) fields.push(['notes', changes.notes]);
    if (changes.status !== undefined) fields.push(['status', changes.status]);
    if (changes.dueAt !== undefined) fields.push(['due_at', changes.dueAt]);
    if (changes.assignee !== undefined) {
      fields.push(['assignee_kind', changes.assignee?.kind ?? null]);
      fields.push(['assignee_agent_id', changes.assignee?.kind === 'agent' ? changes.assignee.agentId : null]);
    }
    fields.push(['updated_at', nowIso()]);
    this.db
      .prepare(`UPDATE tasks SET ${fields.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`)
      .run(...fields.map(([, value]) => value), id);
    return this.get(id)!;
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
  }
}
