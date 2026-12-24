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
      'consultant_messages',
      'conversation_summaries',
      'conversations',
      'file_changes',
      'messages',
      'providers',
      'schema_migrations',
      'sqlite_sequence', // from audit_events' AUTOINCREMENT
      'tasks',
      'tool_calls',
      'workspace_rules',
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

  it('gives each conversation its own agents, with their history, when migration 10 splits shared agents', () => {
    const db = openSqlite(':memory:');
    migrate(db, migrations.filter((m) => m.id <= 9));
    db.exec(`
      INSERT INTO workspaces VALUES ('w1', 'One', '/1', 'approval', 't', 't'), ('w2', 'Two', '/2', 'approval', 't', 't');
      INSERT INTO conversations VALUES ('c1', 'w1', 'A', 't', 't'), ('c2', 'w1', 'B', 't', 't'), ('c3', 'w2', 'C', 't', 't');
      INSERT INTO providers (id, kind, name, created_at, updated_at) VALUES ('p', 'openai', 'P', 't', 't');
      INSERT INTO agents (id, name, system_prompt, provider_id, model, tool_access, can_run_commands, max_steps, created_at, updated_at)
        VALUES ('coder', 'coder', 'Be brief.', 'p', 'm1', 'write', 1, 7, 't', 't'),
               ('qa', 'qa', '', 'p', 'm2', 'read', 0, 25, 't', 't'),
               ('spare', 'spare', '', NULL, 'm3', 'none', 0, 25, 't', 't');
      INSERT INTO conversation_agents VALUES ('c1', 'qa', '1'), ('c1', 'coder', '2'), ('c2', 'coder', '3'), ('c3', 'coder', '4');
      INSERT INTO agent_runs (id, conversation_id, agent_id, model, status, started_at)
        VALUES ('r1', 'c1', 'coder', 'm1', 'complete', 't'), ('r2', 'c2', 'coder', 'm1', 'complete', 't'),
               ('r3', 'c2', 'qa', 'm2', 'complete', 't');
      INSERT INTO messages (id, conversation_id, author_kind, author_id, author_name, content, run_id, created_at)
        VALUES ('m0', 'c2', 'user', NULL, NULL, 'hi', NULL, 't'), ('m1', 'c1', 'agent', 'coder', 'coder', 'x', 'r1', 't'),
               ('m2', 'c2', 'agent', 'coder', 'coder', 'y', 'r2', 't');
      INSERT INTO change_sets (id, workspace_id, conversation_id, agent_id, agent_name, status, created_at, updated_at)
        VALUES ('s', 'w1', 'c2', 'coder', 'coder', 'applied', 't', 't');
      INSERT INTO tasks (id, workspace_id, number, title, status, assignee_kind, assignee_agent_id, created_by, conversation_id, created_at, updated_at)
        VALUES ('t1', 'w1', 1, 'from c2', 'todo', 'agent', 'coder', 'you', 'c2', 't', 't'),
               ('t2', 'w2', 1, 'in w2', 'todo', 'agent', 'coder', 'you', NULL, 't', 't'),
               ('t3', 'w2', 2, 'not in w2', 'todo', 'agent', 'spare', 'you', NULL, 't', 't'),
               ('t4', 'w1', 2, 'mine', 'todo', 'user', NULL, 'you', NULL, 't', 't');
    `);
    expect(migrate(db, migrations.filter((m) => m.id <= 10))).toEqual([10]);

    const agents = db.prepare('SELECT * FROM agents ORDER BY rowid').all();
    expect(agents.map((a) => [a.conversation_id, a.name])).toEqual([
      ['c1', 'qa'],
      ['c1', 'coder'],
      ['c2', 'coder'],
      ['c3', 'coder'],
      [null, 'spare']
    ]);
    const inC = (c: string) => agents.find((a) => a.conversation_id === c && a.name === 'coder')!;
    expect(inC('c1').id).toBe('coder');
    expect(new Set(agents.map((a) => a.id)).size).toBe(5);
    expect(inC('c3')).toMatchObject({ system_prompt: 'Be brief.', provider_id: 'p', model: 'm1', tool_access: 'write', can_run_commands: 1, max_steps: 7 });

    const column = (sql: string) => db.prepare(sql).all().map((r) => Object.values(r)[0]);
    // Each run, message and change set points at the agent of its own conversation; an agent that
    // had left the conversation keeps its history.
    expect(column('SELECT agent_id FROM agent_runs ORDER BY id')).toEqual(['coder', inC('c2').id, 'qa']);
    expect(column('SELECT author_id FROM messages ORDER BY id')).toEqual([null, 'coder', inC('c2').id]);
    expect(column('SELECT agent_id FROM change_sets')).toEqual([inC('c2').id]);
    expect(column('SELECT assignee_agent_id FROM tasks ORDER BY id')).toEqual([inC('c2').id, inC('c3').id, 'spare', null]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(column("SELECT name FROM sqlite_master WHERE name IN ('agent_moves', 'run_agents', 'task_agents', 'agents_v10')")).toEqual([]);
    expect(column('SELECT workspace_id FROM providers')).toEqual([null]);

    // Names are unique per conversation, regardless of case; agents go with their conversation.
    expect(() => db.exec("INSERT INTO agents (id, conversation_id, name, model, created_at, updated_at) VALUES ('x', 'c2', 'CODER', 'm', 't', 't')")).toThrow(/UNIQUE/);
    db.exec("DELETE FROM conversations WHERE id = 'c2'");
    expect(column('SELECT conversation_id FROM agents ORDER BY rowid')).toEqual(['c1', 'c1', 'c3', null]);
  });

  it('turns the limits of a workspace into rules in migration 12', () => {
    const db = openSqlite(':memory:');
    migrate(db, migrations.filter((m) => m.id <= 11));
    db.exec(`INSERT INTO workspaces (id, name, root_path, token_limit, chat_token_limit, created_at, updated_at) VALUES
      ('w1', 'a', '/a', 40000, 0, 't', 't'), ('w2', 'b', '/b', NULL, NULL, 't', 't');
      INSERT INTO workspace_rules VALUES ('r', 'w1', 'Always write tests.', '@ali', 't');`);
    migrate(db);
    expect(db.prepare('SELECT workspace_id, text, limit_kind, limit_tokens FROM workspace_rules ORDER BY rowid').all().map((r) => Object.values(r))).toEqual([
      ['w1', 'Always write tests.', null, null],
      ['w1', 'At most 40000 tokens per request.', 'request', 40000],
      ['w1', 'Send at most 0 tokens of a chat along to other departments.', 'chat', 0]
    ]);
    expect(Object.keys(db.prepare('SELECT * FROM workspaces').get()!)).not.toContain('token_limit');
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
