import fs from 'node:fs';
import path from 'node:path';
import type { ApprovalMode, Conversation, ConversationSummary, ImageMime, Message, Workspace } from '../../shared/domain';
import { transaction, type Db } from '../db/sqlite';
import { AgentRepository } from '../repositories/agentRepository';
import { AttachmentRepository } from '../repositories/attachmentRepository';
import { ConversationRepository } from '../repositories/conversationRepository';
import { MessageRepository, type MessagePage } from '../repositories/messageRepository';
import { SummaryRepository } from '../repositories/summaryRepository';
import { WorkspaceRepository } from '../repositories/workspaceRepository';
import { checkImages, type ImageInput } from './attachments';
import { AuditLog } from './auditLog';
import { UserError } from './errors';
import type { EventSink } from './events';

export const DEFAULT_CONVERSATION_TITLE = 'General';
export const MAX_MESSAGE_LENGTH = 100_000;
const MAX_NAME_LENGTH = 120;

export { UserError } from './errors';

/** Lets the agent runner react to what users do, without AppServices depending on it. */
export interface AppServiceHooks {
  /** A user message was stored (agents may need to answer it). */
  afterUserMessage?(message: Message): void;
  /** These conversations are about to be deleted (stop anything running in them). */
  beforeConversationsRemoved?(conversationIds: string[]): void;
  /** This workspace is about to be deleted, with its providers (clean up what isn't in the database). */
  beforeWorkspaceRemoved?(workspaceId: string): void;
}

export function cleanName(value: string, what: string): string {
  const name = value.trim().replace(/\s+/g, ' ');
  if (!name) throw new UserError(`${what} cannot be empty.`);
  if (name.length > MAX_NAME_LENGTH) throw new UserError(`${what} is too long (max ${MAX_NAME_LENGTH} characters).`);
  return name;
}

/** Paths compare case-insensitively on Windows and macOS (their default filesystems). */
function samePath(a: string, b: string): boolean {
  return process.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase();
}

/**
 * Application logic over the repositories. Knows nothing about Electron: the main process
 * wires it to IPC and dialogs, tests use it directly.
 */
export class AppServices {
  readonly workspaces: WorkspaceRepository;
  readonly conversations: ConversationRepository;
  readonly messages: MessageRepository;
  private readonly agents: AgentRepository;
  private readonly attachments: AttachmentRepository;
  private readonly summaries: SummaryRepository;
  private readonly audit: AuditLog;

  constructor(
    private readonly db: Db,
    private readonly events: EventSink,
    private readonly hooks: AppServiceHooks = {}
  ) {
    this.workspaces = new WorkspaceRepository(db);
    this.conversations = new ConversationRepository(db);
    this.messages = new MessageRepository(db);
    this.agents = new AgentRepository(db);
    this.attachments = new AttachmentRepository(db);
    this.summaries = new SummaryRepository(db);
    this.audit = new AuditLog(db, events);
  }

  /** An attached image's bytes, for display. */
  attachment(id: string): { mime: ImageMime; data: Uint8Array } {
    const stored = this.attachments.get(id);
    if (!stored) throw new UserError('Image not found.');
    return { mime: stored.mime, data: stored.data };
  }

  /** The summary agents get of a long conversation's older messages, if one was needed. */
  summary(conversationId: string): ConversationSummary | null {
    return this.summaries.latest(conversationId);
  }

  // ---- workspaces --------------------------------------------------------------------------

  /**
   * Adds an existing folder as a workspace, with a default conversation. Adding a folder that
   * is already a workspace returns that workspace instead of creating a duplicate.
   */
  addWorkspace(folder: string, name?: string): Workspace {
    const rootPath = path.resolve(folder);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(rootPath);
    } catch {
      throw new UserError(`Folder not found: ${rootPath}`);
    }
    if (!stat.isDirectory()) throw new UserError(`Not a folder: ${rootPath}`);

    const existing = this.workspaces.list().find((w) => samePath(w.rootPath, rootPath));
    if (existing) return existing;

