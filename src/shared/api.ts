/**
 * The contract between the renderer (UI) and the main process.
 *
 * The renderer never touches Node, the filesystem or secrets directly: everything goes
 * through `window.agentDesk`, which the preload script builds from these channels.
 * This file must stay free of runtime dependencies: the sandboxed preload bundles it.
 */
import type {
  ActiveReply,
  Agent,
  AppEvent,
  ApplyResult,
  ApprovalMode,
  AuditCategory,
  AuditEvent,
  ChangeSet,
  ChangeSetDetail,
  CommandDecision,
  ConsultantMessage,
  ConsultantSettings,
  PlanReview,
  GitCommitResult,
  GitStatus,
  GitSyncResult,
  CommandRule,
  Conversation,
  ConversationSummary,
  ImageMime,
  LiveCommand,
  LocalServerStatus,
  Message,
  Provider,
  ProviderKind,
  Task,
  TaskStatus,
  UpdateStatus,
  ToolAccess,
  ToolStep,
  Workspace,
  WorkspaceRule,
  WorkspaceUsage
} from './domain';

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

export interface AuditQuery {
  /** Only this workspace's entries; leave out for every entry. */
  workspaceId?: string;
  category?: AuditCategory;
  /** Entries older than this one (for the next page). */
  beforeId?: number;
  limit?: number;
}

export interface AuditPage {
  events: AuditEvent[];
  hasMore: boolean;
}

export interface NewProvider {
  /** The workspace it is for; leave out for a general provider. */
  workspaceId?: string | null;
  kind: ProviderKind;
  name: string;
  baseUrl?: string | null;
  apiKey?: string | null;
  /** Shell command that starts a local model server (OpenAI-compatible providers only). */
  startCommand?: string | null;
}

/** An image to attach to a message. */
export interface ImageUpload {
  name: string;
  data: Uint8Array;
}

export interface AgentInput {
  name: string;
  description: string;
  systemPrompt: string;
  providerId: string | null;
  model: string;
  toolAccess?: ToolAccess;
  canRunCommands?: boolean;
  maxSteps?: number;
}

/** Who a task is for, as the UI sets it. */
export type TaskAssigneeInput = null | { kind: 'user' } | { kind: 'agent'; agentId: string };

export interface TaskInput {
  title: string;
  notes?: string;
  status?: TaskStatus;
  assignee?: TaskAssigneeInput;
  /** ISO-8601, or null for none. */
  dueAt?: string | null;
}

