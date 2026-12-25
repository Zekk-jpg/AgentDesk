import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/main/db/database';
import type { Db } from '../src/main/db/sqlite';
import { applyImport, hasData, prepareImport } from '../src/main/services/dataImport';

let root: string;
let installed: string;
let own: string;
let open: Db[];

const setting = (db: Db) => db.prepare("SELECT value FROM t").get()?.value;
const fill = (dir: string, value: string): Db => {
  const db = openDatabase(dir);
  open.push(db);
  db.exec('CREATE TABLE t (value TEXT)');
  db.prepare('INSERT INTO t VALUES (?)').run(value);
  return db;
};
const list = (dir: string) => fs.readdirSync(dir).sort();

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-import-'));
  installed = path.join(root, 'installed');
  own = path.join(root, 'own');
  open = [];
});
afterEach(() => {
  for (const db of open) if (db.isOpen) db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('bringing over the installed copy\'s data', () => {
  it('replaces this copy\'s data at the next start and keeps the old', () => {
    // Left open: its latest changes are still in the write-ahead log.
    fill(installed, 'theirs');
    fs.writeFileSync(path.join(installed, 'secrets.json'), '{"a":"x"}');
    fs.writeFileSync(path.join(installed, 'Local State'), 'their key');
    fill(own, 'ours').close();
    fs.writeFileSync(path.join(own, 'Local State'), 'our key');
    const before = list(installed);

    prepareImport(installed, own);
    expect(fs.readFileSync(path.join(own, 'Local State'), 'utf8')).toBe('our key');
    expect(applyImport(own)).toBe(true);
    expect(applyImport(own)).toBe(false);

    const db = openDatabase(own);
    open.push(db);
    expect(setting(db)).toBe('theirs');
    expect(fs.readFileSync(path.join(own, 'secrets.json'), 'utf8')).toBe('{"a":"x"}');
    expect(fs.readFileSync(path.join(own, 'Local State'), 'utf8')).toBe('their key');
    const backup = list(own).find((n) => n.startsWith('before-import-'))!;
    expect(list(path.join(own, backup))).toEqual(['Local State', 'agentdesk.db']);
    expect(list(own).filter((n) => n.startsWith('import-'))).toEqual([]);
    expect(list(installed)).toEqual(before);
  });

  it('goes on where it was cut short', () => {
    fill(installed, 'theirs').close();
    fs.writeFileSync(path.join(installed, 'secrets.json'), '{}');
    prepareImport(installed, own);
    // Stopped after the database was moved in.
    fs.renameSync(path.join(own, 'import-ready'), path.join(own, 'import-moving'));
    fs.renameSync(path.join(own, 'import-moving', 'agentdesk.db'), path.join(own, 'agentdesk.db'));
    expect(applyImport(own)).toBe(true);
    expect(list(own)).toEqual(['agentdesk.db', 'secrets.json']);
  });

  it('refuses data it cannot use and changes nothing', () => {
    expect(hasData(installed)).toBe(false);
    expect(() => prepareImport(installed, own)).toThrow(/no data/);
    const db = fill(installed, 'theirs');
    db.exec("INSERT INTO schema_migrations VALUES (9999, 'future', '')");
    expect(() => prepareImport(installed, own)).toThrow(/newer than this one/);
    db.close();
    fs.writeFileSync(path.join(installed, 'agentdesk.db'), 'not a database, but long enough to look at'.repeat(50));
    expect(() => prepareImport(installed, own)).toThrow(/can't be read/);
    expect(list(own)).toEqual([]);
    expect(applyImport(own)).toBe(false);
  });
});
