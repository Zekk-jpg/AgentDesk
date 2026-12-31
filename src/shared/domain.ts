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
  /** The agent that answers when another department writes to this one; null for its first agent. */
  contactAgentId: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * A number of tokens: per message an agent writes (reply), per message from the user with all
 * it leads to (request), or of a chat that goes along to another department (chat).
 */
export interface RuleLimit {
  kind: 'reply' | 'request' | 'chat';
  tokens: number;
}

/** A standing rule given to every agent of a workspace with every reply. */
export interface WorkspaceRule {
  id: string;
  workspaceId: string;
  text: string;
  /** Only for this department; null for all of them. */
  conversationId: string | null;
  /** A copy of the message the rule was written about; the author is "you" or "@agent". */
  about: { messageId: string; author: string; text: string } | null;
  /** The token limit the rule names, enforced by AgentDesk. */
  limit: RuleLimit | null;
  /** "you", or the "@agent" that wrote down what the user said. */
  createdBy: string;
  createdAt: string;
}

/** Tokens used by a workspace's agents. */
export interface WorkspaceUsage {
  today: TokenUsage;
  /** The last 7 days, today included. */
  week: TokenUsage;
  /** The last 7 days by department, most first (only those that used any). */
  departments: { conversationId: string; title: string; usage: TokenUsage }[];
}

/** A reply that is being written or waits for its turn. */
export interface ActiveReply {
  runId: string;
  conversationId: string;
  agentName: string;
  /** Waiting for the user to allow a command. */
  needsApproval: boolean;
}

/**
 * - `anthropic`: Anthropic's Messages API.
 * - `openai`: OpenAI's API.
 * - `openai-compatible`: any server speaking OpenAI's chat API (OpenRouter, vLLM, Ollama,
 *   LM Studio, ...); needs a base URL.
 */
export type ProviderKind = 'anthropic' | 'openai' | 'openai-compatible';

