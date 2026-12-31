import type { ModelInfo } from './modelInfo';
import type { ImageMime, ProviderKind, TokenUsage } from '../../shared/domain';

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema of the input object. */
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  /** Parsed input; validated by the caller before the tool runs. */
  input: unknown;
}

export interface ToolResult {
  callId: string;
  content: string;
  isError: boolean;
}

/** An image sent to the model with a user turn. */
export interface ChatImage {
  mime: ImageMime;
  /** Base64, without a data: prefix. */
  data: string;
}

/**
 * A provider-neutral transcript. Within one run it is append-only: assistant turns carry the
 * provider's own data (`providerData`) so adapters can send them back exactly as received,
 * which some APIs require (e.g. Anthropic's thinking blocks).
 */
export type ChatMessage =
  /** Images go before the text, which is where vision models expect them. */
  | { role: 'user'; content: string; images?: ChatImage[] }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[]; providerData?: unknown }
  /** Results for the previous assistant turn's tool calls, plus an optional note to the model. */
  | { role: 'tool'; results: ToolResult[]; note?: string };

export interface ChatRequest {
  model: string;
  system: string;
  /** Starts with a user message; user turns may repeat (adapters merge as needed). */
  messages: ChatMessage[];
  tools?: ToolSpec[];
  /** 'none': the model may not call tools this turn (used to make it wrap up). */
  toolChoice?: 'auto' | 'none';
  signal: AbortSignal;
  /** Called with each piece of text as it streams in. */
  onText(delta: string): void;
  /** The adapter is retrying this turn: text streamed so far for it should be discarded. */
  onRetry?(): void;
}

/**
 * - `end`: the model finished.
 * - `tool_use`: the model wants tools run.
 * - `max_tokens`: cut off at the output limit.
 * - `refusal`: declined by the provider's safety systems.
 */
export type StopReason = 'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';

export interface ChatResult {
  stopReason: StopReason;
  /** The turn's text (also streamed through onText). */
  text: string;
  toolCalls: ToolCall[];
  usage: TokenUsage | null;
  /** Opaque; goes back unchanged in the assistant message of the next request. */
  providerData?: unknown;
}

export interface ChatProvider {
  chat(request: ChatRequest): Promise<ChatResult>;
  /** Model ids the provider offers; also serves as a connection test. */
  listModels(signal?: AbortSignal): Promise<string[]>;
  /** The same models with prices and test scores, where the provider gives them. */
  describeModels?(signal?: AbortSignal): Promise<ModelInfo[]>;
}

export interface ProviderConfig {
  kind: ProviderKind;
  baseUrl: string | null;
  apiKey: string | null;
  /** For tests: replaces the global fetch. */
  fetch?: typeof fetch;
}

/** A failure with a message fit to show the user (bad key, rate limit, unreachable server, ...). */
export class ProviderError extends Error {}
