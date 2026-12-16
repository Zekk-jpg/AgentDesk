import { describe, expect, it } from 'vitest';
import { migrate, migrations, type Migration } from '../src/main/db/migrations';
import { openSqlite, runNamed, transaction } from '../src/main/db/sqlite';

describe('migrations', () => {
  it('applies each migration once', () => {
    const db = openSqlite(':memory:');
    expect(migrate(db)).toEqual(migrations.map((m) => m.id));
    expect(migrate(db)).toEqual([]);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row.name);
    expect(tables).toEqual([
      'agent_runs',
      'agents',
      'app_settings',
      'attachments',
      'audit_events',
      'change_sets',
      'command_rules',
      'conversation_agents',
      'conversation_summaries',
      'conversations',
      'file_changes',
      'messages',
      'providers',
      'schema_migrations',
      'sqlite_sequence', // from audit_events' AUTOINCREMENT
      'tasks',
      'tool_calls',
      'workspaces'
    ]);
  });

  it('keeps existing messages, in order, when migration 3 rebuilds the messages table', () => {
    const db = openSqlite(':memory:');
    migrate(db, migrations.filter((m) => m.id <= 2));
    db.exec(`
      INSERT INTO workspaces VALUES ('w', 'W', '/w', 'approval', 't', 't');
      INSERT INTO conversations VALUES ('c', 'w', 'General', 't', 't');
      INSERT INTO messages VALUES ('m2', 'c', 'user', NULL, 'second id, first row', 'complete', 't');
      INSERT INTO messages VALUES ('m1', 'c', 'user', NULL, 'first id, second row', 'error', 't');
    `);
    expect(migrate(db, migrations.filter((m) => m.id <= 3))).toEqual([3]);
    const rows = db.prepare('SELECT id, content, status, author_name, run_id, error FROM messages ORDER BY rowid').all();
    expect(rows).toEqual([
      { id: 'm2', content: 'second id, first row', status: 'complete', author_name: null, run_id: null, error: null },
      { id: 'm1', content: 'first id, second row', status: 'error', author_name: null, run_id: null, error: null }
    ]);
    // The new status is accepted, and the cascade from conversations still works.
    db.exec(`UPDATE messages SET status = 'cancelled' WHERE id = 'm1'`);
    db.exec(`DELETE FROM conversations WHERE id = 'c'`);
    expect(db.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 0 });
  });

  it('has unique, increasing migration ids', () => {
    const ids = migrations.map((m) => m.id);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('leaves no trace of a failing migration', () => {
    const db = openSqlite(':memory:');
    const broken: Migration[] = [{ id: 1, name: 'broken', sql: 'CREATE TABLE a (x); NOT VALID SQL;' }];
    expect(() => migrate(db, broken)).toThrow();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'a'").get()).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toEqual({ n: 0 });
  });
});

describe('sqlite helpers', () => {
  it('rolls back a failed transaction and commits a successful one', () => {
    const db = openSqlite(':memory:');
    db.exec('CREATE TABLE t (v INTEGER)');
    expect(() =>
      transaction(db, () => {
        db.prepare('INSERT INTO t VALUES (1)').run();
        throw new Error('boom');
      })
    ).toThrow('boom');
    transaction(db, () => {
      db.prepare('INSERT INTO t VALUES (2)').run();
      transaction(db, () => db.prepare('INSERT INTO t VALUES (3)').run()); // nested joins outer
    });
    expect(db.prepare('SELECT v FROM t ORDER BY v').all().map((r) => r.v)).toEqual([2, 3]);
  });

  it('binds named parameters and ignores extra fields', () => {
    const db = openSqlite(':memory:');
    db.exec('CREATE TABLE p (id TEXT, name TEXT)');
    runNamed(db, 'INSERT INTO p VALUES (@id, @name)', { id: 'x1', name: 'Ada', notAColumn: [1, 2] });
    expect(db.prepare('SELECT * FROM p').get()).toEqual({ id: 'x1', name: 'Ada' });
  });
});