export interface AgentDeskApi {
  app: {
    info(): Promise<AppInfo>;
    /** Whether a Store copy without workspaces can bring over an installed copy's data. */
    canImport(): Promise<boolean>;
    /** Copies the installed copy's data here in place of this copy's own, and restarts the app. */
    importInstalled(): Promise<void>;
  };
  /** New versions of AgentDesk. */
  updates: {
    status(): Promise<UpdateStatus>;
    /** Looks for a new version now; one that is found downloads in the background. */
    check(): Promise<UpdateStatus>;
    setAutoCheck(on: boolean): Promise<UpdateStatus>;
    /** Quits, installs the downloaded update and starts the new version. */
    install(): Promise<void>;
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
  /** Conversations are the "departments" of the UI: a chat with its own agents. */
  conversations: {
    list(workspaceId: string): Promise<Conversation[]>;
    create(workspaceId: string, title: string): Promise<Conversation>;
    rename(id: string, title: string): Promise<Conversation>;
    /** Chooses the agent that answers when other departments write to this one; null for its first. */
    setContact(id: string, agentId: string | null): Promise<Conversation>;
    delete(id: string): Promise<void>;
    /** What agents are given instead of the conversation's older messages, if anything. */
    summary(id: string): Promise<ConversationSummary | null>;
  };
  messages: {
    list(conversationId: string, options?: { limit?: number; beforeId?: string }): Promise<MessagePage>;
    /**
     * Stores a user message; mentioned agents, and the #departments it names, start replying
     * (with neither, the conversation's only agent).
     */
    send(conversationId: string, content: string, images?: ImageUpload[]): Promise<Message>;
    /** An attached image's bytes. */
    image(attachmentId: string): Promise<{ mime: ImageMime; data: Uint8Array }>;
  };
  /**
   * AI providers. API keys can be stored, replaced and removed from the UI but never read
   * back: only the main process decrypts and uses them.
   */
  providers: {
    /** Every provider: the general ones and each workspace's own. */
    list(): Promise<Provider[]>;
    create(input: NewProvider): Promise<Provider>;
    update(id: string, changes: { name?: string; baseUrl?: string | null; startCommand?: string | null }): Promise<Provider>;
    /** Pass null to remove the stored key. */
    setApiKey(id: string, apiKey: string | null): Promise<Provider>;
    remove(id: string): Promise<void>;
    /** The provider's models; also a connection test. */
    listModels(id: string): Promise<string[]>;
    /** Local servers of providers with a start command. */
    servers(): Promise<LocalServerStatus[]>;
    /** Runs the start command (unless the server already answers) and waits until it answers. */
    startServer(id: string): Promise<LocalServerStatus>;
    /** Stops a server AgentDesk started. */
    stopServer(id: string): Promise<void>;
    /** Recent output of a server AgentDesk started. */
    serverLog(id: string): Promise<string>;
  };
  agents: {
    /** The agents of a workspace's departments; with null, those that are in no department. */
    list(workspaceId: string | null): Promise<Agent[]>;
    /** Adds an agent to a department, using a provider of its workspace or a general one. */
    create(conversationId: string, input: AgentInput): Promise<Agent>;
    update(id: string, changes: Partial<AgentInput>): Promise<Agent>;
    remove(id: string): Promise<void>;
    /** A department's agents, in the order they were added. */
    members(conversationId: string): Promise<Agent[]>;
  };
  runs: {
    /** Stops an agent's reply; what it wrote so far is kept. */
    cancel(runId: string): Promise<void>;
    /** Stops every reply in a conversation, including those waiting their turn. */
    cancelConversation(conversationId: string): Promise<void>;
    /** Stops every reply in the workspace, and what would have followed them. */
    cancelWorkspace(workspaceId: string): Promise<void>;
    /** Replies being written or waiting for their turn. */
    active(workspaceId: string): Promise<ActiveReply[]>;
    /** Tokens the workspace's agents used. */
    usage(workspaceId: string): Promise<WorkspaceUsage>;
    /** The tool calls a reply made, in order. */
    steps(runId: string): Promise<ToolStep[]>;
  };
  /**
   * Advises the user on setting up and running companies. A chat belongs to a workspace, or
   * (null) to a company that doesn't exist yet.
   */
  consultant: {
    settings(): Promise<ConsultantSettings>;
    /** The provider must be a general one. */
    setSettings(settings: { providerId: string; model: string }): Promise<ConsultantSettings>;
    messages(workspaceId: string | null): Promise<ConsultantMessage[]>;
    send(workspaceId: string | null, content: string): Promise<ConsultantMessage>;
    stop(workspaceId: string | null): Promise<void>;
    /** Deletes the chat; what was set up stays. */
    clear(workspaceId: string | null): Promise<void>;
    /** Keeps what the user decided about the parts, rules and models of a message's plan. */
    review(messageId: string, review: PlanReview): Promise<ConsultantMessage>;
    /** Asks for a new plan that keeps the accepted parts and does without the declined ones. */
    revise(messageId: string): Promise<ConsultantMessage>;
    /**
     * Sets up the plan of a message as the user reviewed it; every part must be accepted. For a
     * new company it opens a folder picker first; resolves to null if the user cancels that.
     */
    apply(messageId: string): Promise<Workspace | null>;
  };
  /** Standing rules every agent of a workspace gets with every reply. */
  workspaceRules: {
    list(workspaceId: string): Promise<WorkspaceRule[]>;
    /** For one department or all; `messageId` is the message it is about, kept with it. */
    add(workspaceId: string, rule: { text: string; conversationId?: string | null; messageId?: string | null }): Promise<WorkspaceRule>;
    remove(id: string): Promise<void>;
  };
  /** Shell commands agents ask to run. Nothing runs until the user approves it here. */
  commands: {
    /** Commands in a conversation that wait for approval or are running. */
    live(conversationId: string): Promise<LiveCommand[]>;
    /** With `remember`, a `run` or `apply-and-run` also allows this command here from now on. */
    decide(commandId: string, decision: CommandDecision, options?: { remember?: boolean }): Promise<void>;
  };
  /** The workspace folder's Git repository, through the installed `git`. */
  git: {
    status(workspaceId: string): Promise<GitStatus>;
    /**
     * Commits these files (paths from `status`) with the message; other staged changes stay
     * staged and are not committed. `changeSetId` names the change set being committed, for the
     * activity log.
     */
    commit(workspaceId: string, input: { message: string; paths: string[]; changeSetId?: string }): Promise<GitCommitResult>;
    /** Gets the remote's new commits without changing any file. */
    fetch(workspaceId: string): Promise<GitSyncResult>;
    /** Fetches and moves the branch forward to its upstream; never merges or rebases. */
    pull(workspaceId: string): Promise<GitSyncResult>;
    /** Pushes the branch to its upstream (or publishes it to the remote); never forces. */
    push(workspaceId: string): Promise<GitSyncResult>;
  };
  commandRules: {
    list(workspaceId: string): Promise<CommandRule[]>;
    remove(id: string): Promise<void>;
  };
  audit: {
    /** Activity log entries, newest first. */
    list(query: AuditQuery): Promise<AuditPage>;
  };
  /**
   * Agents' file changes. Pending sets are not on disk yet; applying checks that the files
   * are still as the agent saw them, and returns conflicts instead of overwriting.
   */
  changeSets: {
    list(workspaceId: string): Promise<ChangeSet[]>;
    get(id: string): Promise<ChangeSetDetail>;
    apply(id: string, options?: { force?: boolean }): Promise<ApplyResult>;
    reject(id: string): Promise<void>;
    revert(id: string, options?: { force?: boolean }): Promise<ApplyResult>;
  };
  /** The workspace task board, shared with the agents. */
  tasks: {
    list(workspaceId: string): Promise<Task[]>;
    create(workspaceId: string, input: TaskInput): Promise<Task>;
    update(id: string, changes: Partial<TaskInput>): Promise<Task>;
    remove(id: string): Promise<void>;
  };
  /** Subscribes to events pushed by the main process; returns an unsubscribe function. */
  onEvent(listener: (event: AppEvent) => void): () => void;
}

export const IpcChannel = {
  appInfo: 'app:info',
  appCanImport: 'app:can-import',
  appImport: 'app:import',
  updatesStatus: 'updates:status',
  updatesCheck: 'updates:check',
  updatesSetAutoCheck: 'updates:set-auto-check',
  updatesInstall: 'updates:install',
  workspacesList: 'workspaces:list',
  workspacesAddFromFolder: 'workspaces:add-from-folder',
  workspacesUpdate: 'workspaces:update',
  workspacesRemove: 'workspaces:remove',
  workspacesReveal: 'workspaces:reveal',
  conversationsList: 'conversations:list',
  conversationsCreate: 'conversations:create',
  conversationsRename: 'conversations:rename',
  conversationsSetContact: 'conversations:set-contact',
  conversationsDelete: 'conversations:delete',
  messagesList: 'messages:list',
  messagesSend: 'messages:send',
  messagesImage: 'messages:image',
  conversationsSummary: 'conversations:summary',
  providersServers: 'providers:servers',
  providersStartServer: 'providers:start-server',
  providersStopServer: 'providers:stop-server',
  providersServerLog: 'providers:server-log',
  providersList: 'providers:list',
  providersCreate: 'providers:create',
  providersUpdate: 'providers:update',
  providersSetApiKey: 'providers:set-api-key',
  providersRemove: 'providers:remove',
  providersListModels: 'providers:list-models',
  agentsList: 'agents:list',
  agentsCreate: 'agents:create',
  agentsUpdate: 'agents:update',
  agentsRemove: 'agents:remove',
  agentsMembers: 'agents:members',
  runsCancel: 'runs:cancel',
  runsSteps: 'runs:steps',
  runsCancelConversation: 'runs:cancel-conversation',
  runsCancelWorkspace: 'runs:cancel-workspace',
  runsActive: 'runs:active',
  runsUsage: 'runs:usage',
  consultantSettings: 'consultant:settings',
  consultantSetSettings: 'consultant:set-settings',
  consultantMessages: 'consultant:messages',
  consultantSend: 'consultant:send',
  consultantStop: 'consultant:stop',
  consultantClear: 'consultant:clear',
  consultantReview: 'consultant:review',
  consultantRevise: 'consultant:revise',
  consultantApply: 'consultant:apply',
  workspaceRulesList: 'workspace-rules:list',
  workspaceRulesAdd: 'workspace-rules:add',
  workspaceRulesRemove: 'workspace-rules:remove',
  commandsLive: 'commands:live',
  commandsDecide: 'commands:decide',
  auditList: 'audit:list',
  commandRulesList: 'command-rules:list',
  gitStatus: 'git:status',
  gitCommit: 'git:commit',
  gitFetch: 'git:fetch',
  gitPull: 'git:pull',
  gitPush: 'git:push',
  commandRulesRemove: 'command-rules:remove',
  tasksList: 'tasks:list',
  tasksCreate: 'tasks:create',
  tasksUpdate: 'tasks:update',
  tasksRemove: 'tasks:remove',
  changeSetsList: 'change-sets:list',
  changeSetsGet: 'change-sets:get',
  changeSetsApply: 'change-sets:apply',
  changeSetsReject: 'change-sets:reject',
  changeSetsRevert: 'change-sets:revert'
} as const;

export type IpcChannel = (typeof IpcChannel)[keyof typeof IpcChannel];

/** Main → renderer push channel carrying AppEvent payloads. */
export const EVENT_CHANNEL = 'agentdesk:event';
