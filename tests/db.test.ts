import { describe, expect, it } from 'vitest';
import { migrate, type Migration } from '../src/main/db/migrations';
import { openSqlite, runNamed, transaction } from '../src/main/db/sqlite';

describe('migrations', () => {
  it('applies each migration once', () => {
    const db = openSqlite(':memory:');
    expect(migrate(db)).toEqual([1]);
    expect(migrate(db)).toEqual([]);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row.name);
    expect(tables).toEqual(['app_settings', 'schema_migrations']);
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
