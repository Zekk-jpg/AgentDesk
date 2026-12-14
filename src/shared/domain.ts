/** Domain types shared by the main process and the renderer. Timestamps are ISO-8601 strings. */

export type ApprovalMode = 'approval' | 'auto';

export interface Workspace {
  id: string;
  name: string;
  rootPath: string;
  approvalMode: ApprovalMode;
  createdAt: string;
  updatedAt: string;
}

export interface Conversation {
  id: string;
  workspaceId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export type MessageAuthorKind = 'user' | 'agent' | 'system';
export type MessageStatus = 'streaming' | 'complete' | 'error';

export interface Message {
  id: string;
  conversationId: string;
  authorKind: MessageAuthorKind;
  /** Agent id for agent messages; null for the user and the system. */
  authorId: string | null;
  content: string;
  status: MessageStatus;
  createdAt: string;
}

/** Pushed from the main process to the renderer. */
export type AppEvent =
  | { type: 'workspace.changed'; workspaceId: string }
  | { type: 'workspace.removed'; workspaceId: string }
  | { type: 'conversation.changed'; workspaceId: string; conversationId: string }
  | { type: 'conversation.removed'; workspaceId: string; conversationId: string }
  | { type: 'message.created'; message: Message };
