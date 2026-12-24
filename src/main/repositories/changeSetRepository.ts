import type { ChangeSet, ChangeSetDetail, ChangeSetStatus, FileChangeKind } from '../../shared/domain';
import { transaction, type Db } from '../db/sqlite';
import { newId, nowIso } from '../db/util';

/** A file change as stored: whole-file text before and after (null = no such file). */
export interface FileChangeRecord {
  path: string;
  before: string | null;
  after: string | null;
  baseHash: string | null;
  appliedHash: string | null;
}

interface ChangeSetRow {
  id: string;
  workspace_id: string;
  conversation_id: string | null;
  agent_name: string | null;
  status: ChangeSetStatus;
  note: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

interface FileRow {
  path: string;
  before_content: string | null;
  after_content: string | null;
  base_hash: string | null;
  applied_hash: string | null;
}

export function kindOf(change: { before: string | null; after: string | null }): FileChangeKind {
  if (change.before === null) return 'create';
  if (change.after === null) return 'delete';
  return 'modify';
}

const toFile = (row: FileRow): FileChangeRecord => ({
  path: row.path,
  before: row.before_content,
  after: row.after_content,
  baseHash: row.base_hash,
  appliedHash: row.applied_hash
});

export class ChangeSetRepository {
  constructor(private readonly db: Db) {}

  private header(row: ChangeSetRow): Omit<ChangeSet, 'files'> {
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      conversationId: row.conversation_id,
      agentName: row.agent_name,
      status: row.status,
      note: row.note,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      resolvedAt: row.resolved_at
    };
  }

  private row(id: string): ChangeSetRow | null {
    return (this.db.prepare('SELECT * FROM change_sets WHERE id = ?').get(id) as unknown as ChangeSetRow) ?? null;
  }

  files(changeSetId: string): FileChangeRecord[] {
    return this.db
      .prepare('SELECT * FROM file_changes WHERE change_set_id = ? ORDER BY path')
      .all(changeSetId)
      .map((r) => toFile(r as unknown as FileRow));
  }

  /** Summary: the header plus each file's path and kind (no contents). */
  get(id: string): ChangeSet | null {
    const row = this.row(id);
    if (!row) return null;
    const files = this.db
      .prepare(
        `SELECT path, before_content IS NULL AS created, after_content IS NULL AS deleted
         FROM file_changes WHERE change_set_id = ? ORDER BY path`
      )
      .all(id)
      .map((r) => ({ path: String(r.path), kind: (r.created ? 'create' : r.deleted ? 'delete' : 'modify') as FileChangeKind }));
    return { ...this.header(row), files };
  }

  detail(id: string): ChangeSetDetail | null {
    const row = this.row(id);
    if (!row) return null;
    return {
      ...this.header(row),
      files: this.files(id).map((f) => ({ path: f.path, kind: kindOf(f), before: f.before, after: f.after }))
    };
  }

  /** Newest first. */
  listByWorkspace(workspaceId: string): ChangeSet[] {
    return this.db
      .prepare('SELECT id FROM change_sets WHERE workspace_id = ? ORDER BY updated_at DESC, rowid DESC')
      .all(workspaceId)
      .map((r) => this.get(String(r.id))!)
      .filter(Boolean);
  }

  pendingForConversation(conversationId: string): ChangeSet | null {
    const row = this.db
      .prepare(`SELECT id FROM change_sets WHERE conversation_id = ? AND status = 'pending' ORDER BY rowid DESC LIMIT 1`)
      .get(conversationId);
    return row ? this.get(String(row.id)) : null;
  }

  /** Files of the pending sets of a workspace's other conversations, the newest set first. */
  pendingElsewhere(workspaceId: string, conversationId: string): { department: string; path: string; before: string | null; after: string | null }[] {
    return this.db
      .prepare(
        `SELECT c.title, f.path, f.before_content, f.after_content
         FROM change_sets s JOIN conversations c ON c.id = s.conversation_id JOIN file_changes f ON f.change_set_id = s.id
         WHERE s.workspace_id = ? AND s.conversation_id <> ? AND s.status = 'pending' ORDER BY s.updated_at DESC, s.rowid DESC, f.path`
      )
      .all(workspaceId, conversationId)
      .map((r) => ({
        department: String(r.title),
        path: String(r.path),
        before: r.before_content as string | null,
        after: r.after_content as string | null
      }));
  }

  create(input: { workspaceId: string; conversationId: string; agentId: string; agentName: string }): string {
    const id = newId();
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO change_sets (id, workspace_id, conversation_id, agent_id, agent_name, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(id, input.workspaceId, input.conversationId, input.agentId, input.agentName, now, now);
    return id;
  }

  /** Replaces the set's files. */
  replaceFiles(changeSetId: string, files: FileChangeRecord[]): void {
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM file_changes WHERE change_set_id = ?').run(changeSetId);
      const insert = this.db.prepare(
        `INSERT INTO file_changes (id, change_set_id, path, before_content, after_content, base_hash, applied_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      for (const f of files) insert.run(newId(), changeSetId, f.path, f.before, f.after, f.baseHash, f.appliedHash);
      this.db.prepare('UPDATE change_sets SET updated_at = ? WHERE id = ?').run(nowIso(), changeSetId);
    });
  }

  setAppliedHash(changeSetId: string, path: string, hash: string | null): void {
    this.db.prepare('UPDATE file_changes SET applied_hash = ? WHERE change_set_id = ? AND path = ?').run(hash, changeSetId, path);
  }

  setStatus(id: string, status: ChangeSetStatus, note: string | null = null): void {
    const now = nowIso();
    this.db
      .prepare('UPDATE change_sets SET status = ?, note = ?, updated_at = ?, resolved_at = ? WHERE id = ?')
      .run(status, note, now, status === 'pending' ? null : now, id);
  }

  setNote(id: string, note: string | null): void {
    this.db.prepare('UPDATE change_sets SET note = ? WHERE id = ?').run(note, id);
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM change_sets WHERE id = ?').run(id);
  }
}
