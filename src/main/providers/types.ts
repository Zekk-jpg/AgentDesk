import type { ProviderKind, TokenUsage } from '../../shared/domain';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  model: string;
  system: string;
  /** Starts with a user message; roles may repeat (adapters merge as needed). */
  messages: ChatMessage[];
  signal: AbortSignal;
  /** Called with each piece of text as it streams in. */
  onText(delta: string): void;
}

/**
 * - `end`: the model finished.
 * - `max_tokens`: cut off at the output limit.
 * - `refusal`: declined by the provider's safety systems.
 */
export type StopReason = 'end' | 'max_tokens' | 'refusal' | 'other';

export interface ChatResult {
  stopReason: StopReason;
  usage: TokenUsage | null;
}

export interface ChatProvider {
  chat(request: ChatRequest): Promise<ChatResult>;
  /** Model ids the provider offers; also serves as a connection test. */
  listModels(signal?: AbortSignal): Promise<string[]>;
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
