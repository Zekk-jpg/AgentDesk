import Anthropic from '@anthropic-ai/sdk';
import type { TokenUsage } from '../../shared/domain';
import {
  ProviderError,
  type ChatMessage,
  type ChatProvider,
  type ChatRequest,
  type ChatResult,
  type StopReason,
  type ToolCall
} from './types';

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

/**
 * How often a turn is re-sent when the stream breaks without an API error (a dropped
 * connection, or a streamed tool input that could not be parsed).
 */
const MAX_STREAM_RETRIES = 2;

/** The parts of a finished message this adapter reads (same shape on the beta endpoint). */
interface FinalMessage {
  content: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>;
  stop_reason: string | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
  };
}

interface StreamLike {
  on(event: 'text', listener: (delta: string) => void): unknown;
  finalMessage(): Promise<FinalMessage>;
}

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
      messages: toAnthropicMessages(request.messages),
      ...(request.tools?.length && {
        tools: request.tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
          // Large inputs (whole files) stream as they are generated instead of arriving in one
          // burst; the server then no longer validates them, so the caller validates each one.
          eager_input_streaming: true
        })),
        ...(request.toolChoice === 'none' && { tool_choice: { type: 'none' as const } })
      })
    };

    for (let attempt = 0; ; attempt++) {
      try {
        let stream: StreamLike;
        if (FALLBACK_MODELS.has(request.model)) {
          stream = this.client.beta.messages.stream(
            { ...(params as Anthropic.Beta.MessageCreateParamsStreaming), betas: [FALLBACK_BETA], fallbacks: 'default' },
            { signal: request.signal }
          ) as unknown as StreamLike;
        } else {
          stream = this.client.messages.stream(params as Anthropic.MessageCreateParamsStreaming, {
            signal: request.signal
          }) as unknown as StreamLike;
        }
        stream.on('text', (delta) => request.onText(delta));
        const message = await stream.finalMessage();
        return toResult(message);
      } catch (error) {
        const retryable =
          !request.signal.aborted && !(error instanceof Anthropic.APIError) && attempt < MAX_STREAM_RETRIES;
        if (!retryable) throw toProviderError(error, request.signal);
        request.onRetry?.();
      }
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

function toAnthropicMessages(messages: ChatMessage[]): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      if (!m.images?.length) {
        out.push({ role: 'user', content: m.content });
        continue;
      }
      const content: Anthropic.ContentBlockParam[] = m.images.map((image) => ({
        type: 'image',
        source: { type: 'base64', media_type: image.mime, data: image.data }
      }));
      if (m.content) content.push({ type: 'text', text: m.content });
      out.push({ role: 'user', content });
    } else if (m.role === 'assistant') {
      // Send our own earlier response back unchanged (thinking blocks included): the API
      // checks that history it produced has not been edited.
      if (Array.isArray(m.providerData)) {
        out.push({ role: 'assistant', content: m.providerData as Anthropic.ContentBlockParam[] });
        continue;
      }
      const content: Anthropic.ContentBlockParam[] = [];
      if (m.content) content.push({ type: 'text', text: m.content });
      for (const call of m.toolCalls ?? []) {
        content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input ?? {} });
      }
      out.push({ role: 'assistant', content: content.length ? content : '(no reply)' });
    } else {
      // All results for one assistant turn go back in a single user message.
      const content: Anthropic.ContentBlockParam[] = m.results.map((r) => ({
        type: 'tool_result',
        tool_use_id: r.callId,
        content: r.content || '(empty)',
        ...(r.isError && { is_error: true })
      }));
      if (m.note) content.push({ type: 'text', text: m.note });
      out.push({ role: 'user', content });
    }
  }
  return out;
}

function toResult(message: FinalMessage): ChatResult {
  const text = message.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('');
  const toolCalls: ToolCall[] = message.content
    .filter((b) => b.type === 'tool_use')
    .map((b) => ({ id: b.id ?? '', name: b.name ?? '', input: b.input }));
  return {
    stopReason: mapStopReason(message.stop_reason),
    text,
    toolCalls,
    usage: toUsage(message.usage),
    providerData: message.content
  };
}

function mapStopReason(reason: string | null): StopReason {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'end';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    default:
      return 'other';
  }
}

function toUsage(usage: FinalMessage['usage']): TokenUsage {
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
  if (error instanceof Error) return new ProviderError(`The reply could not be read: ${error.message}`);
  return error;
}
