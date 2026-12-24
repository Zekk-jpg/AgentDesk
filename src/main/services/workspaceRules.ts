import type { Workspace, WorkspaceRule } from '../../shared/domain';
import type { Db } from '../db/sqlite';
import { WorkspaceRepository } from '../repositories/workspaceRepository';
import { WorkspaceRuleRepository } from '../repositories/workspaceRuleRepository';
import { AuditLog } from './auditLog';
import { UserError } from './errors';
import type { EventSink } from './events';

export const MAX_RULE_LENGTH = 1000;
const MAX_RULES = 50;
/** Less than this can't even hold one short reply. */
export const MIN_TOKEN_LIMIT = 1000;

/**
 * A workspace's standing rules ("don't spend so many tokens"): every agent of every department
 * gets them with every reply, until the user removes them. The token limit is the part
 * AgentDesk enforces itself.
 */
export class WorkspaceRules {
  private readonly rules: WorkspaceRuleRepository;
  private readonly workspaces: WorkspaceRepository;
  private readonly audit: AuditLog;

  constructor(
    db: Db,
    private readonly events: EventSink
  ) {
    this.rules = new WorkspaceRuleRepository(db);
    this.workspaces = new WorkspaceRepository(db);
    this.audit = new AuditLog(db, events);
  }

  list(workspaceId: string): WorkspaceRule[] {
    return this.rules.list(workspaceId);
  }

  /** `by`: "you", or the "@agent" that wrote down what the user said. */
  add(workspaceId: string, value: string, by = 'you'): WorkspaceRule {
    if (!this.workspaces.get(workspaceId)) throw new UserError('Workspace not found.');
    const text = value.trim();
    if (!text) throw new UserError('A rule cannot be empty.');
    if (text.length > MAX_RULE_LENGTH) throw new UserError(`The rule is too long (max ${MAX_RULE_LENGTH} characters).`);
    const existing = this.rules.list(workspaceId);
    const same = existing.find((r) => r.text.toLowerCase() === text.toLowerCase());
    if (same) return same;
    if (existing.length >= MAX_RULES) throw new UserError(`A workspace can have at most ${MAX_RULES} rules. Remove one first.`);
    const rule = this.rules.create({ workspaceId, text, createdBy: by });
    this.events.emit({ type: 'workspace_rules.changed', workspaceId });
    this.record(workspaceId, 'rule.added', by, by === 'you' ? 'Added a rule for the agents' : `${by} saved a rule you gave in chat`, text);
    return rule;
  }

  remove(id: string, by = 'you'): void {
    const rule = this.rules.get(id);
    if (!rule) throw new UserError('The rule was already removed.');
    this.rules.delete(id);
    this.events.emit({ type: 'workspace_rules.changed', workspaceId: rule.workspaceId });
    this.record(rule.workspaceId, 'rule.removed', by, by === 'you' ? 'Removed a rule for the agents' : `${by} replaced a rule, from what you said in chat`, rule.text);
  }

  /** How much of a chat goes along to another department, in tokens; null for all of it. */
  setChatLimit(workspaceId: string, limit: number | null, by = 'you'): Workspace {
    const before = this.workspaces.get(workspaceId);
    if (!before) throw new UserError('Workspace not found.');
    if (limit !== null && (!Number.isInteger(limit) || limit < 0)) throw new UserError('The chat limit must be a whole number, 0 or more.');
    if (before.chatTokenLimit === limit) return before;
    const workspace = this.workspaces.update(workspaceId, { chatTokenLimit: limit });
    this.events.emit({ type: 'workspace.changed', workspaceId });
    const what =
      limit === null
        ? 'Set departments to send their whole chat along'
        : `Set departments to send at most ${limit.toLocaleString('en-US')} tokens of their chat along`;
    this.record(workspaceId, 'workspace.chat_limit', by, by === 'you' ? what : `${what} (${by}, from what you said in chat)`);
    return workspace;
  }

  /**
   * Tokens one message from the user may lead to, over all agents; null for no limit. An agent
   * may lower it, and raise it only when the user named the number (`mayRaise`).
   */
  setTokenLimit(workspaceId: string, limit: number | null, by = 'you', mayRaise = by === 'you'): Workspace {
    const before = this.workspaces.get(workspaceId);
    if (!before) throw new UserError('Workspace not found.');
    if (limit !== null && (!Number.isInteger(limit) || limit < MIN_TOKEN_LIMIT)) {
      throw new UserError(`The token limit must be a whole number, at least ${MIN_TOKEN_LIMIT.toLocaleString('en-US')}.`);
    }
    if (!mayRaise && before.tokenLimit !== null && (limit === null || limit > before.tokenLimit)) {
      throw new UserError(`The limit is already ${before.tokenLimit.toLocaleString('en-US')} tokens; only the user can raise it, by naming the new number in their message or in the Workspace tab.`);
    }
    if (before.tokenLimit === limit) return before;
    const workspace = this.workspaces.update(workspaceId, { tokenLimit: limit });
    this.events.emit({ type: 'workspace.changed', workspaceId });
    const what = limit === null ? 'Removed the token limit' : `Set the token limit to ${limit.toLocaleString('en-US')} per request`;
    this.record(workspaceId, 'workspace.token_limit', by, by === 'you' ? what : `${what} (${by}, from what you said in chat)`);
    return workspace;
  }

  private record(workspaceId: string, action: string, by: string, summary: string, detail: string | null = null): void {
    this.audit.record({ workspaceId, category: 'workspaces', action, actor: by === 'you' ? 'user' : 'app', summary, detail });
  }
}
