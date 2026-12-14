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
