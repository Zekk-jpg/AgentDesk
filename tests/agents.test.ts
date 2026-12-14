import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, Message } from '../src/shared/domain';
import { migrate } from '../src/main/db/migrations';
import { openSqlite, type Db } from '../src/main/db/sqlite';
import { createProvider, ProviderError, type ChatProvider, type ChatRequest, type ChatResult } from '../src/main/providers';
import { AgentRunner } from '../src/main/services/agentRunner';
import { AgentService, parseMentions } from '../src/main/services/agentService';
import { AppServices, UserError } from '../src/main/services/appServices';
import { RecordingEventSink } from '../src/main/services/events';
import { ProviderService, providerSecretId, type SecretAccess } from '../src/main/services/providerService';

class MemorySecrets implements SecretAccess {
  readonly values = new Map<string, string>();
  async get(id: string) {
    return this.values.get(id) ?? null;
  }
  async set(id: string, value: string) {
    this.values.set(id, value);
  }
  async has(id: string) {
    return this.values.has(id);
  }
  async delete(id: string) {
    this.values.delete(id);
  }
}

type Script = (request: ChatRequest, call: number) => Promise<ChatResult>;

/** Answers with whatever the test's script does, recording every request. */
class FakeProvider implements ChatProvider {
  readonly requests: ChatRequest[] = [];
  constructor(public script: Script) {}
  chat(request: ChatRequest) {
    this.requests.push(request);
    return this.script(request, this.requests.length);
  }
  async listModels() {
    return ['fake-small', 'fake-large'];
  }
}

const reply =
  (...chunks: string[]): Script =>
  async (request) => {
    for (const chunk of chunks) request.onText(chunk);
    return { stopReason: 'end', usage: { inputTokens: 10, outputTokens: chunks.length } };
  };

