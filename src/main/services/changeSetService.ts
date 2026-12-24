import type { ApplyResult, ChangeSet, ChangeSetDetail, Conflict } from '../../shared/domain';
import { transaction, type Db } from '../db/sqlite';
import type { WaitingFile } from '../agent/tools';
import { ChangeSetRepository, kindOf, type FileChangeRecord } from '../repositories/changeSetRepository';
import { WorkspaceRepository } from '../repositories/workspaceRepository';
import { Sandbox, sha256 } from '../workspace/sandbox';
import { AuditLog, plural } from './auditLog';
import { UserError } from './errors';
import type { EventSink } from './events';

/**
 * Change sets: an agent's file changes, kept out of the project until they are applied.
 * Each conversation has at most one pending set; later replies add to it.
 */
export class ChangeSetService {
  readonly repository: ChangeSetRepository;
  private readonly workspaces: WorkspaceRepository;
  private readonly audit: AuditLog;
  /**
   * Whether an agent is working in a conversation. Its run builds on the conversation's
   * pending set, so that set can't be applied or rejected until the run ends.
   */
  isConversationBusy: (conversationId: string) => boolean = () => false;

  constructor(
    private readonly db: Db,
    private readonly events: EventSink
  ) {
    this.repository = new ChangeSetRepository(db);
    this.workspaces = new WorkspaceRepository(db);
    this.audit = new AuditLog(db, events);
  }

  list(workspaceId: string): ChangeSet[] {
    return this.repository.listByWorkspace(workspaceId);
  }

  get(id: string): ChangeSetDetail {
    const detail = this.repository.detail(id);
    if (!detail) throw new UserError('Change set not found.');
    return detail;
  }

  /** Unapproved changes in a conversation, to show the next reply what is already changed. */
  pendingFiles(conversationId: string): FileChangeRecord[] {
    const pending = this.repository.pendingForConversation(conversationId);
    return pending ? this.repository.files(pending.id) : [];
  }

  /** What other departments changed and the user hasn't approved yet, for agents to read. */
  waitingElsewhere(workspaceId: string, conversationId: string): WaitingFile[] {
    return this.repository.pendingElsewhere(workspaceId, conversationId).map((f) => ({ department: f.department, path: f.path, content: f.after, kind: kindOf(f) }));
  }

