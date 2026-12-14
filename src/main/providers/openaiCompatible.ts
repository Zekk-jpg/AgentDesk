import OpenAI from 'openai';
import { ProviderError, type ChatProvider, type ChatRequest, type ChatResult, type StopReason } from './types';

export const OPENAI_BASE_URL = 'https://api.openai.com/v1';

/**
 * OpenAI's chat completions API, which OpenAI, OpenRouter, vLLM, Ollama, LM Studio and many
 * other servers speak.
 */
export class OpenAICompatibleProvider implements ChatProvider {
  private readonly client: OpenAI;
  private readonly label: string;

  constructor(options: { apiKey: string | null; baseUrl: string | null; requireKey: boolean; fetch?: typeof fetch }) {
    if (options.requireKey && !options.apiKey) throw new ProviderError('No API key is set for this provider.');
    const baseURL = options.baseUrl ?? OPENAI_BASE_URL;
    this.label = new URL(baseURL).host;
    this.client = new OpenAI({
      // Local servers usually need no key, but the client insists on one.
      apiKey: options.apiKey || 'not-needed',
      baseURL,
      ...(options.fetch && { fetch: options.fetch })
    });
  }

  async chat(request: ChatRequest): Promise<ChatResult> {
    try {
      const stream = await this.client.chat.completions.create(
        {
          model: request.model,
          messages: [
            ...(request.system ? [{ role: 'system' as const, content: request.system }] : []),
            ...request.messages
          ],
          stream: true,
          stream_options: { include_usage: true }
        },
        { signal: request.signal }
      );
      let finish: string | null = null;
      let usage: ChatResult['usage'] = null;
      for await (const chunk of stream) {
        const choice = chunk.choices[0];
        const text = choice?.delta?.content;
        if (text) request.onText(text);
        if (choice?.finish_reason) finish = choice.finish_reason;
        if (chunk.usage) usage = { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens };
      }
      // The stream ends without an error when aborted; don't report that as a finished reply.
      request.signal.throwIfAborted();
      return { stopReason: mapFinishReason(finish), usage };
    } catch (error) {
      throw this.toProviderError(error, request.signal);
    }
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    try {
      const ids: string[] = [];
      for await (const model of this.client.models.list({ signal })) ids.push(model.id);
      return ids.sort();
    } catch (error) {
      throw this.toProviderError(error, signal);
    }
  }

  private toProviderError(error: unknown, signal?: AbortSignal): unknown {
    if (signal?.aborted || error instanceof OpenAI.APIUserAbortError) return error;
    const where = this.label;
    if (error instanceof OpenAI.AuthenticationError) return new ProviderError(`The API key was rejected by ${where}. Check it in Settings.`);
    if (error instanceof OpenAI.NotFoundError) return new ProviderError(`Not found on ${where} (is the model name right?): ${error.message}`);
    if (error instanceof OpenAI.RateLimitError) return new ProviderError(`Rate limited by ${where}. Try again in a moment.`);
    if (error instanceof OpenAI.APIConnectionError) return new ProviderError(`Could not reach ${where}. Is the server running?`);
    if (error instanceof OpenAI.APIError) return new ProviderError(`${where} error ${error.status ?? ''}: ${error.message}`.trim());
    return error;
  }
}

function mapFinishReason(reason: string | null): StopReason {
  switch (reason) {
    case 'stop':
      return 'end';
    case 'length':
      return 'max_tokens';
    case 'content_filter':
      return 'refusal';
    case null:
      // Some local servers never send a finish reason.
      return 'end';
    default:
      return 'other';
  }
}
