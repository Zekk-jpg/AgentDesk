import fs from 'node:fs';
import path from 'node:path';
import { migrate } from './migrations';
import { openSqlite, type Db } from './sqlite';

export function openDatabase(dataDir: string): Db {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = openSqlite(path.join(dataDir, 'agentdesk.db'));
  migrate(db);
  return db;
}
