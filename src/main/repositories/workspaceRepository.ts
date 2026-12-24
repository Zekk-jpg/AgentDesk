import type { ApprovalMode, Workspace } from '../../shared/domain';
import { runNamed, type Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

interface WorkspaceRow {
  id: string;
  name: string;
  root_path: string;
  approval_mode: ApprovalMode;
  token_limit: number | null;
  chat_token_limit: number | null;
  created_at: string;
  updated_at: string;
}

const toWorkspace = (row: WorkspaceRow): Workspace => ({
  id: row.id,
  name: row.name,
  rootPath: row.root_path,
  approvalMode: row.approval_mode,
  tokenLimit: row.token_limit,
  chatTokenLimit: row.chat_token_limit,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

export class WorkspaceRepository {
  constructor(private readonly db: Db) {}

  list(): Workspace[] {
    const rows = this.db.prepare('SELECT * FROM workspaces ORDER BY name COLLATE NOCASE, created_at').all();
    return rows.map((row) => toWorkspace(row as unknown as WorkspaceRow));
  }

  get(id: string): Workspace | null {
    const row = this.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id);
    return row ? toWorkspace(row as unknown as WorkspaceRow) : null;
  }

  findByRootPath(rootPath: string): Workspace | null {
    const row = this.db.prepare('SELECT * FROM workspaces WHERE root_path = ?').get(rootPath);
    return row ? toWorkspace(row as unknown as WorkspaceRow) : null;
  }

  create(input: { name: string; rootPath: string; approvalMode?: ApprovalMode }): Workspace {
    const now = nowIso();
    const workspace: Workspace = {
      id: newId(),
      name: input.name,
      rootPath: input.rootPath,
      approvalMode: input.approvalMode ?? 'approval',
      tokenLimit: null,
      chatTokenLimit: null,
      createdAt: now,
      updatedAt: now
    };
    runNamed(
      this.db,
      `INSERT INTO workspaces (id, name, root_path, approval_mode, created_at, updated_at)
       VALUES (@id, @name, @rootPath, @approvalMode, @createdAt, @updatedAt)`,
      workspace
    );
    return workspace;
  }

  update(id: string, changes: { name?: string; approvalMode?: ApprovalMode; tokenLimit?: number | null; chatTokenLimit?: number | null }): Workspace {
    const existing = this.get(id);
    if (!existing) throw new Error('Workspace not found');
    const next: Workspace = { ...existing, ...changes, updatedAt: nowIso() };
    runNamed(
      this.db,
      'UPDATE workspaces SET name = @name, approval_mode = @approvalMode, token_limit = @tokenLimit, chat_token_limit = @chatTokenLimit, updated_at = @updatedAt WHERE id = @id',
      next
    );
    return next;
  }

  /** Removes the workspace and its conversations from the app. Files on disk are untouched. */
  delete(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id).changes) > 0;
  }
}