export interface Provider {
  id: string;
  /** The workspace it belongs to; null for a general one, usable in every workspace. */
  workspaceId: string | null;
  kind: ProviderKind;
  name: string;
  /** Null means the kind's default endpoint. */
  baseUrl: string | null;
  /** Whether an API key is stored. The key itself never leaves the main process. */
  hasApiKey: boolean;
  /** Shell command that starts a local model server for this provider when it is needed. */
  startCommand: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What an agent may do with the project's files. */
export type ToolAccess = 'none' | 'read' | 'write';

export interface Agent {
  id: string;
  /**
   * The conversation (department) it works in. Null only for agents from versions where agents
   * were shared, that were in no conversation: they can't answer, only be copied from.
   */
  conversationId: string | null;
  /** Handle used in @mentions, unique in its department: letters, digits, '-' and '_'. */
  name: string;
  description: string;
  systemPrompt: string;
  /** Null when its provider was removed; the agent can't answer until it gets a new one. */
  providerId: string | null;
  model: string;
  toolAccess: ToolAccess;
  /** Whether it may ask to run shell commands (needs write access; each command needs approval). */
  canRunCommands: boolean;
  /** Model calls per reply before the agent must wrap up. */
  maxSteps: number;
  createdAt: string;
  updatedAt: string;
}

export type MessageAuthorKind = 'user' | 'agent' | 'system';
export type MessageStatus = 'streaming' | 'complete' | 'error' | 'cancelled';

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

/** An agent as the consultant proposes it. */
export interface PlanAgent {
  name: string;
  description: string;
  instructions: string;
  providerId: string;
  model: string;
  toolAccess: ToolAccess;
  canRunCommands: boolean;
  /** Why the company needs it; missing in plans from before 0.7. */
  reason?: string;
  /** The benchmark its model is chosen by; missing in plans from 0.7.1 and before. */
  benchmark?: Benchmark;
  /** The score its work needs, on that benchmark's own scale; null if no scores are known. */
  minScore?: number | null;
  /** What is known about the proposed model, for the user; not kept with the agent. The score is on `benchmark`; null if it wasn't tested. */
  modelFacts?: { score: number | null; price: { input: number; output: number; about?: true } | null };
}

/** Independent benchmarks models are compared by, named after the work they test. Each has its own scale. */
export const BENCHMARKS = [
  'general', 'coding', 'security', 'web', 'mobile', 'games', '3d', 'charts',
  'languages', 'engineering', 'finance', 'legal', 'health', 'strategy', 'economics'
] as const;
export type Benchmark = (typeof BENCHMARKS)[number];

export type PlanDecision = 'accepted' | 'declined';

/** What the user decided about a plan that isn't set up yet. */
export interface PlanReview {
  /** By part key (see planParts); a part that isn't here is still open. */
  parts: Record<string, PlanDecision>;
  /** Indexes of the rules they ticked; no others become rules. Missing in reviews from 0.7.0. */
  rules?: number[];
  /** Other models for new agents. */
  models: { department: string; agent: string; providerId: string; model: string }[];
}

/** What the consultant proposes for a company. Nothing of it happens until the user sets it up. */
export interface CompanyPlan {
  summary: string;
  /** The new company's name; null for changes to one that exists. */
  companyName: string | null;
  departments: { name: string; purpose: string; contact: string | null; agents: PlanAgent[] }[];
  /** New agents in departments that exist. */
  newAgents: { department: string; agent: PlanAgent }[];
  changes: { department: string; agent: string; set: Partial<PlanAgent> }[];
  removals: { department: string; agent: string }[];
  renames: { department: string; name: string }[];
  /** Who goes to whom for what; becomes part of the new agents' instructions. */
  communication: { from: string; to: string; about: string }[];
  rules: { text: string; department: string | null }[];
  review?: PlanReview;
  /** Keys of parts the user accepted in the plan before, but that are different now. */
  adjusted?: string[];
}

/** `replaced`: a newer plan took its place. */
export type PlanStatus = 'pending' | 'applied' | 'replaced';

export interface ConsultantMessage {
  id: string;
  /** The company it is about; null for one that doesn't exist yet. */
  workspaceId: string | null;
  /** `note`: from AgentDesk, such as that a plan was set up. */
  role: 'user' | 'consultant' | 'note';
  content: string;
  status: MessageStatus;
  error: string | null;
  usage: TokenUsage | null;
  plan: CompanyPlan | null;
  planStatus: PlanStatus | null;
  /** What it is doing right now, while it writes. */
  activity: string | null;
  createdAt: string;
}

/** The model behind the consultant, from a general provider. */
export interface ConsultantSettings {
  providerId: string | null;
  model: string;
}

export interface Message {
  id: string;
  conversationId: string;
  authorKind: MessageAuthorKind;
  /** Agent id for agent messages; null for the user and the system. */
  authorId: string | null;
  /** The agent's name when the message was written (kept if the agent is later removed). */
  authorName: string | null;
  content: string;
  status: MessageStatus;
  /** Why the reply failed or was cut short. */
  error: string | null;
  /** The agent run that produced this message. */
  runId: string | null;
  /** Tokens the run used, once it has finished (when the provider reports them). */
  usage: TokenUsage | null;
  /** The change set holding the file changes this reply made, if any. */
  changeSetId: string | null;
  /** Images attached to the message (their bytes are fetched separately). */
  attachments: AttachmentInfo[];
  /** The other department a message came from (or, for system messages, is about). */
  from: { conversationId: string | null; department: string } | null;
  createdAt: string;
}

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export interface AttachmentInfo {
  id: string;
  name: string;
  mime: ImageMime;
  /** Bytes. */
  size: number;
}

/** The older part of a long conversation, summarized for the agents. */
export interface ConversationSummary {
  id: string;
  conversationId: string;
  content: string;
  /** How many messages it covers, earlier summaries included. */
  messageCount: number;
  throughMessageId: string;
  agentName: string | null;
  model: string | null;
  createdAt: string;
}

/**
 * A provider's local model server, as AgentDesk sees it:
 * - `stopped`: not answering, and not started by AgentDesk;
 * - `starting`: AgentDesk ran the start command and is waiting for it to answer;
 * - `running`: answering (started by AgentDesk or not; see `ownedByApp`);
 * - `failed`: the start command exited or did not answer in time (see `error`).
 */
/**
 * Where updating stands:
 * - `unsupported`: this copy can't update itself (see `reason`);
 * - `downloading`: a newer version was found and is downloading;
 * - `ready`: downloaded; installed on quit or with "Restart to update".
 */
export type UpdateState =
  | { kind: 'unsupported'; reason: string }
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'up-to-date'; checkedAt: string }
  | { kind: 'downloading'; version: string; percent: number }
  | { kind: 'ready'; version: string }
  | { kind: 'error'; message: string };

