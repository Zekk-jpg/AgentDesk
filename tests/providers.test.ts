import { describe, expect, it } from 'vitest';
import { createProvider, ProviderError, type ChatRequest } from '../src/main/providers';

interface Captured {
  url: string;
  headers: Headers;
  body: Record<string, unknown> | null;
}

/** A fetch that records each request and answers with `respond(url)`. */
function fakeFetch(respond: (url: string) => Response) {
  const calls: Captured[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({
      url,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null
    });
    return respond(url);
  }) as typeof fetch;
  return { fetchFn, calls };
}

const sse = (body: string) => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

function request(model: string, onText: (t: string) => void = () => {}): ChatRequest {
  return {
    model,
    system: 'Be brief.',
    messages: [{ role: 'user', content: 'Hi' }],
    signal: new AbortController().signal,
    onText
  };
}

function anthropicStream(model: string, stopReason: string): string {
  const events: object[] = [
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 3 }
      }
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' world' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 7 } },
    { type: 'message_stop' }
  ];
  return events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

const sseEvents = (events: object[]) =>
  events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join('');

/** A reply that says a little, then calls read_file with input streamed in two pieces. */
function anthropicToolStream(model: string): string {
  return sseEvents([
    {
      type: 'message_start',
      message: { id: 'msg_2', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 30, output_tokens: 1 } }
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Let me look.' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path": "src/' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'app.ts"}' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } },
    { type: 'message_stop' }
  ]);
}

const readFileTool = {
  name: 'read_file',
  description: 'Read a file.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
};

describe('Anthropic adapter', () => {
  it('sends tools and returns the tool calls with the raw content to replay', async () => {
    const { fetchFn, calls } = fakeFetch(() => sse(anthropicToolStream('claude-haiku-4-5')));
    const provider = createProvider({ kind: 'anthropic', baseUrl: null, apiKey: 'k', fetch: fetchFn });
    const result = await provider.chat({ ...request('claude-haiku-4-5'), tools: [readFileTool], toolChoice: 'auto' });

    expect(result).toMatchObject({
      stopReason: 'tool_use',
      text: 'Let me look.',
      toolCalls: [{ id: 'toolu_1', name: 'read_file', input: { path: 'src/app.ts' } }]
    });
    expect(calls[0]!.body).toMatchObject({
      tools: [{ name: 'read_file', description: 'Read a file.', input_schema: readFileTool.inputSchema, eager_input_streaming: true }]
    });
    // 'auto' is the API default; it is not sent (some models reject forced choices anyway).
    expect(calls[0]!.body).not.toHaveProperty('tool_choice');

    // The next request replays the assistant turn unchanged and answers with tool_result blocks.
    await provider.chat({
      ...request('claude-haiku-4-5'),
      tools: [readFileTool],
      toolChoice: 'none',
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: result.text, toolCalls: result.toolCalls, providerData: result.providerData },
        { role: 'tool', results: [{ callId: 'toolu_1', content: 'No such file', isError: true }], note: 'Wrap up now.' }
      ]
    });
    expect(calls[1]!.body).toMatchObject({
      tool_choice: { type: 'none' },
      messages: [
        { role: 'user', content: 'Hi' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Let me look.' },
            { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'src/app.ts' } }
          ]
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: 'No such file', is_error: true },
            { type: 'text', text: 'Wrap up now.' }
          ]
        }
      ]
    });
  });

  it('streams text and reports usage', async () => {
    const { fetchFn, calls } = fakeFetch(() => sse(anthropicStream('claude-haiku-4-5', 'end_turn')));
    const provider = createProvider({ kind: 'anthropic', baseUrl: null, apiKey: 'sk-ant-test', fetch: fetchFn });
    const chunks: string[] = [];
    const result = await provider.chat(request('claude-haiku-4-5', (t) => chunks.push(t)));

    expect(chunks.join('')).toBe('Hello world');
    expect(result).toMatchObject({ stopReason: 'end', toolCalls: [], usage: { inputTokens: 15, outputTokens: 7 } });
    const [call] = calls;
    expect(call!.url).toBe('https://api.anthropic.com/v1/messages');
    // SDK 1.x (API version 2026-10-21) sends the API key as a bearer token.
    expect(call!.headers.get('authorization')).toBe('Bearer sk-ant-test');
    expect(call!.headers.get('anthropic-version')).toBeTruthy();
    expect(call!.body).toMatchObject({
      model: 'claude-haiku-4-5',
      max_tokens: 32000,
      stream: true,
      system: 'Be brief.',
      messages: [{ role: 'user', content: 'Hi' }]
    });
    // Older models get no fallback settings.
    expect(call!.body).not.toHaveProperty('fallbacks');
  });

  it('sends images before the text of a user turn', async () => {
    const { fetchFn, calls } = fakeFetch(() => sse(anthropicStream('claude-haiku-4-5', 'end_turn')));
    const provider = createProvider({ kind: 'anthropic', baseUrl: null, apiKey: 'sk-ant-test', fetch: fetchFn });
    await provider.chat({ ...request('claude-haiku-4-5'), messages: [{ role: 'user', content: 'What is this?', images: [{ mime: 'image/png', data: 'AAAA' }] }] });
    expect(calls[0]!.body!.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          { type: 'text', text: 'What is this?' }
        ]
      }
    ]);
  });

  it('asks for server-side refusal fallbacks on models that support them', async () => {
    const { fetchFn, calls } = fakeFetch(() => sse(anthropicStream('claude-opus-5-5', 'refusal')));
    const provider = createProvider({ kind: 'anthropic', baseUrl: null, apiKey: 'k', fetch: fetchFn });
    const result = await provider.chat(request('claude-opus-5-5'));

    expect(result.stopReason).toBe('refusal');
    expect(calls[0]!.url).toContain('/v1/messages');
    expect(calls[0]!.headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    expect(calls[0]!.body).toMatchObject({ model: 'claude-opus-5-5', fallbacks: 'default' });
  });

  it('turns a rejected key into a readable error', async () => {
    const { fetchFn } = fakeFetch(() =>
      json(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })
    );
    const provider = createProvider({ kind: 'anthropic', baseUrl: null, apiKey: 'bad', fetch: fetchFn });
    await expect(provider.chat(request('claude-opus-5-5'))).rejects.toThrow(ProviderError);
    await expect(provider.chat(request('claude-opus-5-5'))).rejects.toThrow(/API key was rejected/);
  });

  it('refuses to start without a key instead of using one from the environment', () => {
    expect(() => createProvider({ kind: 'anthropic', baseUrl: null, apiKey: null })).toThrow('No API key is set');
  });

  it('lists models', async () => {
    const { fetchFn, calls } = fakeFetch(() =>
      json(200, {
        data: [
          { id: 'claude-opus-5-5', type: 'model', display_name: 'Claude Opus 5.5', created_at: '2026-01-01T00:00:00Z' },
          { id: 'claude-haiku-5-5', type: 'model', display_name: 'Claude Haiku 5.5', created_at: '2026-01-01T00:00:00Z' }
        ],
        has_more: false,
        first_id: 'claude-opus-5-5',
        last_id: 'claude-haiku-5-5'
      })
    );
    const provider = createProvider({ kind: 'anthropic', baseUrl: null, apiKey: 'k', fetch: fetchFn });
    expect(await provider.listModels()).toEqual(['claude-opus-5-5', 'claude-haiku-5-5']);
    expect(calls[0]!.url).toContain('/v1/models');
  });
});

