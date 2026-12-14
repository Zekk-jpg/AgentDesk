/**
 * The contract between the renderer (UI) and the main process.
 *
 * The renderer never touches Node, the filesystem or secrets directly: everything goes
 * through `window.agentDesk`, which the preload script builds from these channels.
 * This file must stay free of runtime dependencies: the sandboxed preload bundles it.
 */
import type { AppEvent, ApprovalMode, Conversation, Message, Workspace } from './domain';

export interface AppInfo {
  name: string;
  version: string;
  /** Node's process.platform: 'win32', 'darwin', 'linux', ... */
  platform: string;
  arch: string;
  versions: { electron: string; chrome: string; node: string };
  dataDir: string;
}

export interface MessagePage {
  messages: Message[];
  hasMore: boolean;
}

export interface AgentDeskApi {
  app: {
    info(): Promise<AppInfo>;
  };
  workspaces: {
    list(): Promise<Workspace[]>;
    /** Opens a folder picker; resolves to null if the user cancels. */
    addFromFolder(): Promise<Workspace | null>;
    update(id: string, changes: { name?: string; approvalMode?: ApprovalMode }): Promise<Workspace>;
    /** Removes the workspace from AgentDesk only; its folder is left as it is. */
    remove(id: string): Promise<void>;
    /** Shows the workspace folder in the system file manager. */
    reveal(id: string): Promise<void>;
  };
  conversations: {
    list(workspaceId: string): Promise<Conversation[]>;
    create(workspaceId: string, title: string): Promise<Conversation>;
    rename(id: string, title: string): Promise<Conversation>;
    delete(id: string): Promise<void>;
  };
  messages: {
    list(conversationId: string, options?: { limit?: number; beforeId?: string }): Promise<MessagePage>;
    send(conversationId: string, content: string): Promise<Message>;
  };
  /**
   * Secrets (e.g. provider API keys) can be stored, checked and removed from the UI,
   * but never read back: only the main process decrypts and uses them.
   */
  secrets: {
    has(id: string): Promise<boolean>;
    set(id: string, value: string): Promise<void>;
    delete(id: string): Promise<void>;
  };
  /** Subscribes to events pushed by the main process; returns an unsubscribe function. */
  onEvent(listener: (event: AppEvent) => void): () => void;
}

export const IpcChannel = {
  appInfo: 'app:info',
  workspacesList: 'workspaces:list',
  workspacesAddFromFolder: 'workspaces:add-from-folder',
  workspacesUpdate: 'workspaces:update',
  workspacesRemove: 'workspaces:remove',
  workspacesReveal: 'workspaces:reveal',
  conversationsList: 'conversations:list',
  conversationsCreate: 'conversations:create',
  conversationsRename: 'conversations:rename',
  conversationsDelete: 'conversations:delete',
  messagesList: 'messages:list',
  messagesSend: 'messages:send',
  secretsHas: 'secrets:has',
  secretsSet: 'secrets:set',
  secretsDelete: 'secrets:delete'
} as const;

export type IpcChannel = (typeof IpcChannel)[keyof typeof IpcChannel];

/** Main → renderer push channel carrying AppEvent payloads. */
export const EVENT_CHANNEL = 'agentdesk:event';