export interface UpdateStatus {
  currentVersion: string;
  /** Whether AgentDesk checks for updates by itself. */
  autoCheck: boolean;
  state: UpdateState;
}

export type LocalServerState = 'stopped' | 'starting' | 'running' | 'failed';

export interface LocalServerStatus {
  providerId: string;
  state: LocalServerState;
  /** Whether AgentDesk started it (and so stops it when quitting). */
  ownedByApp: boolean;
  error: string | null;
}

/** One tool call an agent made while writing a reply. */
export interface ToolStep {
  id: string;
  runId: string;
  /** Which model call (1-based) asked for it. */
  iteration: number;
  name: string;
  /** Short description of the target, e.g. a file path or search text. */
  target: string;
  status: 'running' | 'ok' | 'error';
  /** Error message, or a one-line summary of the result. */
  detail: string | null;
  durationMs: number | null;
  /** What a command printed (run_command steps only). */
  output: string | null;
}

/**
 * What the user decides about a command an agent wants to run:
 * - `run`: run it on the files as they are on disk;
 * - `apply-and-run`: first apply the conversation's unapplied file changes, then run it;
 * - `deny`: don't run it (the agent is told).
 */
export type CommandDecision = 'run' | 'apply-and-run' | 'deny';

/** What an activity log entry is about. */
export type AuditCategory = 'commands' | 'changes' | 'git' | 'workspaces' | 'agents' | 'providers';

/**
 * One entry of the activity log: a notable action, by the user (`user`) or done by AgentDesk on
 * its own (`app`, e.g. applying changes in auto mode). Entries are never changed or removed.
 */
export interface AuditEvent {
  id: number;
  createdAt: string;
  /** The workspace it happened in (kept after the workspace is removed), if any. */
  workspaceId: string | null;
  workspaceName: string | null;
  category: AuditCategory;
  /** Machine-readable kind, e.g. `command.ran`, `changes.applied`. */
  action: string;
  actor: 'user' | 'app';
  summary: string;
  /** Longer text shown under the summary: a command, a list of files. */
  detail: string | null;
}

/** A command an agent asked to run that is waiting for approval or still running. */
export interface LiveCommand {
  id: string;
  runId: string;
  conversationId: string;
  agentName: string;
  command: string;
  /** Folder it runs in, relative to the project root ('' for the root). */
  cwd: string;
  /** Files with unapplied changes in the conversation; the command can't see these unless they are applied first. */
  unappliedFiles: string[];
  state: 'awaiting-approval' | 'running';
  /** The end of what it has printed so far. */
  output: string;
  /** How long it may run before it is stopped. */
  timeoutSeconds: number;
  startedAt: string | null;
  /** It runs without asking because the user allowed this command in the workspace. */
  allowedByRule: boolean;
}

/**
 * A command the user allowed to run without asking, in one workspace and folder. It matches
 * only the exact same command text.
 */
export interface CommandRule {
  id: string;
  workspaceId: string;
  command: string;
  /** Folder, relative to the project root ('' for the root). */
  cwd: string;
  /**
   * What to do with the conversation's unapplied changes: apply them first (true), run without
   * them (false), or ask each time there are some (null).
   */
  applyChanges: boolean | null;
  createdAt: string;
}

/**
 * - `pending`: waiting for the user (or for conflicts to be resolved).
 * - `applied`: written to disk; can be reverted.
 * - `rejected` / `reverted`: discarded / undone.
 */
export type ChangeSetStatus = 'pending' | 'applied' | 'rejected' | 'reverted';
export type FileChangeKind = 'create' | 'modify' | 'delete';

