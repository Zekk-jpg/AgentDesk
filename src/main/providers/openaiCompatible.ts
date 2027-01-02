import OpenAI from 'openai';
import { readModelInfo, type ModelInfo } from './modelInfo';
import {
  ProviderError,
  type ChatMessage,
  type ChatProvider,
  type ChatRequest,
  type ChatResult,
  type StopReason,
  type ToolCall
} from './types';

export const OPENAI_BASE_URL = 'https://api.openai.com/v1';

type Param = OpenAI.Chat.Completions.ChatCompletionMessageParam;

/** A tool call as streamed: arguments arrive as JSON text in pieces. */
interface PartialCall {
  id: string;
  name: string;
  arguments: string;
}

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
            ...toOpenAIMessages(request.messages)
          ],
          ...(request.tools?.length && {
            tools: request.tools.map((t) => ({
              type: 'function' as const,
              function: { name: t.name, description: t.description, parameters: t.inputSchema }
            })),
            ...(request.toolChoice === 'none' && { tool_choice: 'none' as const })
          }),
          stream: true,
          stream_options: { include_usage: true }
        },
        { signal: request.signal }
      );
      let text = '';
      let finish: string | null = null;
      let usage: ChatResult['usage'] = null;
      const calls: PartialCall[] = [];
      for await (const chunk of stream) {
        const choice = chunk.choices[0];
        const delta = choice?.delta;
        if (delta?.content) {
          text += delta.content;
          request.onText(delta.content);
        }
        for (const part of delta?.tool_calls ?? []) {
          const call = (calls[part.index] ??= { id: '', name: '', arguments: '' });
          if (part.id) call.id = part.id;
          if (part.function?.name) call.name += part.function.name;
          if (part.function?.arguments) call.arguments += part.function.arguments;
        }
        if (choice?.finish_reason) finish = choice.finish_reason;
        if (chunk.usage) usage = { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens };
      }
      // The stream ends without an error when aborted; don't report that as a finished reply.
      request.signal.throwIfAborted();
      const finished = calls.filter(Boolean);
      const toolCalls: ToolCall[] = finished.map((c, i) => ({
        id: c.id || `call_${i}`,
        name: c.name,
        input: parseArguments(c.arguments)
      }));
      return {
        stopReason: toolCalls.length && finish !== 'length' ? 'tool_use' : mapFinishReason(finish),
        text,
        toolCalls,
        usage,
        // Sent back as-is so the server sees exactly the calls it made; but servers refuse
        // arguments that were cut off at the output limit.
        providerData: finished.length
          ? finished.map((c, i) => ({ id: c.id || `call_${i}`, type: 'function', function: { name: c.name, arguments: (finish === 'length' && !isJson(c.arguments) ? '' : c.arguments) || '{}' } }))
          : undefined
      };
    } catch (error) {
      throw this.toProviderError(error, request.signal);
    }
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    return (await this.describeModels(signal)).map((m) => m.id);
  }

  async describeModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    try {
      const models: ModelInfo[] = [];
      for await (const model of this.client.models.list({ signal })) models.push(readModelInfo(model));
      return models.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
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

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Arguments that aren't valid JSON are passed on as-is, so validation can report them. */
function parseArguments(text: string): unknown {
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { __invalid_json: text };
  }
}

function toOpenAIMessages(messages: ChatMessage[]): Param[] {
  const out: Param[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      if (!m.images?.length) {
        out.push({ role: 'user', content: m.content });
        continue;
      }
      out.push({
        role: 'user',
        content: [
          ...m.images.map((image) => ({ type: 'image_url' as const, image_url: { url: `data:${image.mime};base64,${image.data}` } })),
          ...(m.content ? [{ type: 'text' as const, text: m.content }] : [])
        ]
      });
    } else if (m.role === 'assistant') {
      const toolCalls =
        (m.providerData as OpenAI.Chat.Completions.ChatCompletionMessageToolCall[] | undefined) ??
        m.toolCalls?.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) } }));
      out.push({
        role: 'assistant',
        content: m.content || (toolCalls?.length ? null : '(no reply)'),
        ...(toolCalls?.length && { tool_calls: toolCalls })
      });
    } else {
      // A note goes into the last result: some servers reject a user message right after tool messages.
      m.results.forEach((r, i) => {
        const text = r.isError ? `Error: ${r.content}` : r.content;
        const note = m.note && i === m.results.length - 1 ? `\n\n${m.note}` : '';
        out.push({ role: 'tool', tool_call_id: r.callId, content: text + note });
      });
    }
  }
  return out;
}

function mapFinishReason(reason: string | null): StopReason {
  switch (reason) {
    case 'stop':
      return 'end';
    case 'tool_calls':
      return 'tool_use';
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
