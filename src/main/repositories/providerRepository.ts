import type { ProviderKind } from '../../shared/domain';
import { runNamed, type Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

/** A provider as stored; `hasApiKey` is added by the service, which owns the secret store. */
export interface ProviderRecord {
  id: string;
  /** Null for a general provider. */
  workspaceId: string | null;
  kind: ProviderKind;
  name: string;
  baseUrl: string | null;
  startCommand: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ProviderRow {
  id: string;
  workspace_id: string | null;
  kind: ProviderKind;
  name: string;
  base_url: string | null;
  start_command: string | null;
  created_at: string;
  updated_at: string;
}

const toRecord = (row: ProviderRow): ProviderRecord => ({
  id: row.id,
  workspaceId: row.workspace_id,
  kind: row.kind,
  name: row.name,
  baseUrl: row.base_url,
  startCommand: row.start_command,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

export class ProviderRepository {
  constructor(private readonly db: Db) {}

  list(): ProviderRecord[] {
    return this.db
      .prepare('SELECT * FROM providers ORDER BY name COLLATE NOCASE, rowid')
      .all()
      .map((row) => toRecord(row as unknown as ProviderRow));
  }

  get(id: string): ProviderRecord | null {
    const row = this.db.prepare('SELECT * FROM providers WHERE id = ?').get(id);
    return row ? toRecord(row as unknown as ProviderRow) : null;
  }

  create(input: {
    workspaceId?: string | null;
    kind: ProviderKind;
    name: string;
    baseUrl: string | null;
    startCommand?: string | null;
  }): ProviderRecord {
    const now = nowIso();
    const record: ProviderRecord = {
      id: newId(),
      ...input,
      workspaceId: input.workspaceId ?? null,
      startCommand: input.startCommand ?? null,
      createdAt: now,
      updatedAt: now
    };
    runNamed(
      this.db,
      `INSERT INTO providers (id, workspace_id, kind, name, base_url, start_command, created_at, updated_at)
       VALUES (@id, @workspaceId, @kind, @name, @baseUrl, @startCommand, @createdAt, @updatedAt)`,
      record
    );
    return record;
  }

  update(id: string, changes: { name?: string; baseUrl?: string | null; startCommand?: string | null }): ProviderRecord {
    const existing = this.get(id);
    if (!existing) throw new Error('Provider not found');
    const next: ProviderRecord = { ...existing, ...changes, updatedAt: nowIso() };
    runNamed(this.db, 'UPDATE providers SET name = @name, base_url = @baseUrl, start_command = @startCommand, updated_at = @updatedAt WHERE id = @id', next);
    return next;
  }

  delete(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM providers WHERE id = ?').run(id).changes) > 0;
  }
}
