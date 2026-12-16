import type { CommandRule } from '../../shared/domain';
import type { Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

interface CommandRuleRow {
  id: string;
  workspace_id: string;
  command: string;
  cwd: string;
  apply_changes: number | null;
  created_at: string;
}

const toRule = (row: CommandRuleRow): CommandRule => ({
  id: row.id,
  workspaceId: row.workspace_id,
  command: row.command,
  cwd: row.cwd,
  applyChanges: row.apply_changes === null ? null : row.apply_changes === 1,
  createdAt: row.created_at
});

const flag = (value: boolean | null): number | null => (value === null ? null : value ? 1 : 0);

export class CommandRuleRepository {
  constructor(private readonly db: Db) {}

  list(workspaceId: string): CommandRule[] {
    return this.db
      .prepare('SELECT * FROM command_rules WHERE workspace_id = ? ORDER BY created_at, rowid')
      .all(workspaceId)
      .map((row) => toRule(row as unknown as CommandRuleRow));
  }

  get(id: string): CommandRule | null {
    const row = this.db.prepare('SELECT * FROM command_rules WHERE id = ?').get(id);
    return row ? toRule(row as unknown as CommandRuleRow) : null;
  }

  find(workspaceId: string, command: string, cwd: string): CommandRule | null {
    const row = this.db
      .prepare('SELECT * FROM command_rules WHERE workspace_id = ? AND command = ? AND cwd = ?')
      .get(workspaceId, command, cwd);
    return row ? toRule(row as unknown as CommandRuleRow) : null;
  }

  create(input: Omit<CommandRule, 'id' | 'createdAt'>): CommandRule {
    const rule: CommandRule = { ...input, id: newId(), createdAt: nowIso() };
    this.db
      .prepare('INSERT INTO command_rules (id, workspace_id, command, cwd, apply_changes, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(rule.id, rule.workspaceId, rule.command, rule.cwd, flag(rule.applyChanges), rule.createdAt);
    return rule;
  }

  setApplyChanges(id: string, applyChanges: boolean | null): void {
    this.db.prepare('UPDATE command_rules SET apply_changes = ? WHERE id = ?').run(flag(applyChanges), id);
  }

  delete(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM command_rules WHERE id = ?').run(id).changes) > 0;
  }
}