describe('OpenAI-compatible adapter', () => {
  const chunk = (delta: object, finish: string | null = null) => ({
    id: 'c1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'llama3',
    choices: [{ index: 0, delta, finish_reason: finish }]
  });
  const stream = [
    chunk({ role: 'assistant', content: '' }),
    chunk({ content: 'Hi' }),
    chunk({ content: ' there' }),
    chunk({}, 'stop'),
    { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'llama3', choices: [], usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 } }
  ]
    .map((c) => `data: ${JSON.stringify(c)}\n\n`)
    .join('') + 'data: [DONE]\n\n';

  it('streams from a local server without a key, sending the system prompt first', async () => {
    const { fetchFn, calls } = fakeFetch(() => sse(stream));
    const provider = createProvider({ kind: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', apiKey: null, fetch: fetchFn });
    const chunks: string[] = [];
    const result = await provider.chat(request('llama3', (t) => chunks.push(t)));

    expect(chunks.join('')).toBe('Hi there');
    expect(result).toMatchObject({ stopReason: 'end', text: 'Hi there', toolCalls: [], usage: { inputTokens: 20, outputTokens: 3 } });
    expect(calls[0]!.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(calls[0]!.body).toMatchObject({
      model: 'llama3',
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Hi' }
      ]
    });
  });

  it('sends images as data URLs', async () => {
    const { fetchFn, calls } = fakeFetch(() => sse(stream));
    const provider = createProvider({ kind: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', apiKey: null, fetch: fetchFn });
    await provider.chat({ ...request('llava'), messages: [{ role: 'user', content: '', images: [{ mime: 'image/jpeg', data: 'BBBB' }] }] });
    expect((calls[0]!.body!.messages as unknown[])[1]).toEqual({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBBB' } }]
    });
  });

  it('reports an aborted stream as aborted, not as a finished reply', async () => {
    const controller = new AbortController();
    const { fetchFn } = fakeFetch(() => sse(stream));
    const provider = createProvider({ kind: 'openai-compatible', baseUrl: 'http://localhost:1/v1', apiKey: null, fetch: fetchFn });
    const run = provider.chat({ ...request('llama3', () => controller.abort()), signal: controller.signal });
    await expect(run).rejects.toThrow();
  });

  it('replays a call that was cut off at the output limit without its broken arguments', async () => {
    const cut =
      [
        chunk({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] }),
        chunk({ tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'read_file', arguments: '{"path":"b' } }] }),
        chunk({}, 'length')
      ]
        .map((c) => `data: ${JSON.stringify(c)}\n\n`)
        .join('') + 'data: [DONE]\n\n';
    const { fetchFn } = fakeFetch(() => sse(cut));
    const provider = createProvider({ kind: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', apiKey: null, fetch: fetchFn });
    const result = await provider.chat({ ...request('llama3'), tools: [readFileTool] });
    expect(result.stopReason).toBe('max_tokens');
    expect(result.providerData).toMatchObject([{ id: 'call_a', function: { arguments: '{"path":"a"}' } }, { id: 'call_b', function: { arguments: '{}' } }]);
  });

  it('collects streamed tool calls and sends tool results back as tool messages', async () => {
    const toolStream =
      [
        chunk({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] }),
        chunk({ tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'list_files', arguments: 'not json' } }] }),
        chunk({}, 'tool_calls')
      ]
        .map((c) => `data: ${JSON.stringify(c)}\n\n`)
        .join('') + 'data: [DONE]\n\n';
    const { fetchFn, calls } = fakeFetch(() => sse(toolStream));
    const provider = createProvider({ kind: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', apiKey: null, fetch: fetchFn });
    const result = await provider.chat({ ...request('llama3'), tools: [readFileTool] });

    expect(result.stopReason).toBe('tool_use');
    expect(result.toolCalls).toEqual([
      { id: 'call_a', name: 'read_file', input: { path: 'README.md' } },
      // Broken JSON is passed on so validation can tell the model.
      { id: 'call_b', name: 'list_files', input: { __invalid_json: 'not json' } }
    ]);
    expect(calls[0]!.body).toMatchObject({
      tools: [{ type: 'function', function: { name: 'read_file', description: 'Read a file.', parameters: readFileTool.inputSchema } }]
    });

    await provider.chat({
      ...request('llama3'),
      tools: [readFileTool],
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: '', toolCalls: result.toolCalls, providerData: result.providerData },
        {
          role: 'tool',
          results: [
            { callId: 'call_a', content: '# Readme', isError: false },
            { callId: 'call_b', content: 'Invalid input', isError: true }
          ],
          note: 'Wrap up now.'
        }
      ]
    });
    expect(calls[1]!.body).toMatchObject({
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Hi' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } },
            { id: 'call_b', type: 'function', function: { name: 'list_files', arguments: 'not json' } }
          ]
        },
        { role: 'tool', tool_call_id: 'call_a', content: '# Readme' },
        { role: 'tool', tool_call_id: 'call_b', content: 'Error: Invalid input\n\nWrap up now.' }
      ]
    });
  });

  it('sends the key as a bearer token to OpenAI', async () => {
    const { fetchFn, calls } = fakeFetch(() => sse(stream));
    const provider = createProvider({ kind: 'openai', baseUrl: null, apiKey: 'sk-test', fetch: fetchFn });
    await provider.chat(request('gpt-test'));
    expect(calls[0]!.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer sk-test');
  });

  it('reads prices, scores and tool support from a model list that has them', async () => {
    const data = [
      { id: 'b/plain', object: 'model' },
      { id: 'a/full', pricing: { prompt: '0.0000003', completion: '0.0000012' }, benchmarks: { artificial_analysis: { intelligence_index: 44, legal_index: null }, design_arena: [{ arena: 'models', category: 'website', elo: 1300 }] }, context_length: 1000, architecture: { input_modalities: ['text', 'image'] }, supported_parameters: ['tools'], expiration_date: null },
      { id: 'c/router', pricing: { prompt: '-1', completion: '-1' }, benchmarks: null, supported_parameters: [], expiration_date: '2027-01-10' }
    ];
    const { fetchFn } = fakeFetch(() => new Response(JSON.stringify({ object: 'list', data }), { headers: { 'content-type': 'application/json' } }));
    const provider = createProvider({ kind: 'openai-compatible', baseUrl: 'http://localhost:1/v1', apiKey: 'k', fetch: fetchFn });
    const none = { price: null, scores: {}, tools: null, images: null, context: null, ends: null, weights: null };
    expect(await provider.describeModels!()).toEqual([
      { ...none, id: 'a/full', price: { input: 0.3, output: 1.2 }, scores: { general: 44, web: 1300 }, tools: true, images: true, context: 1000 },
      { ...none, id: 'b/plain' },
      { ...none, id: 'c/router', tools: false, ends: '2027-01-10' }
    ]);
    expect(await provider.listModels()).toEqual(['a/full', 'b/plain', 'c/router']);
  });

  it('needs a key for OpenAI and a base URL for other servers', () => {
    expect(() => createProvider({ kind: 'openai', baseUrl: null, apiKey: null })).toThrow('No API key is set');
    expect(() => createProvider({ kind: 'openai-compatible', baseUrl: null, apiKey: 'k' })).toThrow('needs a base URL');
  });

  it('reports an unreachable server clearly', async () => {
    const provider = createProvider({
      kind: 'openai-compatible',
      baseUrl: 'http://localhost:9/v1',
      apiKey: null,
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch
    });
    await expect(provider.listModels()).rejects.toThrow(/Could not reach localhost:9/);
  }, 20_000);
});
