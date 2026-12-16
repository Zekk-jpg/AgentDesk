import type { Agent, ToolAccess } from '../../shared/domain';
import { runNamed, type Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

interface AgentRow {
  id: string;
  name: string;
  description: string;
  system_prompt: string;
  provider_id: string | null;
  model: string;
  tool_access: ToolAccess;
  can_run_commands: number;
  max_steps: number;
  created_at: string;
  updated_at: string;
}

const toAgent = (row: AgentRow): Agent => ({
  id: row.id,
  name: row.name,
  description: row.description,
  systemPrompt: row.system_prompt,
  providerId: row.provider_id,
  model: row.model,
  toolAccess: row.tool_access,
  canRunCommands: row.can_run_commands === 1,
  maxSteps: row.max_steps,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

export type AgentFields = Pick<
  Agent,
  'name' | 'description' | 'systemPrompt' | 'providerId' | 'model' | 'toolAccess' | 'canRunCommands' | 'maxSteps'
>;

/** SQLite has no booleans. */
const toRow = (agent: Agent) => ({ ...agent, canRunCommands: agent.canRunCommands ? 1 : 0 });

export class AgentRepository {
  constructor(private readonly db: Db) {}

  list(): Agent[] {
    return this.db
      .prepare('SELECT * FROM agents ORDER BY name COLLATE NOCASE')
      .all()
      .map((row) => toAgent(row as unknown as AgentRow));
  }

  get(id: string): Agent | null {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
    return row ? toAgent(row as unknown as AgentRow) : null;
  }

  /** Case-insensitive, like @mentions. */
  findByName(name: string): Agent | null {
    const row = this.db.prepare('SELECT * FROM agents WHERE name = ? COLLATE NOCASE').get(name);
    return row ? toAgent(row as unknown as AgentRow) : null;
  }

  create(fields: AgentFields): Agent {
    const now = nowIso();
    const agent: Agent = { id: newId(), ...fields, createdAt: now, updatedAt: now };
    runNamed(
      this.db,
      `INSERT INTO agents (id, name, description, system_prompt, provider_id, model, tool_access, can_run_commands, max_steps, created_at, updated_at)
       VALUES (@id, @name, @description, @systemPrompt, @providerId, @model, @toolAccess, @canRunCommands, @maxSteps, @createdAt, @updatedAt)`,
      toRow(agent)
    );
    return agent;
  }

  update(id: string, changes: Partial<AgentFields>): Agent {
    const existing = this.get(id);
    if (!existing) throw new Error('Agent not found');
    const next: Agent = { ...existing, ...changes, updatedAt: nowIso() };
    runNamed(
      this.db,
      `UPDATE agents SET name = @name, description = @description, system_prompt = @systemPrompt,
         provider_id = @providerId, model = @model, tool_access = @toolAccess, can_run_commands = @canRunCommands,
         max_steps = @maxSteps, updated_at = @updatedAt WHERE id = @id`,
      toRow(next)
    );
    return next;
  }

  delete(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM agents WHERE id = ?').run(id).changes) > 0;
  }

  // ---- conversation membership ----

  /** Agents in a conversation, in the order they joined. */
  listMembers(conversationId: string): Agent[] {
    return this.db
      .prepare(
        `SELECT a.* FROM conversation_agents ca JOIN agents a ON a.id = ca.agent_id
         WHERE ca.conversation_id = ? ORDER BY ca.added_at, ca.rowid`
      )
      .all(conversationId)
      .map((row) => toAgent(row as unknown as AgentRow));
  }

  /** Returns false if the agent was already a member. */
  addMember(conversationId: string, agentId: string): boolean {
    const result = this.db
      .prepare('INSERT OR IGNORE INTO conversation_agents (conversation_id, agent_id, added_at) VALUES (?, ?, ?)')
      .run(conversationId, agentId, nowIso());
    return Number(result.changes) > 0;
  }

  removeMember(conversationId: string, agentId: string): boolean {
    const result = this.db
      .prepare('DELETE FROM conversation_agents WHERE conversation_id = ? AND agent_id = ?')
      .run(conversationId, agentId);
    return Number(result.changes) > 0;
  }

  /** Conversations an agent belongs to (to tell their views it changed). */
  conversationsOf(agentId: string): string[] {
    return this.db
      .prepare('SELECT conversation_id FROM conversation_agents WHERE agent_id = ?')
      .all(agentId)
      .map((row) => String(row.conversation_id));
  }
}
