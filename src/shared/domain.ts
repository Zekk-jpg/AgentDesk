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

/**
 * - `anthropic`: Anthropic's Messages API.
 * - `openai`: OpenAI's API.
 * - `openai-compatible`: any server speaking OpenAI's chat API (OpenRouter, vLLM, Ollama,
 *   LM Studio, ...); needs a base URL.
 */
export type ProviderKind = 'anthropic' | 'openai' | 'openai-compatible';

export interface Provider {
  id: string;
  kind: ProviderKind;
  name: string;
  /** Null means the kind's default endpoint. */
  baseUrl: string | null;
  /** Whether an API key is stored. The key itself never leaves the main process. */
  hasApiKey: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Agent {
  id: string;
  /** Unique handle used in @mentions: letters, digits, '-' and '_'. */
  name: string;
  description: string;
  systemPrompt: string;
  /** Null when its provider was removed; the agent can't answer until it gets a new one. */
  providerId: string | null;
  model: string;
  createdAt: string;
  updatedAt: string;
}

export type MessageAuthorKind = 'user' | 'agent' | 'system';
export type MessageStatus = 'streaming' | 'complete' | 'error' | 'cancelled';

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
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
  createdAt: string;
}

/** Pushed from the main process to the renderer. */
export type AppEvent =
  | { type: 'workspace.changed'; workspaceId: string }
  | { type: 'workspace.removed'; workspaceId: string }
  | { type: 'conversation.changed'; workspaceId: string; conversationId: string }
  | { type: 'conversation.removed'; workspaceId: string; conversationId: string }
  | { type: 'conversation.agents.changed'; conversationId: string }
  | { type: 'message.created'; message: Message }
  /** Sent while a reply streams (with the full text so far) and when it finishes. */
  | { type: 'message.updated'; message: Message }
  | { type: 'providers.changed' }
  | { type: 'agents.changed' };
