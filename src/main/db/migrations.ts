import { transaction, type Db } from './sqlite';

export interface Migration {
  id: number;
  name: string;
  sql: string;
}

/** Append-only: never edit or reorder a migration once it has shipped. */
export const migrations: readonly Migration[] = [
  {
    id: 1,
    name: 'app_settings',
    sql: `
      CREATE TABLE app_settings (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `
  },
  {
    id: 2,
    name: 'workspaces_conversations_messages',
    sql: `
      CREATE TABLE workspaces (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        root_path     TEXT NOT NULL UNIQUE,
        approval_mode TEXT NOT NULL DEFAULT 'approval' CHECK (approval_mode IN ('approval', 'auto')),
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );

      CREATE TABLE conversations (
        id           TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        title        TEXT NOT NULL,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      );
      CREATE INDEX idx_conversations_workspace ON conversations(workspace_id);

      CREATE TABLE messages (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        author_kind     TEXT NOT NULL CHECK (author_kind IN ('user', 'agent', 'system')),
        author_id       TEXT,
        content         TEXT NOT NULL,
        status          TEXT NOT NULL DEFAULT 'complete' CHECK (status IN ('streaming', 'complete', 'error')),
        created_at      TEXT NOT NULL
      );
      -- rowid gives a stable insertion order even when timestamps tie.
      CREATE INDEX idx_messages_conversation ON messages(conversation_id);
    `
  },
  {
    id: 3,
    name: 'providers_agents_runs',
    sql: `
      CREATE TABLE providers (
        id         TEXT PRIMARY KEY,
        kind       TEXT NOT NULL CHECK (kind IN ('anthropic', 'openai', 'openai-compatible')),
        name       TEXT NOT NULL,
        base_url   TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE agents (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL UNIQUE COLLATE NOCASE,
        description   TEXT NOT NULL DEFAULT '',
        system_prompt TEXT NOT NULL DEFAULT '',
        provider_id   TEXT REFERENCES providers(id) ON DELETE SET NULL,
        model         TEXT NOT NULL,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );

      CREATE TABLE conversation_agents (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        agent_id        TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        added_at        TEXT NOT NULL,
        PRIMARY KEY (conversation_id, agent_id)
      );

      CREATE TABLE agent_runs (
        id                 TEXT PRIMARY KEY,
        conversation_id    TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        agent_id           TEXT REFERENCES agents(id) ON DELETE SET NULL,
        trigger_message_id TEXT,
        provider_kind      TEXT,
        model              TEXT NOT NULL,
        status             TEXT NOT NULL CHECK (status IN ('running', 'complete', 'error', 'cancelled')),
        error              TEXT,
        input_tokens       INTEGER,
        output_tokens      INTEGER,
        started_at         TEXT NOT NULL,
        finished_at        TEXT
      );
      CREATE INDEX idx_agent_runs_conversation ON agent_runs(conversation_id);

      -- SQLite can't change a CHECK constraint in place: rebuild messages with the new
      -- 'cancelled' status and the author_name, error and run_id columns. ORDER BY rowid keeps
      -- the message order (which is the rowid order).
      CREATE TABLE messages_v3 (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        author_kind     TEXT NOT NULL CHECK (author_kind IN ('user', 'agent', 'system')),
        author_id       TEXT,
        author_name     TEXT,
        content         TEXT NOT NULL,
        status          TEXT NOT NULL DEFAULT 'complete'
                        CHECK (status IN ('streaming', 'complete', 'error', 'cancelled')),
        error           TEXT,
        run_id          TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
        created_at      TEXT NOT NULL
      );
      INSERT INTO messages_v3 (id, conversation_id, author_kind, author_id, content, status, created_at)
        SELECT id, conversation_id, author_kind, author_id, content, status, created_at
        FROM messages ORDER BY rowid;
      DROP TABLE messages;
      ALTER TABLE messages_v3 RENAME TO messages;
      CREATE INDEX idx_messages_conversation ON messages(conversation_id);
    `
  },
  {
    id: 4,
    name: 'tools_and_change_sets',
    sql: `
      ALTER TABLE agents ADD COLUMN tool_access TEXT NOT NULL DEFAULT 'write'
        CHECK (tool_access IN ('none', 'read', 'write'));
      ALTER TABLE agents ADD COLUMN max_steps INTEGER NOT NULL DEFAULT 25;

      CREATE TABLE change_sets (
        id              TEXT PRIMARY KEY,
        workspace_id    TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
        agent_id        TEXT,
        agent_name      TEXT,
        status          TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'rejected', 'reverted')),
        note            TEXT,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        resolved_at     TEXT
      );
      CREATE INDEX idx_change_sets_workspace ON change_sets(workspace_id);
      CREATE INDEX idx_change_sets_conversation ON change_sets(conversation_id);

      -- before/after are the whole file text (NULL = the file does not exist). base_hash is the
      -- SHA-256 of the file as the agent first saw it; applied_hash of what apply wrote.
      CREATE TABLE file_changes (
        id             TEXT PRIMARY KEY,
        change_set_id  TEXT NOT NULL REFERENCES change_sets(id) ON DELETE CASCADE,
        path           TEXT NOT NULL,
        before_content TEXT,
        after_content  TEXT,
        base_hash      TEXT,
        applied_hash   TEXT,
        UNIQUE (change_set_id, path)
      );

      ALTER TABLE agent_runs ADD COLUMN change_set_id TEXT REFERENCES change_sets(id) ON DELETE SET NULL;

      CREATE TABLE tool_calls (
        id          TEXT PRIMARY KEY,
        run_id      TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
        iteration   INTEGER NOT NULL,
        name        TEXT NOT NULL,
        target      TEXT NOT NULL,
        input_json  TEXT NOT NULL,
        status      TEXT NOT NULL CHECK (status IN ('running', 'ok', 'error')),
        detail      TEXT,
        started_at  TEXT NOT NULL,
        duration_ms INTEGER
      );
      CREATE INDEX idx_tool_calls_run ON tool_calls(run_id);
    `
  },
  {
    id: 5,
    name: 'agent_chains_and_tasks',
    sql: `
      -- depth: 0 for a reply to a person, n for the n-th agent in a chain of agent mentions.
      -- root_message_id: the person's message that started the chain.
      ALTER TABLE agent_runs ADD COLUMN depth INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE agent_runs ADD COLUMN root_message_id TEXT;
      CREATE INDEX idx_agent_runs_root ON agent_runs(root_message_id);

      CREATE TABLE tasks (
        id                TEXT PRIMARY KEY,
        workspace_id      TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        number            INTEGER NOT NULL,
        title             TEXT NOT NULL,
        notes             TEXT NOT NULL DEFAULT '',
        status            TEXT NOT NULL CHECK (status IN ('todo', 'doing', 'done')),
        assignee_kind     TEXT CHECK (assignee_kind IN ('user', 'agent')),
        assignee_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
        created_by        TEXT NOT NULL,
        conversation_id   TEXT REFERENCES conversations(id) ON DELETE SET NULL,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL,
        UNIQUE (workspace_id, number)
      );
    `
  },
  {
    id: 6,
    name: 'local_servers_summaries_attachments',
    sql: `
      -- A shell command that starts the provider's local model server when it is needed.
      ALTER TABLE providers ADD COLUMN start_command TEXT;

      -- Images attached to a message, kept in the database with it.
      CREATE TABLE attachments (
        id         TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        position   INTEGER NOT NULL,
        name       TEXT NOT NULL,
        mime       TEXT NOT NULL,
        size       INTEGER NOT NULL,
        data       BLOB NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_attachments_message ON attachments(message_id, position);

      -- Older parts of long conversations, summarized; the newest row is the one in use. It
      -- covers every message up to and including through_message_id.
      CREATE TABLE conversation_summaries (
        id                 TEXT PRIMARY KEY,
        conversation_id    TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        through_message_id TEXT NOT NULL,
        message_count      INTEGER NOT NULL,
        content            TEXT NOT NULL,
        agent_name         TEXT,
        model              TEXT,
        created_at         TEXT NOT NULL
      );
      CREATE INDEX idx_conversation_summaries_conversation ON conversation_summaries(conversation_id);
    `
  },
  {
    id: 7,
    name: 'run_command',
    sql: `
      -- Whether the agent may ask to run shell commands (each one still needs the user's approval).
      ALTER TABLE agents ADD COLUMN can_run_commands INTEGER NOT NULL DEFAULT 0 CHECK (can_run_commands IN (0, 1));

      -- What a command printed (run_command only), so the user can read it later.
      ALTER TABLE tool_calls ADD COLUMN output TEXT;
    `
  },
  {
    id: 8,
    name: 'audit_events',
    sql: `
      -- The activity log: notable actions (commands run, changes applied, settings that widen
      -- what agents may do). No foreign keys: entries outlive the workspace they mention.
      CREATE TABLE audit_events (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at     TEXT NOT NULL,
        workspace_id   TEXT,
        workspace_name TEXT,
        category       TEXT NOT NULL,
        action         TEXT NOT NULL,
        actor          TEXT NOT NULL CHECK (actor IN ('user', 'app')),
        summary        TEXT NOT NULL,
        detail         TEXT
      );
      CREATE INDEX audit_events_by_workspace ON audit_events (workspace_id, id);
      CREATE INDEX audit_events_by_category ON audit_events (category, id);

      -- Entries are written once and never changed or removed.
      CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON audit_events
      BEGIN SELECT RAISE(ABORT, 'The activity log cannot be changed.'); END;
      CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON audit_events
      BEGIN SELECT RAISE(ABORT, 'The activity log cannot be changed.'); END;
    `
  },
  {
    id: 9,
    name: 'command_rules',
    sql: `
      -- Commands the user allowed to run without asking, per workspace and folder (exact text).
      CREATE TABLE command_rules (
        id            TEXT PRIMARY KEY,
        workspace_id  TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        command       TEXT NOT NULL,
        cwd           TEXT NOT NULL,
        -- 1: apply the unapplied changes first, 0: run without them, NULL: ask when there are some.
        apply_changes INTEGER CHECK (apply_changes IN (0, 1)),
        created_at    TEXT NOT NULL,
        UNIQUE (workspace_id, command, cwd)
      );
    `
  },
  {
    id: 10,
    name: 'department_agents_and_workspace_providers',
    sql: `
      -- NULL: a general provider, usable in every workspace.
      ALTER TABLE providers ADD COLUMN workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE;

      -- An agent now belongs to one conversation (a department in the UI) instead of being shared.
      -- An agent that was in several becomes one agent in each: the first keeps its id, the
      -- others are copies with new ids. One that was in none keeps conversation_id NULL.
      CREATE TABLE agent_moves (
        conversation_id TEXT NOT NULL,
        old_id          TEXT NOT NULL,
        new_id          TEXT NOT NULL,
        position        INTEGER NOT NULL,
        PRIMARY KEY (conversation_id, old_id)
      );
      INSERT INTO agent_moves (conversation_id, old_id, new_id, position)
        SELECT conversation_id, agent_id,
               CASE WHEN nth = 1 THEN agent_id ELSE lower(hex(randomblob(16))) END,
               position
        FROM (
          SELECT conversation_id, agent_id,
                 ROW_NUMBER() OVER (PARTITION BY agent_id ORDER BY added_at, rowid) AS nth,
                 ROW_NUMBER() OVER (ORDER BY added_at, rowid) AS position
          FROM conversation_agents
        );

      -- Dropping agents clears the references to it, so they are kept aside and put back below.
      CREATE TABLE run_agents AS SELECT id, conversation_id, agent_id FROM agent_runs WHERE agent_id IS NOT NULL;
      CREATE TABLE task_agents AS
        SELECT id, workspace_id, conversation_id, assignee_agent_id AS agent_id FROM tasks WHERE assignee_agent_id IS NOT NULL;

      CREATE TABLE agents_v10 (
        id               TEXT PRIMARY KEY,
        conversation_id  TEXT REFERENCES conversations(id) ON DELETE CASCADE,
        name             TEXT NOT NULL COLLATE NOCASE,
        description      TEXT NOT NULL DEFAULT '',
        system_prompt    TEXT NOT NULL DEFAULT '',
        provider_id      TEXT REFERENCES providers(id) ON DELETE SET NULL,
        model            TEXT NOT NULL,
        tool_access      TEXT NOT NULL DEFAULT 'write' CHECK (tool_access IN ('none', 'read', 'write')),
        can_run_commands INTEGER NOT NULL DEFAULT 0 CHECK (can_run_commands IN (0, 1)),
        max_steps        INTEGER NOT NULL DEFAULT 25,
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL,
        UNIQUE (conversation_id, name)
      );
      -- In the order they joined, which is the order they are shown in.
      INSERT INTO agents_v10
        SELECT m.new_id, m.conversation_id, a.name, a.description, a.system_prompt, a.provider_id, a.model,
               a.tool_access, a.can_run_commands, a.max_steps, a.created_at, a.updated_at
        FROM agent_moves m JOIN agents a ON a.id = m.old_id ORDER BY m.position;
      INSERT INTO agents_v10
        SELECT id, NULL, name, description, system_prompt, provider_id, model,
               tool_access, can_run_commands, max_steps, created_at, updated_at
        FROM agents WHERE id NOT IN (SELECT old_id FROM agent_moves) ORDER BY rowid;

      DROP TABLE conversation_agents;
      DROP TABLE agents;
      ALTER TABLE agents_v10 RENAME TO agents;

      -- History follows the agent of its own conversation.
      UPDATE agent_runs SET agent_id = (
        SELECT COALESCE(m.new_id, r.agent_id) FROM run_agents r
        LEFT JOIN agent_moves m ON m.conversation_id = r.conversation_id AND m.old_id = r.agent_id
        WHERE r.id = agent_runs.id
      ) WHERE id IN (SELECT id FROM run_agents);
      UPDATE messages SET author_id = (
        SELECT m.new_id FROM agent_moves m WHERE m.conversation_id = messages.conversation_id AND m.old_id = messages.author_id
      ) WHERE author_kind = 'agent' AND EXISTS (
        SELECT 1 FROM agent_moves m WHERE m.conversation_id = messages.conversation_id AND m.old_id = messages.author_id
      );
      UPDATE change_sets SET agent_id = (
        SELECT m.new_id FROM agent_moves m WHERE m.conversation_id = change_sets.conversation_id AND m.old_id = change_sets.agent_id
      ) WHERE EXISTS (
        SELECT 1 FROM agent_moves m WHERE m.conversation_id = change_sets.conversation_id AND m.old_id = change_sets.agent_id
      );
      -- A task goes to the agent of the conversation it came from, else to one in its workspace.
      UPDATE tasks SET assignee_agent_id = (
        SELECT COALESCE(
          (SELECT m.new_id FROM agent_moves m WHERE m.conversation_id = t.conversation_id AND m.old_id = t.agent_id),
          (SELECT m.new_id FROM agent_moves m JOIN conversations c ON c.id = m.conversation_id
           WHERE c.workspace_id = t.workspace_id AND m.old_id = t.agent_id ORDER BY m.position LIMIT 1),
          t.agent_id
        ) FROM task_agents t WHERE t.id = tasks.id
      ) WHERE id IN (SELECT id FROM task_agents);

      DROP TABLE agent_moves;
      DROP TABLE run_agents;
      DROP TABLE task_agents;
    `
  },
  {
    id: 11,
    name: 'departments_working_together',
    sql: `
      -- A message that came from another department: where from (its name is kept if it is deleted).
      ALTER TABLE messages ADD COLUMN from_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL;
      ALTER TABLE messages ADD COLUMN from_department TEXT;
      CREATE INDEX idx_messages_from ON messages(from_conversation_id);

      -- Who answers for the department; NULL: its first agent.
      ALTER TABLE conversations ADD COLUMN contact_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL;

      ALTER TABLE tasks ADD COLUMN due_at TEXT;

      -- Tokens one message from the user may lead to, over all agents; NULL: no limit.
      ALTER TABLE workspaces ADD COLUMN token_limit INTEGER CHECK (token_limit > 0);

      -- How much of a department's chat goes along when it writes to another one, in tokens;
      -- NULL: the whole chat, 0: only the message.
      ALTER TABLE workspaces ADD COLUMN chat_token_limit INTEGER CHECK (chat_token_limit >= 0);

      -- Standing rules every agent of the workspace is given.
      CREATE TABLE workspace_rules (
        id           TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        text         TEXT NOT NULL,
        created_by   TEXT NOT NULL, -- 'you' or '@agent'
        created_at   TEXT NOT NULL
      );
    `
  },
  {
    id: 12,
    name: 'rules_about_messages',
    sql: `
      -- Only for one department; NULL: for all.
      ALTER TABLE workspace_rules ADD COLUMN conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE;

      -- The message the rule was written about: a copy, which outlives it (so no foreign key).
      ALTER TABLE workspace_rules ADD COLUMN message_id TEXT;
      ALTER TABLE workspace_rules ADD COLUMN message_author TEXT; -- 'you' or '@agent'
      ALTER TABLE workspace_rules ADD COLUMN message_text TEXT;

      -- The token limit the rule names, enforced by AgentDesk: per message an agent writes
      -- (reply), per message from the user (request), or of a chat sent along (chat).
      ALTER TABLE workspace_rules ADD COLUMN limit_kind TEXT CHECK (limit_kind IN ('reply', 'request', 'chat'));
      ALTER TABLE workspace_rules ADD COLUMN limit_tokens INTEGER CHECK (limit_tokens >= 0);

      -- Limits used to be settings of the workspace; now each belongs to a rule.
      INSERT INTO workspace_rules (id, workspace_id, text, created_by, created_at, limit_kind, limit_tokens)
        SELECT lower(hex(randomblob(16))), id, 'At most ' || token_limit || ' tokens per request.', 'you', updated_at, 'request', token_limit
        FROM workspaces WHERE token_limit IS NOT NULL;
      INSERT INTO workspace_rules (id, workspace_id, text, created_by, created_at, limit_kind, limit_tokens)
        SELECT lower(hex(randomblob(16))), id, 'Send at most ' || chat_token_limit || ' tokens of a chat along to other departments.', 'you', updated_at, 'chat', chat_token_limit
        FROM workspaces WHERE chat_token_limit IS NOT NULL;
      ALTER TABLE workspaces DROP COLUMN token_limit;
      ALTER TABLE workspaces DROP COLUMN chat_token_limit;
    `
  },
  {
    id: 13,
    name: 'consultant',
    sql: `
      -- The chats with the consultant: one per workspace; workspace NULL: about a company
      -- that doesn't exist yet.
      CREATE TABLE consultant_messages (
        id            TEXT PRIMARY KEY,
        workspace_id  TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
        role          TEXT NOT NULL CHECK (role IN ('user', 'consultant', 'note')),
        content       TEXT NOT NULL,
        status        TEXT NOT NULL,
        error         TEXT,
        input_tokens  INTEGER,
        output_tokens INTEGER,
        plan          TEXT, -- JSON: a CompanyPlan the consultant proposed with this message
        plan_status   TEXT CHECK (plan_status IN ('pending', 'applied', 'replaced')),
        created_at    TEXT NOT NULL
      );
      CREATE INDEX idx_consultant_messages_workspace ON consultant_messages(workspace_id);
    `
  }
];

/** Applies every migration not yet recorded in `schema_migrations`, each in its own transaction. */
export function migrate(db: Db, list: readonly Migration[] = migrations): number[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id         INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);
  const applied = new Set(
    db.prepare('SELECT id FROM schema_migrations').all().map((row) => Number(row.id))
  );
  const newlyApplied: number[] = [];
  for (const migration of [...list].sort((a, b) => a.id - b.id)) {
    if (applied.has(migration.id)) continue;
    transaction(db, () => {
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)').run(
        migration.id,
        migration.name,
        new Date().toISOString()
      );
    });
    newlyApplied.push(migration.id);
  }
  return newlyApplied;
}
