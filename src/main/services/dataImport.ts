import fs from 'node:fs';
import path from 'node:path';
import { migrations } from '../db/migrations';
import { openSqlite } from '../db/sqlite';
import { UserError } from './errors';

const DATABASE = 'agentdesk.db';
const WAL = `${DATABASE}-wal`;
/** The database, the encrypted API keys, and the file with the key (itself encrypted by Windows) that opens them. */
const COPIED = [DATABASE, WAL, 'secrets.json', 'Local State'];
const REPLACED = [...COPIED, `${DATABASE}-shm`];

/** The import's folder in this copy's data folder is renamed as it goes through these steps. */
const PREPARING = 'import-preparing';
const READY = 'import-ready';
const MOVING = 'import-moving';

/** Whether another copy of AgentDesk keeps data in `sourceDir`. */
export function hasData(sourceDir: string): boolean {
  return fs.existsSync(path.join(sourceDir, DATABASE));
}

/** On Windows a running copy holds this file open for itself and deletes it when it ends. */
function isRunning(sourceDir: string): boolean {
  try {
    fs.closeSync(fs.openSync(path.join(sourceDir, 'lockfile'), 'r+'));
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

function fingerprint(dir: string): string {
  return COPIED.map((name) => {
    const stat = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
    return stat ? `${stat.size}:${stat.mtimeMs}` : '-';
  }).join('|');
}

/**
 * Copies another copy's data next to ours and checks it; `applyImport` puts it in place at the
 * next start. The other copy's files are only read, and its database is opened only as a copy.
 */
export function prepareImport(sourceDir: string, dataDir: string): void {
  if (path.resolve(sourceDir) === path.resolve(dataDir)) throw new UserError('This copy already uses that data.');
  if (!hasData(sourceDir)) throw new UserError('The installed copy has no data to bring over.');
  if (isRunning(sourceDir)) throw new UserError('Close the installed copy of AgentDesk first, then try again.');

  const staging = path.join(dataDir, PREPARING);
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  try {
    const before = fingerprint(sourceDir);
    for (const name of COPIED) {
      const from = path.join(sourceDir, name);
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(staging, name));
    }
    if (fingerprint(sourceDir) !== before) throw new UserError('The installed copy changed its data meanwhile. Close it and try again.');
    checkDatabase(path.join(staging, DATABASE));
    fs.rmSync(path.join(dataDir, READY), { recursive: true, force: true });
    fs.renameSync(staging, path.join(dataDir, READY));
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

function checkDatabase(file: string): void {
  let newest: number;
  try {
    // Closing it also merges the write-ahead log into the file.
    const db = openSqlite(file);
    try {
      if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Error('quick_check failed');
      newest = Number(db.prepare('SELECT MAX(id) AS id FROM schema_migrations').get()?.id);
    } finally {
      db.close();
    }
  } catch (error) {
    console.error('[import] the copied database cannot be used:', error);
    throw new UserError("The installed copy's data can't be read, so nothing was changed.");
  }
  if (newest > Math.max(...migrations.map((m) => m.id))) {
    throw new UserError('The installed copy is newer than this one. Update this copy first.');
  }
}

/**
 * Puts prepared data in place of this copy's own, which is kept in a "before-import" folder.
 * Must run before the database is opened and before Electron reads "Local State". If it is cut
 * short, the next start goes on where it stopped. Returns whether data was brought over.
 */
export function applyImport(dataDir: string, now = new Date()): boolean {
  const ready = path.join(dataDir, READY);
  const moving = path.join(dataDir, MOVING);
  if (fs.existsSync(ready)) {
    const backup = path.join(dataDir, `before-import-${now.toISOString().replace(/[:.]/g, '-')}`);
    for (const name of REPLACED) {
      const own = path.join(dataDir, name);
      if (!fs.existsSync(own)) continue;
      fs.mkdirSync(backup, { recursive: true });
      fs.renameSync(own, path.join(backup, name));
    }
    fs.renameSync(ready, moving);
  }
  if (!fs.existsSync(moving)) return false;
  for (const name of COPIED) {
    const from = path.join(moving, name);
    if (fs.existsSync(from)) fs.renameSync(from, path.join(dataDir, name));
  }
  fs.rmSync(moving, { recursive: true, force: true });
  return true;
}
