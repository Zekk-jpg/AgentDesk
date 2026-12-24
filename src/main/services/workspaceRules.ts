import type { RuleLimit, WorkspaceRule } from '../../shared/domain';
import { limitIn, limitProblem } from '../../shared/ruleLimit';
import type { Db } from '../db/sqlite';
import { ConversationRepository } from '../repositories/conversationRepository';
import { MessageRepository } from '../repositories/messageRepository';
import { WorkspaceRepository } from '../repositories/workspaceRepository';
import { WorkspaceRuleRepository } from '../repositories/workspaceRuleRepository';
import { AuditLog } from './auditLog';
import { UserError } from './errors';
import type { EventSink } from './events';

export const MAX_RULE_LENGTH = 1000;
const MAX_RULES = 50;
/** How much of the message a rule is about is kept with it. */
const MAX_QUOTE_LENGTH = 10_000;

export interface NewRule {
  text: string;
  /** Only for this department; left out or null for all of them. */
  conversationId?: string | null;
  /** The message the rule was written about. */
  messageId?: string | null;
}

/** The limits AgentDesk enforces in a department; null where no rule sets one. */
export type Limits = Record<RuleLimit['kind'], number | null>;

/**
 * A workspace's standing rules. Only the user makes them; agents get those for all departments
 * and for their own with every reply, until the user removes them. A token limit named in a
 * rule is enforced by AgentDesk itself.
 */
export class WorkspaceRules {
  private readonly rules: WorkspaceRuleRepository;
  private readonly workspaces: WorkspaceRepository;
  private readonly conversations: ConversationRepository;
  private readonly messages: MessageRepository;
  private readonly audit: AuditLog;

  constructor(
    db: Db,
    private readonly events: EventSink
  ) {
    this.rules = new WorkspaceRuleRepository(db);
    this.workspaces = new WorkspaceRepository(db);
    this.conversations = new ConversationRepository(db);
    this.messages = new MessageRepository(db);
    this.audit = new AuditLog(db, events);
  }

  list(workspaceId: string): WorkspaceRule[] {
    return this.rules.list(workspaceId);
  }

  /** The rules that apply in a department. */
  listFor(workspaceId: string, conversationId: string): WorkspaceRule[] {
    return this.rules.list(workspaceId).filter((r) => r.conversationId === null || r.conversationId === conversationId);
  }

  /** The limits that apply in a department; of several rules, the latest counts. */
  limits(workspaceId: string, conversationId: string): Limits {
    const limits: Limits = { reply: null, request: null, chat: null };
    for (const { limit } of this.listFor(workspaceId, conversationId)) if (limit) limits[limit.kind] = limit.tokens;
    return limits;
  }

  add(workspaceId: string, input: NewRule): WorkspaceRule {
    if (!this.workspaces.get(workspaceId)) throw new UserError('Workspace not found.');
    const text = input.text.trim();
    if (!text) throw new UserError('A rule cannot be empty.');
    if (text.length > MAX_RULE_LENGTH) throw new UserError(`The rule is too long (max ${MAX_RULE_LENGTH} characters).`);
    const limit = limitIn(text);
    const problem = limit && limitProblem(limit);
    if (problem) throw new UserError(problem);

    const conversationId = input.conversationId ?? null;
    if (conversationId && this.conversations.get(conversationId)?.workspaceId !== workspaceId) throw new UserError('Department not found.');
    const message = input.messageId ? this.messages.get(input.messageId) : null;
    if (input.messageId && (!message || this.conversations.get(message.conversationId)?.workspaceId !== workspaceId)) {
      throw new UserError('The message was not found.');
    }
    if (message?.status === 'streaming') throw new UserError('Wait until the message is finished.');

    const existing = this.rules.list(workspaceId);
    if (existing.length >= MAX_RULES) throw new UserError(`A workspace can have at most ${MAX_RULES} rules. Remove one first.`);
    const rule = this.rules.create({
      workspaceId,
      text,
      createdBy: 'you',
      conversationId,
      // A copy, so the rule still makes sense when the message or its department is gone.
      about: message && {
        messageId: message.id,
        author: message.authorKind === 'agent' ? `@${message.authorName ?? 'agent'}` : 'you',
        text: (message.content || message.attachments.map((a) => `[image: ${a.name}]`).join(' ')).slice(0, MAX_QUOTE_LENGTH)
      },
      limit
    });
    this.events.emit({ type: 'workspace_rules.changed', workspaceId });
    this.record(workspaceId, 'rule.added', 'Added a rule for the agents', text);
    return rule;
  }

  remove(id: string): void {
    const rule = this.rules.get(id);
    if (!rule) throw new UserError('The rule was already removed.');
    this.rules.delete(id);
    this.events.emit({ type: 'workspace_rules.changed', workspaceId: rule.workspaceId });
    this.record(rule.workspaceId, 'rule.removed', 'Removed a rule for the agents', rule.text);
  }

  private record(workspaceId: string, action: string, summary: string, detail: string): void {
    this.audit.record({ workspaceId, category: 'workspaces', action, actor: 'user', summary, detail });
  }
}
