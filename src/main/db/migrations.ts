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
