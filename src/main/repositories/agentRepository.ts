import type { Agent, ToolAccess } from '../../shared/domain';
import { runNamed, type Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

interface AgentRow {
  id: string;
  conversation_id: string | null;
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
  conversationId: row.conversation_id,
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

  /** The agents of a workspace's conversations, by name. */
  listByWorkspace(workspaceId: string): Agent[] {
    return this.db
      .prepare(
        `SELECT a.* FROM agents a JOIN conversations c ON c.id = a.conversation_id
         WHERE c.workspace_id = ? ORDER BY a.name, c.created_at, c.rowid`
      )
      .all(workspaceId)
      .map((row) => toAgent(row as unknown as AgentRow));
  }

  /** A conversation's agents, in the order they were added. */
  listMembers(conversationId: string): Agent[] {
    return this.db
      .prepare('SELECT * FROM agents WHERE conversation_id = ? ORDER BY rowid')
      .all(conversationId)
      .map((row) => toAgent(row as unknown as AgentRow));
  }

  /** Agents in no conversation (left over from when agents were shared). */
  listUnassigned(): Agent[] {
    return this.db
      .prepare('SELECT * FROM agents WHERE conversation_id IS NULL ORDER BY name')
      .all()
      .map((row) => toAgent(row as unknown as AgentRow));
  }

  get(id: string): Agent | null {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
    return row ? toAgent(row as unknown as AgentRow) : null;
  }

  /** Case-insensitive, like @mentions. */
  findByName(conversationId: string, name: string): Agent | null {
    const row = this.db.prepare('SELECT * FROM agents WHERE conversation_id = ? AND name = ? COLLATE NOCASE').get(conversationId, name);
    return row ? toAgent(row as unknown as AgentRow) : null;
  }

  create(conversationId: string, fields: AgentFields): Agent {
    const now = nowIso();
    const agent: Agent = { id: newId(), conversationId, ...fields, createdAt: now, updatedAt: now };
    runNamed(
      this.db,
      `INSERT INTO agents (id, conversation_id, name, description, system_prompt, provider_id, model, tool_access, can_run_commands, max_steps, created_at, updated_at)
       VALUES (@id, @conversationId, @name, @description, @systemPrompt, @providerId, @model, @toolAccess, @canRunCommands, @maxSteps, @createdAt, @updatedAt)`,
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
}