    const workspace = transaction(this.db, () => {
      const created = this.workspaces.create({
        name: cleanName(name ?? (path.basename(rootPath) || rootPath), 'Workspace name'),
        rootPath
      });
      this.conversations.create(created.id, DEFAULT_CONVERSATION_TITLE);
      return created;
    });
    this.events.emit({ type: 'workspace.changed', workspaceId: workspace.id });
    this.audit.record({
      workspaceId: workspace.id,
      category: 'workspaces',
      action: 'workspace.added',
      actor: 'user',
      summary: `Added the workspace ${workspace.name}`,
      detail: workspace.rootPath
    });
    return workspace;
  }

  updateWorkspace(id: string, changes: { name?: string; approvalMode?: ApprovalMode }): Workspace {
    const before = this.workspaces.get(id);
    const workspace = this.workspaces.update(id, {
      ...changes,
      ...(changes.name !== undefined && { name: cleanName(changes.name, 'Workspace name') })
    });
    this.events.emit({ type: 'workspace.changed', workspaceId: id });
    const record = (action: string, summary: string) =>
      this.audit.record({ workspaceId: id, category: 'workspaces', action, actor: 'user', summary });
    if (before && before.name !== workspace.name) record('workspace.renamed', `Renamed the workspace ${before.name} to ${workspace.name}`);
    if (before && before.approvalMode !== workspace.approvalMode) {
      record(
        'workspace.approval_mode',
        workspace.approvalMode === 'auto'
          ? 'Set agent changes to be applied automatically'
          : 'Set agent changes to wait for approval'
      );
    }
    return workspace;
  }

  /** Removes the workspace from the app. The folder and its files are never touched. */
  removeWorkspace(id: string): void {
    const workspace = this.workspaces.get(id);
    this.hooks.beforeConversationsRemoved?.(this.conversations.listByWorkspace(id).map((c) => c.id));
    this.hooks.beforeWorkspaceRemoved?.(id);
    if (!this.workspaces.delete(id)) return;
    this.events.emit({ type: 'workspace.removed', workspaceId: id });
    this.audit.record({
      workspaceId: id,
      workspaceName: workspace?.name,
      category: 'workspaces',
      action: 'workspace.removed',
      actor: 'user',
      summary: `Removed the workspace${workspace ? ` ${workspace.name}` : ''} (its files were not touched)`,
      detail: workspace?.rootPath ?? null
    });
  }

  // ---- conversations -----------------------------------------------------------------------

  createConversation(workspaceId: string, title: string): Conversation {
    if (!this.workspaces.get(workspaceId)) throw new UserError('Workspace not found.');
    const conversation = this.conversations.create(workspaceId, cleanName(title, 'Department name'));
    this.events.emit({ type: 'conversation.changed', workspaceId, conversationId: conversation.id });
    return conversation;
  }

  renameConversation(id: string, title: string): Conversation {
    const conversation = this.conversations.rename(id, cleanName(title, 'Department name'));
    this.events.emit({ type: 'conversation.changed', workspaceId: conversation.workspaceId, conversationId: id });
    return conversation;
  }

  deleteConversation(id: string): void {
    const conversation = this.conversations.get(id);
    if (!conversation) return;
    this.hooks.beforeConversationsRemoved?.([id]);
    this.conversations.delete(id);
    this.events.emit({ type: 'conversation.removed', workspaceId: conversation.workspaceId, conversationId: id });
  }

  /** Chooses the agent that answers when other departments write to this one; null for its first. */
  setContact(id: string, agentId: string | null): Conversation {
    if (!this.conversations.get(id)) throw new UserError('Department not found.');
    if (agentId !== null && !this.agents.listMembers(id).some((a) => a.id === agentId)) throw new UserError('Agent not found in this department.');
    this.conversations.setContact(id, agentId);
    const conversation = this.conversations.get(id)!;
    this.events.emit({ type: 'conversation.changed', workspaceId: conversation.workspaceId, conversationId: id });
    return conversation;
  }

  // ---- messages ----------------------------------------------------------------------------

  listMessages(conversationId: string, options?: { limit?: number; beforeId?: string }): MessagePage {
    return this.messages.list(conversationId, options);
  }

  sendUserMessage(conversationId: string, content: string, images: ImageInput[] = []): Message {
    const text = content.trim();
    const checked = checkImages(images);
    if (!text && checked.length === 0) throw new UserError('Message cannot be empty.');
    if (text.length > MAX_MESSAGE_LENGTH) throw new UserError('Message is too long.');
    const conversation = this.conversations.get(conversationId);
    if (!conversation) throw new UserError('Department not found.');

    const message = transaction(this.db, () => {
      const created = this.messages.create({ conversationId, authorKind: 'user', content: text });
      created.attachments = this.attachments.createAll(created.id, checked);
      this.conversations.touch(conversationId);
      return created;
    });
    this.events.emit({ type: 'message.created', message });
    this.hooks.afterUserMessage?.(message);
    return message;
  }
}
