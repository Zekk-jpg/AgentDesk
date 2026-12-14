import Anthropic from '@anthropic-ai/sdk';
import type { TokenUsage } from '../../shared/domain';
import { ProviderError, type ChatProvider, type ChatRequest, type ChatResult, type StopReason } from './types';

/**
 * Output cap per reply. Streaming avoids HTTP timeouts, and 32K is accepted by every current
 * Claude model (and older ones such as Opus 4.1), so a reply is rarely cut short.
 */
const MAX_TOKENS = 32_000;

/**
 * Models that accept server-side refusal fallbacks: if the model's safety systems decline,
 * the API re-runs the request on a suitable fallback model within the same call.
 */
const FALLBACK_MODELS = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

export class AnthropicProvider implements ChatProvider {
  private readonly client: Anthropic;

  constructor(options: { apiKey: string | null; baseUrl: string | null; fetch?: typeof fetch }) {
    if (!options.apiKey) throw new ProviderError('No API key is set for this provider.');
    this.client = new Anthropic({
      apiKey: options.apiKey,
      // Never fall back to credentials from the environment or an `ant` profile.
      authToken: null,
      ...(options.baseUrl && { baseURL: options.baseUrl }),
      ...(options.fetch && { fetch: options.fetch })
    });
  }

  async chat(request: ChatRequest): Promise<ChatResult> {
    const params = {
      model: request.model,
      max_tokens: MAX_TOKENS,
      ...(request.system && { system: request.system }),
      messages: request.messages
    };
    try {
      if (FALLBACK_MODELS.has(request.model)) {
        const stream = this.client.beta.messages.stream(
          { ...params, betas: [FALLBACK_BETA], fallbacks: 'default' },
          { signal: request.signal }
        );
        stream.on('text', (delta) => request.onText(delta));
        const message = await stream.finalMessage();
        return { stopReason: mapStopReason(message.stop_reason), usage: toUsage(message.usage) };
      }
      const stream = this.client.messages.stream(params, { signal: request.signal });
      stream.on('text', (delta) => request.onText(delta));
      const message = await stream.finalMessage();
      return { stopReason: mapStopReason(message.stop_reason), usage: toUsage(message.usage) };
    } catch (error) {
      throw toProviderError(error, request.signal);
    }
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    try {
      const ids: string[] = [];
      for await (const model of this.client.models.list({ limit: 100 }, { signal })) ids.push(model.id);
      return ids;
    } catch (error) {
      throw toProviderError(error, signal);
    }
  }
}

function mapStopReason(reason: string | null): StopReason {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'end';
    case 'max_tokens':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    default:
      return 'other';
  }
}

function toUsage(usage: {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}): TokenUsage {
  return {
    // Cached prompt tokens are still input the model read.
    inputTokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
    outputTokens: usage.output_tokens
  };
}

function toProviderError(error: unknown, signal?: AbortSignal): unknown {
  // Cancellation is not a failure: let the caller see the abort as it is.
  if (signal?.aborted || error instanceof Anthropic.APIUserAbortError) return error;
  if (error instanceof Anthropic.AuthenticationError) return new ProviderError('The API key was rejected. Check it in Settings.');
  if (error instanceof Anthropic.PermissionDeniedError) return new ProviderError(`Permission denied: ${error.message}`);
  if (error instanceof Anthropic.NotFoundError) return new ProviderError(`Not found (is the model name right?): ${error.message}`);
  if (error instanceof Anthropic.RateLimitError) return new ProviderError('Rate limited by Anthropic. Try again in a moment.');
  if (error instanceof Anthropic.APIConnectionError) return new ProviderError(`Could not reach Anthropic: ${error.message}`);
  if (error instanceof Anthropic.APIError) return new ProviderError(`Anthropic API error ${error.status ?? ''}: ${error.message}`.trim());
  return error;
}
