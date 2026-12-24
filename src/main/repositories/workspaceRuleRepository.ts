import type { WorkspaceRule } from '../../shared/domain';
import { runNamed, type Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

interface RuleRow {
  id: string;
  workspace_id: string;
  text: string;
  created_by: string;
  created_at: string;
}

const toRule = (row: RuleRow): WorkspaceRule => ({
  id: row.id,
  workspaceId: row.workspace_id,
  text: row.text,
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

  create(input: { workspaceId: string; text: string; createdBy: string }): WorkspaceRule {
    const rule: WorkspaceRule = { id: newId(), ...input, createdAt: nowIso() };
    runNamed(
      this.db,
      `INSERT INTO workspace_rules (id, workspace_id, text, created_by, created_at)
       VALUES (@id, @workspaceId, @text, @createdBy, @createdAt)`,
      rule
    );
    return rule;
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM workspace_rules WHERE id = ?').run(id);
  }
}
