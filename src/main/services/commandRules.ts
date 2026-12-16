import type { CommandRule } from '../../shared/domain';
import type { Db } from '../db/sqlite';
import { CommandRuleRepository } from '../repositories/commandRuleRepository';
import { AuditLog } from './auditLog';
import { UserError } from './errors';
import type { EventSink } from './events';

/** How a rule handles unapplied changes, in words. */
export function describeChanges(applyChanges: boolean | null): string {
  if (applyChanges === null) return 'asks when there are unapplied changes';
  return applyChanges ? 'applies unapplied changes first' : 'runs without unapplied changes';
}

const commandLine = (rule: Pick<CommandRule, 'command' | 'cwd'>) => `$ ${rule.command}${rule.cwd ? `\n(in ${rule.cwd})` : ''}`;

/**
 * Commands the user allowed to run without asking. A rule belongs to one workspace and folder and
 * matches only the same command text; adding and removing rules is in the activity log.
 */
export class CommandRules {
  private readonly repository: CommandRuleRepository;
  private readonly audit: AuditLog;

  constructor(
    db: Db,
    private readonly events: EventSink
  ) {
    this.repository = new CommandRuleRepository(db);
    this.audit = new AuditLog(db, events);
  }

  list(workspaceId: string): CommandRule[] {
    return this.repository.list(workspaceId);
  }

  /** The rule allowing this exact command in this folder, if any. */
  find(workspaceId: string, command: string, cwd: string): CommandRule | null {
    return this.repository.find(workspaceId, command, cwd);
  }

  /**
   * Allows a command from now on (the user ticked "always allow" when approving it). An existing
   * rule only learns the choice about unapplied changes, when one was made.
   */
  allow(input: { workspaceId: string; command: string; cwd: string; applyChanges: boolean | null }): CommandRule {
    const existing = this.repository.find(input.workspaceId, input.command, input.cwd);
    if (existing) {
      if (input.applyChanges === null || input.applyChanges === existing.applyChanges) return existing;
      this.repository.setApplyChanges(existing.id, input.applyChanges);
      const updated = { ...existing, applyChanges: input.applyChanges };
      this.changed(updated, 'command_rule.changed', `Changed an allowed command: it now ${describeChanges(updated.applyChanges)}`);
      return updated;
    }
    const rule = this.repository.create(input);
    this.changed(rule, 'command_rule.added', `Allowed a command to run without asking; it ${describeChanges(rule.applyChanges)}`);
    return rule;
  }

  remove(id: string): void {
    const rule = this.repository.get(id);
    if (!rule) throw new UserError('This allowed command was already removed.');
    this.repository.delete(id);
    this.changed(rule, 'command_rule.removed', 'Removed an allowed command: it asks again');
  }

  private changed(rule: CommandRule, action: string, summary: string): void {
    this.events.emit({ type: 'command_rules.changed', workspaceId: rule.workspaceId });
    this.audit.record({ workspaceId: rule.workspaceId, category: 'commands', action, actor: 'user', summary, detail: commandLine(rule) });
  }
}
