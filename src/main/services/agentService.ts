import type { Agent } from '../../shared/domain';
import type { Db } from '../db/sqlite';
import { AgentRepository, type AgentFields } from '../repositories/agentRepository';
import { ConversationRepository } from '../repositories/conversationRepository';
import { ProviderRepository } from '../repositories/providerRepository';
import { AuditLog } from './auditLog';
import { UserError } from './errors';
import type { EventSink } from './events';

export const AGENT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const MAX_DESCRIPTION = 500;
const MAX_SYSTEM_PROMPT = 50_000;
const MAX_MODEL = 200;
export const MAX_STEPS = 200;
export const DEFAULT_MAX_STEPS = 25;

/**
 * `@name` mentions in a message, without duplicates (case-insensitive), in order. Mentions in
 * code (``` blocks and `inline`) don't count: `@Component` in a snippet is not a request.
 */
export function parseMentions(text: string): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ');
  // Not preceded by a word character or '@', so e-mail addresses don't count.
  for (const match of prose.matchAll(/(?<![\w@])@([A-Za-z][A-Za-z0-9_-]{0,31})/g)) {
    const name = match[1]!.replace(/[-_]+$/, '');
    if (!seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      names.push(name);
    }
  }
  return names;
}

/** What an agent may do, in words: "can read and change files, can ask to run commands". */
export function describeAccess(agent: Pick<AgentFields, 'toolAccess' | 'canRunCommands'>): string {
  const files = { none: 'no file access', read: 'can read files', write: 'can read and change files' }[agent.toolAccess];
  return agent.toolAccess === 'write' && agent.canRunCommands ? `${files}, can ask to run commands` : files;
}

const FIELD_NAMES: Partial<Record<keyof AgentFields, string>> = {
  description: 'description',
  systemPrompt: 'instructions',
  providerId: 'provider',
  model: 'model',
  maxSteps: 'step limit'
};

export class AgentService {
  readonly agents: AgentRepository;
  private readonly audit: AuditLog;
  private readonly conversations: ConversationRepository;
  private readonly providers: ProviderRepository;

  constructor(
    db: Db,
    private readonly events: EventSink
  ) {
    this.agents = new AgentRepository(db);
    this.conversations = new ConversationRepository(db);
    this.providers = new ProviderRepository(db);
    this.audit = new AuditLog(db, events);
  }

  private record(action: string, summary: string, detail: string | null = null): void {
    this.audit.record({ category: 'agents', action, actor: 'user', summary, detail });
  }

  private validate(fields: Partial<AgentFields>, selfId?: string): Partial<AgentFields> {
    const out: Partial<AgentFields> = {};
    if (fields.name !== undefined) {
      const name = fields.name.trim().replace(/^@/, '');
      if (!AGENT_NAME_PATTERN.test(name)) {
        throw new UserError('Agent names start with a letter and use only letters, digits, "-" and "_" (max 32).');
      }
      const clash = this.agents.findByName(name);
      if (clash && clash.id !== selfId) throw new UserError(`There is already an agent named @${clash.name}.`);
      out.name = name;
    }
    if (fields.description !== undefined) {
      if (fields.description.length > MAX_DESCRIPTION) throw new UserError('The description is too long.');
      out.description = fields.description.trim();
    }
    if (fields.systemPrompt !== undefined) {
      if (fields.systemPrompt.length > MAX_SYSTEM_PROMPT) throw new UserError('The instructions are too long.');
      out.systemPrompt = fields.systemPrompt.trim();
    }
    if (fields.providerId !== undefined) {
      if (fields.providerId !== null && !this.providers.get(fields.providerId)) throw new UserError('Provider not found.');
      out.providerId = fields.providerId;
    }
    if (fields.model !== undefined) {
      const model = fields.model.trim();
      if (!model) throw new UserError('Choose a model.');
      if (model.length > MAX_MODEL) throw new UserError('The model name is too long.');
      out.model = model;
    }
    if (fields.toolAccess !== undefined) {
      if (!['none', 'read', 'write'].includes(fields.toolAccess)) throw new UserError('Unknown file access level.');
      out.toolAccess = fields.toolAccess;
    }
    if (fields.canRunCommands !== undefined) {
      if (typeof fields.canRunCommands !== 'boolean') throw new UserError('Unknown command setting.');
      out.canRunCommands = fields.canRunCommands;
    }
    if (fields.maxSteps !== undefined) {
      if (!Number.isInteger(fields.maxSteps) || fields.maxSteps < 1 || fields.maxSteps > MAX_STEPS) {
        throw new UserError(`Max steps must be a whole number from 1 to ${MAX_STEPS}.`);
      }
      out.maxSteps = fields.maxSteps;
    }
    return out;
  }