/** Streams `first`, then waits until the run is cancelled. */
const hangAfter =
  (first: string): Script =>
  (request) => {
    request.onText(first);
    return new Promise((_resolve, reject) => {
      if (request.signal.aborted) reject(new Error('aborted'));
      request.signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
  };

let db: Db;
let tmp: string;
let events: RecordingEventSink;
let secrets: MemorySecrets;
let fake: FakeProvider;
let providers: ProviderService;
let agentService: AgentService;
let runner: AgentRunner;
let app: AppServices;
let conversationId: string;

beforeEach(async () => {
  db = openSqlite(':memory:');
  migrate(db);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-agents-'));
  events = new RecordingEventSink();
  secrets = new MemorySecrets();
  fake = new FakeProvider(reply('Hello', ' there'));
  providers = new ProviderService(db, secrets, events, () => fake);
  agentService = new AgentService(db, events);
  runner = new AgentRunner(db, events, providers, { flushIntervalMs: 1 });
  app = new AppServices(db, events, {
    afterUserMessage: (m) => runner.handleUserMessage(m),
    beforeConversationsRemoved: (ids) => runner.cancelConversations(ids)
  });
  const workspace = app.addWorkspace(tmp);
  conversationId = app.conversations.listByWorkspace(workspace.id)[0]!.id;
});

afterEach(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function makeAgent(name: string, extra: Partial<Agent> = {}): Promise<Agent> {
  const provider = (await providers.list())[0] ?? (await providers.create({ kind: 'anthropic', name: 'Test', apiKey: 'k' }));
  return agentService.create({ name, description: '', systemPrompt: '', providerId: provider.id, model: 'fake-small', ...extra });
}

function agentMessages(): Message[] {
  return app.listMessages(conversationId).messages.filter((m) => m.authorKind === 'agent');
}

async function say(text: string): Promise<Message> {
  const message = app.sendUserMessage(conversationId, text);
  await runner.idle();
  return message;
}

describe('parseMentions', () => {
  it('finds @names once each, ignoring e-mail addresses', () => {
    expect(parseMentions('@coder and @Reviewer, then @coder again; mail me at a@b.com')).toEqual(['coder', 'Reviewer']);
    expect(parseMentions('(@ops) @qa-team. @x_')).toEqual(['ops', 'qa-team', 'x']);
    expect(parseMentions('no mentions @ all')).toEqual([]);
  });
});

describe('agent replies', () => {
  it('lets the only agent in a conversation answer, streaming into one message', async () => {
    const coder = await makeAgent('coder', { systemPrompt: 'Be brief.' });
    agentService.addMember(conversationId, coder.id);
    await say('Hi');

    const [message] = agentMessages();
    expect(message).toMatchObject({
      authorId: coder.id,
      authorName: 'coder',
      content: 'Hello there',
      status: 'complete',
      error: null,
      usage: { inputTokens: 10, outputTokens: 2 }
    });
    const request = fake.requests[0]!;
    expect(request.model).toBe('fake-small');
    expect(request.system).toMatch(/^Be brief\.\n\nYou are @coder/);
    expect(request.messages).toEqual([{ role: 'user', content: 'Hi' }]);
    // The UI hears about the new message and gets the finished text.
    const updates = events.events.filter((e) => e.type === 'message.updated');
    expect(updates.at(-1)).toMatchObject({ message: { content: 'Hello there', status: 'complete' } });
  });

  it('answers only when mentioned once a conversation has several agents', async () => {
    const coder = await makeAgent('coder');
    const reviewer = await makeAgent('reviewer');
    agentService.addMember(conversationId, coder.id);
    agentService.addMember(conversationId, reviewer.id);

    await say('Anyone?');
    expect(agentMessages()).toEqual([]);

    await say('@Reviewer please look');
    expect(agentMessages().map((m) => m.authorName)).toEqual(['reviewer']);
  });

  it('adds a mentioned agent to the conversation', async () => {
    const helper = await makeAgent('helper');
    await say('@helper hello');
    expect(agentService.members(conversationId).map((a) => a.id)).toEqual([helper.id]);
    expect(events.events).toContainEqual({ type: 'conversation.agents.changed', conversationId });
    expect(agentMessages()).toHaveLength(1);
  });

  it('builds the transcript from the agent\'s point of view', async () => {
    const coder = await makeAgent('coder');
    const reviewer = await makeAgent('reviewer');
    agentService.addMember(conversationId, coder.id);
    agentService.addMember(conversationId, reviewer.id);

    fake.script = reply('coder says hi');
    await say('@coder start');
    fake.script = reply('reviewer says ok');
    await say('@reviewer check');
    fake.script = reply('done');
    await say('@coder continue');

    expect(fake.requests.at(-1)!.messages).toEqual([
      { role: 'user', content: '@coder start' },
      { role: 'assistant', content: 'coder says hi' },
      // Messages by others (a person or another agent) are user turns; consecutive ones merge.
      { role: 'user', content: '@reviewer check\n\n[@reviewer]: reviewer says ok\n\n@coder continue' }
    ]);
    expect(fake.requests.at(-1)!.system).toContain('Other agents here: @reviewer');
  });

  it('keeps the partial reply when a run is stopped', async () => {
    const coder = await makeAgent('coder');
    agentService.addMember(conversationId, coder.id);
    fake.script = hangAfter('Half an ans');
    app.sendUserMessage(conversationId, 'Go');
    const [running] = agentMessages();
    expect(running!.status).toBe('streaming');
    // Wait until text has streamed in and been saved, then stop.
    await vi.waitFor(() => expect(agentMessages()[0]!.content).toBe('Half an ans'));
    expect(runner.cancel(running!.runId!)).toBe(true);
    await runner.idle();
    expect(agentMessages()[0]).toMatchObject({ content: 'Half an ans', status: 'cancelled', error: null });
    expect(runner.cancel(running!.runId!)).toBe(false);
  });

  it('treats a stream that ends quietly after Stop as cancelled, not finished', async () => {
    const coder = await makeAgent('coder');
    agentService.addMember(conversationId, coder.id);
    // Like the OpenAI SDK: aborting just ends the stream, no error is thrown.
    fake.script = (request) => {
      request.onText('Partial');
      return new Promise((resolve) => {
        request.signal.addEventListener('abort', () => resolve({ stopReason: 'end', usage: null }));
      });
    };
    app.sendUserMessage(conversationId, 'Go');
    await vi.waitFor(() => expect(agentMessages()[0]!.content).toBe('Partial'));
    runner.cancel(agentMessages()[0]!.runId!);
    await runner.idle();
    expect(agentMessages()[0]).toMatchObject({ content: 'Partial', status: 'cancelled' });
    expect(fake.requests).toHaveLength(1); // no "empty reply" retry after a stop
  });

  it('stops runs in a conversation that is being deleted', async () => {
    const coder = await makeAgent('coder');
    agentService.addMember(conversationId, coder.id);
    fake.script = hangAfter('...');
    app.sendUserMessage(conversationId, 'Go');
    app.deleteConversation(conversationId);
    await runner.idle(); // would hang forever if the run weren't cancelled
    expect(app.listMessages(conversationId).messages).toEqual([]);
  });

  it('turns provider failures into an error on the message', async () => {
    const coder = await makeAgent('coder');
    agentService.addMember(conversationId, coder.id);
    fake.script = async (request) => {
      request.onText('Partial');
      throw new ProviderError('The API key was rejected. Check it in Settings.');
    };
    await say('Hi');
    expect(agentMessages()[0]).toMatchObject({
      content: 'Partial',
      status: 'error',
      error: 'The API key was rejected. Check it in Settings.'
    });
  });

  it('reports refusals, cut-off replies and empty replies', async () => {
    const coder = await makeAgent('coder');
    agentService.addMember(conversationId, coder.id);

    fake.script = async () => ({ stopReason: 'refusal', usage: null });
    await say('one');
    fake.script = async (request) => {
      request.onText('long text');
      return { stopReason: 'max_tokens', usage: null };
    };
    await say('two');
    fake.script = async () => ({ stopReason: 'end', usage: { inputTokens: 5, outputTokens: 0 } });
    await say('three');

    const [refused, cut, empty] = agentMessages();
    expect(refused).toMatchObject({ status: 'error', error: 'The model declined to answer this request.' });
    expect(cut).toMatchObject({ status: 'complete', content: 'long text', error: expect.stringContaining('output limit') });
    expect(empty).toMatchObject({ status: 'error', error: 'The model returned an empty reply.' });
    // The empty reply was retried once, and both attempts' tokens are counted.
    expect(fake.requests).toHaveLength(4);
    expect(empty!.usage).toEqual({ inputTokens: 10, outputTokens: 0 });
  });

  it('retries an empty reply once and keeps the second answer', async () => {
    const coder = await makeAgent('coder');
    agentService.addMember(conversationId, coder.id);
    fake.script = async (request, call) => {
      if (call === 2) request.onText('second try');
      return { stopReason: 'end', usage: null };
    };
    await say('Hi');
    expect(agentMessages()[0]).toMatchObject({ content: 'second try', status: 'complete' });
  });

  it('explains when an agent has no usable provider', async () => {
    const realFactory = new ProviderService(db, secrets, events, createProvider);
    const noKey = await realFactory.create({ kind: 'anthropic', name: 'No key' });
    const coder = await makeAgent('coder', { providerId: noKey.id });
    runner = new AgentRunner(db, events, realFactory, { flushIntervalMs: 1 });
    agentService.addMember(conversationId, coder.id);
    const trigger = app.messages.create({ conversationId, authorKind: 'user', content: 'Hi' });
    runner.handleUserMessage(trigger);
    await runner.idle();
    expect(agentMessages()[0]).toMatchObject({ status: 'error', error: 'No API key is set for this provider.' });

    await realFactory.remove(noKey.id);
    runner.handleUserMessage(trigger);
    await runner.idle();
    expect(agentMessages()[1]!.error).toMatch(/provider was removed|has no provider/);
  });

  it('marks replies left streaming by a previous session as interrupted', async () => {
    const coder = await makeAgent('coder');
    agentService.addMember(conversationId, coder.id);
    fake.script = hangAfter('...');
    app.sendUserMessage(conversationId, 'Go');
    runner.shutdown(); // the app quits mid-reply
    await runner.idle();
    expect(agentMessages()[0]!.status).toBe('streaming');

    const next = new AgentRunner(db, events, providers);
    expect(next.recoverInterrupted()).toBe(1);
    expect(agentMessages()[0]).toMatchObject({ status: 'error', error: expect.stringContaining('Interrupted') });
  });
});

describe('agent settings', () => {
  it('validates names and keeps them unique regardless of case', async () => {
    await makeAgent('coder');
    await expect(makeAgent('Coder')).rejects.toThrow(/already an agent named @coder/);
    await expect(makeAgent('2fast')).rejects.toThrow(UserError);
    await expect(makeAgent('has space')).rejects.toThrow(UserError);
    expect((await makeAgent('@qa-bot')).name).toBe('qa-bot');
  });

  it('leaves an agent without a provider when its provider is removed', async () => {
    const agent = await makeAgent('coder');
    await providers.remove(agent.providerId!);
    expect(agentService.agents.get(agent.id)!.providerId).toBeNull();
  });

  it('removing an agent takes it out of conversations but keeps its messages', async () => {
    const coder = await makeAgent('coder');
    agentService.addMember(conversationId, coder.id);
    await say('Hi');
    agentService.remove(coder.id);
    expect(agentService.members(conversationId)).toEqual([]);
    expect(agentMessages()[0]).toMatchObject({ authorName: 'coder', content: 'Hello there' });
  });
});

describe('providers', () => {
  it('stores the key only in the secret store and never returns it', async () => {
    const provider = await providers.create({ kind: 'openai', name: ' OpenAI ', apiKey: ' sk-test ' });
    expect(provider).toMatchObject({ name: 'OpenAI', hasApiKey: true, baseUrl: null });
    expect(JSON.stringify(provider)).not.toContain('sk-test');
    expect(secrets.values.get(providerSecretId(provider.id))).toBe('sk-test');

    expect((await providers.setApiKey(provider.id, null)).hasApiKey).toBe(false);
    await providers.remove(provider.id);
    expect(await providers.list()).toEqual([]);
  });

  it('checks base URLs', async () => {
    await expect(providers.create({ kind: 'openai-compatible', name: 'Local' })).rejects.toThrow(/base URL is required/);
    await expect(providers.create({ kind: 'openai-compatible', name: 'Local', baseUrl: 'ftp://x' })).rejects.toThrow(/http/);
    const local = await providers.create({ kind: 'openai-compatible', name: 'Local', baseUrl: 'http://localhost:11434/v1/' });
    expect(local.baseUrl).toBe('http://localhost:11434/v1');
  });

  it('turns keys saved by the earlier settings screen into providers', async () => {
    await secrets.set('provider.anthropic.api-key', 'sk-ant');
    await secrets.set('provider.openrouter.api-key', 'sk-or');
    await providers.importLegacyKeys();
    const list = await providers.list();
    expect(list.map((p) => [p.name, p.kind, p.baseUrl, p.hasApiKey])).toEqual([
      ['Anthropic', 'anthropic', null, true],
      ['OpenRouter', 'openai-compatible', 'https://openrouter.ai/api/v1', true]
    ]);
    expect(await secrets.has('provider.anthropic.api-key')).toBe(false);
    await providers.importLegacyKeys(); // no duplicates on the next start
    expect(await providers.list()).toHaveLength(2);
  });
});