export interface ChangeSet {
  id: string;
  workspaceId: string;
  conversationId: string | null;
  agentName: string | null;
  status: ChangeSetStatus;
  files: { path: string; kind: FileChangeKind }[];
  /** e.g. why an automatic apply did not happen. */
  note: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export interface ChangeSetDetail extends Omit<ChangeSet, 'files'> {
  files: { path: string; kind: FileChangeKind; before: string | null; after: string | null }[];
}

/** A file whose disk content no longer matches what the change set expects. */
export interface Conflict {
  path: string;
  reason: string;
}

export type ApplyResult = { ok: true } | { ok: false; conflicts: Conflict[] };

export type TaskStatus = 'todo' | 'doing' | 'done';

/** Who a task is for: the person using AgentDesk, or an agent. */
export type TaskAssignee = { kind: 'user' } | {
      kind: 'agent';
      agentId: string;
      name: string;
      /** The department it works in: names are unique only within one. */
      conversationId: string | null;
      department: string | null;
    };

/** A task on a workspace's board. Numbers (#1, #2, ...) are per workspace and never reused. */
export interface Task {
  id: string;
  workspaceId: string;
  number: number;
  title: string;
  notes: string;
  status: TaskStatus;
  assignee: TaskAssignee | null;
  /** "you" or "@agent". */
  createdBy: string;
  /** Where it was created, if in a conversation. */
  conversationId: string | null;
  /** When it should be finished. */
  dueAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Pushed from the main process to the renderer. */
export type AppEvent =
  | { type: 'workspace.changed'; workspaceId: string }
  | { type: 'workspace.removed'; workspaceId: string }
  | { type: 'conversation.changed'; workspaceId: string; conversationId: string }
  | { type: 'conversation.removed'; workspaceId: string; conversationId: string }
  | { type: 'message.created'; message: Message }
  /** Sent while a reply streams (with the full text so far) and when it finishes. */
  | { type: 'message.updated'; message: Message }
  | { type: 'run.step'; conversationId: string; step: ToolStep }
  /** A command waits for approval, started, or printed more. */
  | { type: 'command.changed'; command: LiveCommand }
  /** A command was denied, finished or stopped (its step carries the result). */
  | { type: 'command.ended'; conversationId: string; commandId: string }
  | { type: 'change_set.changed'; workspaceId: string; changeSetId: string }
  | { type: 'tasks.changed'; workspaceId: string }
  | { type: 'summary.changed'; conversationId: string }
  | { type: 'local_server.changed'; status: LocalServerStatus }
  | { type: 'update.changed'; status: UpdateStatus }
  | { type: 'providers.changed' }
  | { type: 'agents.changed' }
  | { type: 'audit.added'; event: AuditEvent }
  | { type: 'command_rules.changed'; workspaceId: string }
  | { type: 'workspace_rules.changed'; workspaceId: string }
  /** A reply started or ended in the workspace. */
  | { type: 'activity.changed'; workspaceId: string }
  | { type: 'git.changed'; workspaceId: string }
  /** A message of a chat with the consultant is new or changed. */
  | { type: 'consultant.message'; message: ConsultantMessage }
  /** The consultant's settings changed, or a chat was cleared or moved to its new company. */
  | { type: 'consultant.changed' };

export type GitChange = 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';

/** A file with uncommitted changes, as `git status` reports it. */
export interface GitFile {
  /** Relative to the workspace folder, with `/`. */
  path: string;
  /** A renamed file's old path (relative to the workspace folder, or to the repository when outside it). */
  from: string | null;
  change: GitChange;
  /** Some of its change is staged / not staged. */
  staged: boolean;
  unstaged: boolean;
}

export type GitStatus =
  /** Git isn't installed, or the folder can't be read. */
  | { state: 'unavailable'; reason: string }
  | { state: 'not-repo' }
  | {
      state: 'repo';
      /** Null when no branch is checked out. */
      branch: string | null;
      /** Short hash of the current commit; null before the first commit. */
      head: string | null;
      upstream: string | null;
      /** Commits on the branch that its upstream doesn't have, and the other way round (as of the last fetch). */
      ahead: number;
      behind: number;
      /** Names of the repository's remotes. */
      remotes: string[];
      /** Uncommitted files in the workspace folder (it may be part of a larger repository). */
      files: GitFile[];
      /** More files changed than are listed. */
      truncated: boolean;
    };

/** What a fetch, pull or push did, in a sentence. */
export interface GitSyncResult {
  message: string;
}

export interface GitCommitResult {
  /** Short hash of the new commit. */
  hash: string;
  files: number;
}