  list(): Agent[] {
    return this.agents.list();
  }

  create(
    input: Omit<AgentFields, 'toolAccess' | 'canRunCommands' | 'maxSteps'> &
      Partial<Pick<AgentFields, 'toolAccess' | 'canRunCommands' | 'maxSteps'>>
  ): Agent {
    const fields: AgentFields = { toolAccess: 'write', canRunCommands: false, maxSteps: DEFAULT_MAX_STEPS, ...input };
    const valid = this.validate(fields) as AgentFields;
    if (!valid.providerId) throw new UserError('Choose a provider.');
    const agent = this.agents.create(valid);
    this.events.emit({ type: 'agents.changed' });
    this.record('agent.created', `Created @${agent.name}: ${describeAccess(agent)}`, `Model: ${agent.model}`);
    return agent;
  }

  update(id: string, changes: Partial<AgentFields>): Agent {
    const before = this.agents.get(id);
    if (!before) throw new UserError('Agent not found.');
    const agent = this.agents.update(id, this.validate(changes, id));
    this.events.emit({ type: 'agents.changed' });
    if (describeAccess(before) !== describeAccess(agent)) {
      this.record('agent.access', `Changed what @${agent.name} may do: ${describeAccess(agent)}`, `Before: ${describeAccess(before)}`);
    }
    if (before.name !== agent.name) this.record('agent.renamed', `Renamed @${before.name} to @${agent.name}`);
    const changed = (Object.keys(FIELD_NAMES) as (keyof AgentFields)[]).filter((key) => before[key] !== agent[key]);
    if (changed.length) {
      this.record(
        'agent.changed',
        `Changed @${agent.name}'s ${changed.map((key) => FIELD_NAMES[key]).join(', ')}`,
        changed.includes('model') ? `Model: ${agent.model}` : null
      );
    }
    return agent;
  }

  /** Removes the agent from every conversation; its past messages stay, under its old name. */
  remove(id: string): void {
    const conversationIds = this.agents.conversationsOf(id);
    const agent = this.agents.get(id);
    if (!this.agents.delete(id)) return;
    if (agent) this.record('agent.removed', `Removed @${agent.name}`);
    this.events.emit({ type: 'agents.changed' });
    for (const conversationId of conversationIds) {
      this.events.emit({ type: 'conversation.agents.changed', conversationId });
    }
  }

  members(conversationId: string): Agent[] {
    return this.agents.listMembers(conversationId);
  }

  addMember(conversationId: string, agentId: string): void {
    if (!this.conversations.get(conversationId)) throw new UserError('Conversation not found.');
    if (!this.agents.get(agentId)) throw new UserError('Agent not found.');
    if (this.agents.addMember(conversationId, agentId)) {
      this.events.emit({ type: 'conversation.agents.changed', conversationId });
    }
  }

  removeMember(conversationId: string, agentId: string): void {
    if (this.agents.removeMember(conversationId, agentId)) {
      this.events.emit({ type: 'conversation.agents.changed', conversationId });
    }
  }
}
