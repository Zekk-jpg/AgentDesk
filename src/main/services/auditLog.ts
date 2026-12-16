import type { AuditCategory, AuditEvent } from '../../shared/domain';
import type { Db } from '../db/sqlite';
import { AuditRepository } from '../repositories/auditRepository';
import { WorkspaceRepository } from '../repositories/workspaceRepository';
import type { EventSink } from './events';

export const AUDIT_PAGE_SIZE = 100;
export const MAX_AUDIT_PAGE = 500;
/** Longer details (a huge file list) are cut; the log is for reading, not for restoring. */
const MAX_DETAIL = 8_000;

export interface AuditEntry {
  workspaceId?: string | null;
  /** The workspace's name, when it can't be looked up any more (it is being removed). */
  workspaceName?: string;
  category: AuditCategory;
  action: string;
  actor: AuditEvent['actor'];
  summary: string;
  detail?: string | null;
}

/**
 * The activity log: what was run, applied or allowed, and by whom. Services that do such things
 * write to it; nothing can change or remove an entry.
 */
export class AuditLog {
  private readonly repository: AuditRepository;
  private readonly workspaces: WorkspaceRepository;

  constructor(
    db: Db,
    private readonly events: EventSink
  ) {
    this.repository = new AuditRepository(db);
    this.workspaces = new WorkspaceRepository(db);
  }

  record(entry: AuditEntry): AuditEvent {
    const workspaceId = entry.workspaceId ?? null;
    const workspaceName = entry.workspaceName ?? (workspaceId ? (this.workspaces.get(workspaceId)?.name ?? null) : null);
    const detail = entry.detail ? (entry.detail.length > MAX_DETAIL ? `${entry.detail.slice(0, MAX_DETAIL)}\n…` : entry.detail) : null;
    const event = this.repository.add({
      workspaceId,
      workspaceName,
      category: entry.category,
      action: entry.action,
      actor: entry.actor,
      summary: entry.summary,
      detail
    });
    this.events.emit({ type: 'audit.added', event });
    return event;
  }

  list(query: { workspaceId?: string; category?: AuditCategory; beforeId?: number; limit?: number } = {}) {
    const limit = Math.min(Math.max(1, Math.floor(query.limit ?? AUDIT_PAGE_SIZE)), MAX_AUDIT_PAGE);
    return this.repository.list({ ...query, limit });
  }
}

/** "3 files", "1 file". */
export const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;
