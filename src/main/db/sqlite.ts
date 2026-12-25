import { DatabaseSync, type SQLInputValue, type StatementResultingChanges } from 'node:sqlite';

/**
 * SQLite via Node's built-in `node:sqlite` (bundled with Electron's Node).
 * No native addon, so nothing to rebuild per platform and nothing for
 * Windows Smart App Control or macOS Gatekeeper to block.
 */
export type Db = DatabaseSync;

export function openSqlite(location: string): Db {
  const db = new DatabaseSync(location);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    if (location !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  } catch (error) {
    // Not a database, for example: don't keep the file open.
    db.close();
    throw error;
  }
  return db;
}

/**
 * Runs `fn` in a transaction: commits on success, rolls back and rethrows on error.
 * A call made while a transaction is already open joins it.
 */
export function transaction<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Runs a statement whose `@name` parameters are read from `params`.
 * Extra properties (e.g. fields of a domain object that are not columns) are ignored.
 */
export function runNamed(db: Db, sql: string, params: object): StatementResultingChanges {
  const statement = db.prepare(sql);
  statement.setAllowUnknownNamedParameters(true);
  return statement.run(params as Record<string, SQLInputValue>);
}