  sandboxFor(workspaceId: string): Sandbox {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) throw new UserError('Workspace not found.');
    return new Sandbox(workspace.rootPath);
  }

  /**
   * Stores a run's changes: they replace the files of the conversation's pending set (the run
   * started from that set, so its view already includes them). Returns the set's id, or null
   * when nothing is left changed.
   */
  saveRunChanges(input: {
    workspaceId: string;
    conversationId: string;
    agentId: string;
    agentName: string;
    files: FileChangeRecord[];
  }): string | null {
    const id = transaction(this.db, () => {
      const pending = this.repository.pendingForConversation(input.conversationId);
      if (input.files.length === 0) {
        if (pending) this.repository.delete(pending.id);
        return null;
      }
      const setId = pending?.id ?? this.repository.create(input);
      this.repository.replaceFiles(setId, input.files);
      return setId;
    });
    if (id) this.emit(input.workspaceId, id);
    return id;
  }

  /**
   * Writes a pending set to disk. Every file must still be as the agent first saw it; if not,
   * nothing is written and the conflicts are returned (unless `force`).
   */
  apply(id: string, options: { force?: boolean } = {}): ApplyResult {
    const set = this.requireStatus(id, 'pending', 'Only pending changes can be applied.');
    this.requireIdle(set);
    return this.applyNow(set, options.force ?? false, 'user');
  }

  /**
   * `how`: the user applied it, auto mode did, the user chose to before a command ran, or an
   * allowed command's rule did.
   */
  private applyNow(set: ChangeSet, force: boolean, how: 'user' | 'auto' | 'command' | 'rule'): ApplyResult {
    const id = set.id;
    const sandbox = this.sandboxFor(set.workspaceId);
    const files = this.repository.files(id);
    if (!force) {
      const conflicts = files.flatMap((f) => this.check(sandbox, f.path, f.baseHash, 'apply'));
      if (conflicts.length) return { ok: false, conflicts };
    }
    this.writeAll(sandbox, files.map((f) => ({ path: f.path, content: f.after })), (path, hash) =>
      this.repository.setAppliedHash(id, path, hash)
    );
    this.repository.setStatus(id, 'applied');
    this.emit(set.workspaceId, id);
    const suffix = { user: '', auto: ' automatically', command: ' before running a command', rule: ' before running an allowed command' }[how];
    this.record(set, 'changes.applied', how === 'auto' || how === 'rule' ? 'app' : 'user', `Applied ${this.whose(set)} to ${plural(files.length, 'file')}${suffix}`, force);
    return { ok: true };
  }

  reject(id: string): void {
    const set = this.requireStatus(id, 'pending', 'Only pending changes can be rejected.');
    this.requireIdle(set);
    this.repository.setStatus(id, 'rejected');
    this.emit(set.workspaceId, id);
    this.record(set, 'changes.rejected', 'user', `Rejected ${this.whose(set)} to ${plural(set.files.length, 'file')}`);
  }

  /** Puts files back as they were before an applied set, unless they were changed since. */
  revert(id: string, options: { force?: boolean } = {}): ApplyResult {
    const set = this.requireStatus(id, 'applied', 'Only applied changes can be reverted.');
    const sandbox = this.sandboxFor(set.workspaceId);
    const files = this.repository.files(id);
    if (!options.force) {
      const conflicts = files.flatMap((f) => this.check(sandbox, f.path, f.appliedHash, 'revert'));
      if (conflicts.length) return { ok: false, conflicts };
    }
    this.writeAll(sandbox, files.map((f) => ({ path: f.path, content: f.before })));
    this.repository.setStatus(id, 'reverted');
    this.emit(set.workspaceId, id);
    this.record(set, 'changes.reverted', 'user', `Reverted ${this.whose(set)} to ${plural(files.length, 'file')}`, options.force ?? false);
    return { ok: true };
  }

  /**
   * Used at the end of a run in auto mode: apply now, or leave pending with a note on
   * conflict. The run calling this is the one that built the set, so it is not "busy".
   */
  autoApply(id: string): ApplyResult {
    const result = this.applyNow(this.requireStatus(id, 'pending', 'Only pending changes can be applied.'), false, 'auto');
    if (!result.ok) {
      const set = this.repository.get(id)!;
      this.repository.setNote(id, `Not applied automatically: ${result.conflicts.length} file(s) changed on disk in the meantime.`);
      this.emit(set.workspaceId, id);
    }
    return result;
  }

  /**
   * Applies a pending set for the run that is building it (the user chose to apply the changes
   * before a command runs). Conflicts leave it pending and are returned.
   */
  applyForRun(id: string, options: { byRule?: boolean } = {}): ApplyResult {
    return this.applyNow(this.requireStatus(id, 'pending', 'Only pending changes can be applied.'), false, options.byRule ? 'rule' : 'command');
  }

  private whose(set: ChangeSet): string {
    return set.agentName ? `@${set.agentName}'s changes` : 'changes';
  }

  /** One activity log entry for a set; the detail lists its files. */
  private record(set: ChangeSet, action: string, actor: 'user' | 'app', summary: string, forced = false): void {
    this.audit.record({
      workspaceId: set.workspaceId,
      category: 'changes',
      action,
      actor,
      summary: forced ? `${summary}, overwriting files changed on disk` : summary,
      detail: set.files.map((f) => `${f.kind.padEnd(6)} ${f.path}`).join('\n')
    });
  }

  private requireStatus(id: string, status: ChangeSet['status'], message: string): ChangeSet {
    const set = this.repository.get(id);
    if (!set) throw new UserError('Change set not found.');
    if (set.status !== status) throw new UserError(message);
    return set;
  }

  private requireIdle(set: ChangeSet): void {
    if (set.conversationId && this.isConversationBusy(set.conversationId)) {
      throw new UserError('An agent is still working on these changes. Wait for it to finish or stop it first.');
    }
  }

  private check(sandbox: Sandbox, path: string, expected: string | null, action: 'apply' | 'revert'): Conflict[] {
    const actual = sandbox.hashOnDisk(path);
    if (actual === expected) return [];
    let reason: string;
    if (expected === null) reason = 'a file now exists there';
    else if (actual === null) reason = 'the file was deleted';
    else reason = action === 'apply' ? 'the file changed after the agent read it' : 'the file changed after it was applied';
    return [{ path, reason }];
  }

  /**
   * Writes (or deletes, for null) each file. If one fails, the files already written are put
   * back, so a set is applied entirely or not at all.
   */
  private writeAll(
    sandbox: Sandbox,
    files: { path: string; content: string | null }[],
    onWritten?: (path: string, hash: string | null) => void
  ): void {
    const done: { path: string; previous: Buffer | null }[] = [];
    try {
      for (const file of files) {
        const previous = sandbox.readBytes(file.path);
        if (file.content === null) sandbox.remove(file.path);
        else sandbox.write(file.path, file.content);
        done.push({ path: file.path, previous });
        onWritten?.(file.path, file.content === null ? null : sha256(Buffer.from(file.content, 'utf8')));
      }
    } catch (error) {
      for (const { path, previous } of done.reverse()) {
        try {
          if (previous === null) sandbox.remove(path);
          else sandbox.write(path, previous.toString('utf8'));
        } catch {
          // best effort
        }
      }
      throw new UserError(`Could not write the files: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private emit(workspaceId: string, changeSetId: string): void {
    this.events.emit({ type: 'change_set.changed', workspaceId, changeSetId });
  }
}
