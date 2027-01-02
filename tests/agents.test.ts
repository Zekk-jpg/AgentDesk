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
import { AuditLog } from '../src/main/services/auditLog';
import { CommandRules } from '../src/main/services/commandRules';
import { ChangeSetService } from '../src/main/services/changeSetService';
import { WorkspaceRules } from '../src/main/services/workspaceRules';
import { TaskService } from '../src/main/services/taskService';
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

type ScriptResult = Pick<ChatResult, 'stopReason'> & Partial<ChatResult>;
type Script = (request: ChatRequest, call: number) => Promise<ScriptResult>;

/**
 * Answers with whatever the test's script does, recording every request (with a copy of its
 * messages as they were at the time). `text` defaults to what the script streamed.
 */
class FakeProvider implements ChatProvider {
  readonly requests: ChatRequest[] = [];
  constructor(public script: Script) {}
  async chat(request: ChatRequest): Promise<ChatResult> {
    this.requests.push({ ...request, messages: structuredClone(request.messages) });
    let streamed = '';
    const result = await this.script(
      {
        ...request,
        onText: (delta) => {
          streamed += delta;
          request.onText(delta);
        }
      },
      this.requests.length
    );
    return { text: streamed, toolCalls: [], usage: null, ...result };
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
let changeSets: ChangeSetService;
let tasks: TaskService;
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
  changeSets = new ChangeSetService(db, events);
  tasks = new TaskService(db, events);
  runner = new AgentRunner(db, events, providers, changeSets, tasks, { flushIntervalMs: 1 });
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
  return agentService.create(conversationId, { name, description: '', systemPrompt: '', providerId: provider.id, model: 'fake-small', ...extra });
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
    expect(parseMentions('use `@Input()` here:\n```ts\n@Component({})\n```\nthen ask @qa')).toEqual(['qa']);
  });
});

describe('agent replies', () => {
  it('lets the only agent in a conversation answer, streaming into one message', async () => {
    const coder = await makeAgent('coder', { systemPrompt: 'Be brief.' });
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

    await say('Anyone?');
    expect(agentMessages()).toEqual([]);

    await say('@Reviewer please look');
    expect(agentMessages().map((m) => m.authorName)).toEqual(['reviewer']);
  });

  it('answers with the agent of its own department, even if another has one of the same name', async () => {
    const first = conversationId;
    const here = await makeAgent('helper', { model: 'model-here' });
    await makeAgent('reviewer');
    conversationId = app.createConversation(app.workspaces.list()[0]!.id, 'Backend').id;
    const there = await makeAgent('helper', { model: 'model-there' });
    await makeAgent('tester');

    await say('@helper hello');
    await say('@reviewer hello'); // not an agent of this department
    expect(agentMessages().map((m) => m.authorId)).toEqual([there.id]);
    conversationId = first;
    await say('@helper hello');
    expect(agentMessages().map((m) => m.authorId)).toEqual([here.id]);
    expect(fake.requests.map((r) => r.model)).toEqual(['model-there', 'model-here']);
  });

  it('builds the transcript from the agent\'s point of view', async () => {
    const coder = await makeAgent('coder');
    const reviewer = await makeAgent('reviewer');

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
    // Like the OpenAI SDK: aborting just ends the stream, no error is thrown.
    fake.script = (request) => {
      request.onText('Partial');
      return new Promise((resolve) => {
        request.signal.addEventListener('abort', () => resolve({ stopReason: 'end' }));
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
    fake.script = hangAfter('...');
    app.sendUserMessage(conversationId, 'Go');
    app.deleteConversation(conversationId);
    await runner.idle(); // would hang forever if the run weren't cancelled
    expect(app.listMessages(conversationId).messages).toEqual([]);
  });

  it('turns provider failures into an error on the message', async () => {
    const coder = await makeAgent('coder');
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
    runner = new AgentRunner(db, events, realFactory, changeSets, tasks, { flushIntervalMs: 1 });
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
    fake.script = hangAfter('...');
    app.sendUserMessage(conversationId, 'Go');
    runner.shutdown(); // the app quits mid-reply
    await runner.idle();
    expect(agentMessages()[0]!.status).toBe('streaming');

    const next = new AgentRunner(db, events, providers, changeSets, tasks);
    expect(next.recoverInterrupted()).toBe(1);
    expect(agentMessages()[0]).toMatchObject({ status: 'error', error: expect.stringContaining('Interrupted') });
  });
});

describe('tool use', () => {
  const toolCall = (id: string, name: string, input: unknown) => ({ id, name, input });
  const readme = () => fs.readFileSync(path.join(tmp, 'README.md'), 'utf8');

  beforeEach(() => {
    fs.writeFileSync(path.join(tmp, 'README.md'), '# Title\n');
  });

  it('runs tools in a loop and keeps the changes pending for approval', async () => {
    const coder = await makeAgent('coder');
    fake.script = async (request, n) => {
      if (n === 1) {
        request.onText('Reading.');
        return { stopReason: 'tool_use', toolCalls: [toolCall('t1', 'read_file', { path: 'README.md' })], providerData: ['raw-1'] };
      }
      if (n === 2) {
        return {
          stopReason: 'tool_use',
          toolCalls: [
            toolCall('t2', 'edit_file', { path: 'README.md', old_text: 'Title', new_text: 'Better title' }),
            toolCall('t3', 'read_file', { path: 'missing.md' })
          ]
        };
      }
      request.onText('Done: renamed the title.');
      return { stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1 } };
    };
    await say('Fix the title');

    // Each request carries the previous turns, with the provider's raw data passed back.
    expect(fake.requests).toHaveLength(3);
    expect(fake.requests[0]!.tools!.map((t) => t.name)).toContain('edit_file');
    expect(fake.requests[0]!.toolChoice).toBe('auto');
    expect(fake.requests[1]!.messages.slice(1)).toEqual([
      { role: 'assistant', content: 'Reading.', toolCalls: [toolCall('t1', 'read_file', { path: 'README.md' })], providerData: ['raw-1'] },
      { role: 'tool', results: [{ callId: 't1', content: '# Title\n', isError: false }] }
    ]);
    expect((fake.requests[2]!.messages.at(-1) as { results: unknown }).results).toEqual([
      { callId: 't2', content: 'Edited README.md (1 replacement).', isError: false },
      { callId: 't3', content: '"missing.md" does not exist.', isError: true }
    ]);

    const [message] = agentMessages();
    expect(message).toMatchObject({ status: 'complete', content: 'Reading.\n\nDone: renamed the title.', error: null });
    expect(readme()).toBe('# Title\n'); // approval mode: nothing written yet
    const set = changeSets.get(message!.changeSetId!);
    expect(set).toMatchObject({ status: 'pending', agentName: 'coder' });
    expect(set.files).toEqual([{ path: 'README.md', kind: 'modify', before: '# Title\n', after: '# Better title\n' }]);

    const steps = runner.steps(message!.runId!);
    expect(steps.map((s) => [s.iteration, s.name, s.target, s.status])).toEqual([
      [1, 'read_file', 'README.md', 'ok'],
      [2, 'edit_file', 'README.md', 'ok'],
      [2, 'read_file', 'missing.md', 'error']
    ]);
    expect(events.events.filter((e) => e.type === 'run.step')).toHaveLength(6); // started + finished each
  });

  it('applies right away in auto mode', async () => {
    app.updateWorkspace(app.workspaces.list()[0]!.id, { approvalMode: 'auto' });
    const coder = await makeAgent('coder');
    fake.script = async (request, n) => {
      if (n === 1) return { stopReason: 'tool_use', toolCalls: [toolCall('t1', 'write_file', { path: 'README.md', content: 'auto' })] };
      request.onText('Written.');
      return { stopReason: 'end' };
    };
    await say('Go');
    expect(readme()).toBe('auto');
    expect(changeSets.get(agentMessages()[0]!.changeSetId!).status).toBe('applied');
    expect(fake.requests[0]!.system).toContain('applied to the project when you finish');
  });

  it('asks for a summary without tools when the step limit is reached', async () => {
    const coder = await makeAgent('coder', { maxSteps: 2 });
    fake.script = async (request) => {
      if (request.toolChoice === 'none') {
        request.onText('Summary: I looked around.');
        return { stopReason: 'end' };
      }
      return { stopReason: 'tool_use', toolCalls: [toolCall(`t${fake.requests.length}`, 'list_files', {})] };
    };
    await say('Explore forever');
    expect(fake.requests.map((r) => r.toolChoice)).toEqual(['auto', 'auto', 'none']);
    const lastTurn = fake.requests[2]!.messages.at(-1) as { role: string; note?: string };
    expect(lastTurn).toMatchObject({ role: 'tool', note: expect.stringContaining('used all your steps') });
    expect(agentMessages()[0]).toMatchObject({ status: 'complete', content: 'Summary: I looked around.' });
  });

  it('understands a tool call written as text', async () => {
    const coder = await makeAgent('coder');
    fake.script = async (request, n) => {
      if (n === 1) {
        request.onText('{"name": "read_file", "arguments": {"path": "README.md"}}');
        return { stopReason: 'end' };
      }
      request.onText('The title is "Title".');
      return { stopReason: 'end' };
    };
    await say('What is the title?');
    expect(fake.requests[1]!.messages.at(-1)).toEqual({ role: 'user', content: 'Result of read_file:\n# Title\n' });
    // The JSON is not shown as part of the reply.
    expect(agentMessages()[0]).toMatchObject({ status: 'complete', content: 'The title is "Title".' });
  });

  it('never runs a tool call cut off at the output limit', async () => {
    const coder = await makeAgent('coder');
    fake.script = async () => ({ stopReason: 'max_tokens', toolCalls: [toolCall('t1', 'write_file', { path: 'README.md', content: 'trunc' })] });
    await say('Write a lot');
    // Two more tries, then it ends.
    expect(fake.requests).toHaveLength(3);
    expect(readme()).toBe('# Title\n');
    expect(agentMessages()[0]).toMatchObject({ status: 'error', error: expect.stringContaining('tool was not run'), changeSetId: null });
  });

  it('runs the complete calls of a cut-off answer, and lets the agent write the rest in parts', async () => {
    await makeAgent('coder');
    fake.script = async (_request, n) => {
      if (n === 1) return { stopReason: 'max_tokens', toolCalls: [toolCall('t1', 'write_file', { path: 'a.txt', content: 'whole' }), toolCall('t2', 'write_file', { path: 'b.txt', content: 'trunc' })] };
      if (n === 2) return { stopReason: 'tool_use', toolCalls: [toolCall('t3', 'write_file', { path: 'b.txt', content: 'first part' })] };
      return { stopReason: 'end' };
    };
    await say('Write two files');
    const told = fake.requests[1]!.messages.at(-1) as { results: { callId: string; content: string; isError: boolean }[] };
    expect(told.results).toMatchObject([{ callId: 't1', isError: false }, { callId: 't2', isError: true, content: expect.stringContaining('in parts') }]);
    const message = agentMessages()[0]!;
    expect(message).toMatchObject({ status: 'complete', error: null });
    expect(changeSets.get(message.changeSetId!).files.map((f) => [f.path, f.after])).toEqual([['a.txt', 'whole'], ['b.txt', 'first part']]);
  });

  it('gives read-only agents no write tools and no agents without access any tools', async () => {
    const reader = await makeAgent('reader', { toolAccess: 'read' });
    const talker = await makeAgent('talker', { toolAccess: 'none' });
    await say('@reader hi');
    await say('@talker hi');
    expect(fake.requests[0]!.tools!.map((t) => t.name)).toEqual(['list_files', 'read_file', 'search_files', 'list_tasks', 'create_task', 'update_task', 'read_department']);
    expect(fake.requests[0]!.system).toContain('but not change files');
    expect(fake.requests[1]!.tools).toBeUndefined();
    expect(fake.requests[1]!.system).toContain("can't read or change the project's files");
  });

  it('keeps the changes of a stopped run for review', async () => {
    const coder = await makeAgent('coder');
    fake.script = async (request, n) => {
      if (n === 1) return { stopReason: 'tool_use', toolCalls: [toolCall('t1', 'write_file', { path: 'new.txt', content: 'x' })] };
      return hangAfter('working')(request, n) as Promise<ScriptResult>;
    };
    app.sendUserMessage(conversationId, 'Go');
    await vi.waitFor(() => expect(agentMessages()[0]!.content).toBe('working'));
    runner.cancel(agentMessages()[0]!.runId!);
    await runner.idle();
    const message = agentMessages()[0]!;
    expect(message.status).toBe('cancelled');
    expect(changeSets.get(message.changeSetId!).files.map((f) => f.path)).toEqual(['new.txt']);
  });

  it('does not let a pending set be applied while an agent builds on it', async () => {
    const coder = await makeAgent('coder');
    fake.script = async (request, n) => {
      if (n === 1) return { stopReason: 'tool_use', toolCalls: [toolCall('t1', 'write_file', { path: 'a.txt', content: 'a' })] };
      request.onText('ok');
      return { stopReason: 'end' };
    };
    await say('first');
    const setId = agentMessages()[0]!.changeSetId!;
    fake.script = hangAfter('thinking');
    app.sendUserMessage(conversationId, 'second');
    expect(() => changeSets.apply(setId)).toThrow(/still working/);
    expect(() => changeSets.reject(setId)).toThrow(/still working/);
    runner.cancel(agentMessages()[1]!.runId!);
    await runner.idle();
    expect(changeSets.apply(setId)).toEqual({ ok: true });
  });

  it('lets replies in one conversation take turns, each seeing the changes before it', async () => {
    const coder = await makeAgent('coder');
    const reviewer = await makeAgent('reviewer');
    fake.script = async (request) => {
      const isCoder = request.system.includes('You are @coder');
      const last = request.messages.at(-1)!;
      if (isCoder && last.role === 'user') {
        return { stopReason: 'tool_use', toolCalls: [toolCall('c1', 'write_file', { path: 'plan.md', content: 'step 1' })] };
      }
      if (!isCoder && last.role === 'user') {
        return { stopReason: 'tool_use', toolCalls: [toolCall('r1', 'read_file', { path: 'plan.md' })] };
      }
      request.onText(isCoder ? 'wrote plan' : 'read plan');
      return { stopReason: 'end' };
    };
    await say('@coder @reviewer go');
    const reviewerRequest = fake.requests.findLast((r) => r.system.includes('You are @reviewer'))!;
    expect((reviewerRequest.messages.at(-1) as { results: { content: string }[] }).results[0]!.content).toBe('step 1');
    const [first, second] = agentMessages();
    expect(first!.changeSetId).toBe(second!.changeSetId); // one pending set per conversation
  });
});

describe('running commands', () => {
  const toolCall = (id: string, name: string, input: unknown) => ({ id, name, input });
  /** A command line running a short Node script; works in cmd.exe and /bin/sh. Avoid " $ % ` in `js`. */
  const node = (js: string) => `"${process.execPath}" -e "${js}"`;
  const onDisk = (rel: string) => (fs.existsSync(path.join(tmp, rel)) ? fs.readFileSync(path.join(tmp, rel), 'utf8') : null);

  /** Waits for the conversation's command to ask for approval, then answers. */
  async function answer(decision: 'run' | 'apply-and-run' | 'deny', remember = false) {
    let id = '';
    await vi.waitFor(() => {
      const [live] = runner.commands.live(conversationId);
      expect(live?.state).toBe('awaiting-approval');
      id = live!.id;
    });
    runner.commands.decide(id, decision, { remember });
  }

  /** Activity log entries about commands and changes, oldest first. */
  const activity = () =>
    new AuditLog(db, events)
      .list({ limit: 500 })
      .events.filter((e) => e.category === 'commands' || e.category === 'changes')
      .reverse()
      .map((e) => [e.action, e.summary, e.detail]);

  /** The tool results the model got back in its last request. */
  const lastResults = () => (fake.requests.at(-1)!.messages.at(-1) as { results: { content: string; isError: boolean }[] }).results;

  /** One model call with these tool calls, then a closing text reply. */
  const scriptCalls = (...turns: ReturnType<typeof toolCall>[][]) => {
    const before = fake.requests.length; // counted from the next model call
    fake.script = async (request, n) => {
      const calls = turns[n - 1 - before];
      if (calls) return { stopReason: 'tool_use', toolCalls: calls };
      request.onText('Done.');
      return { stopReason: 'end' };
    };
  };

  async function commander() {
    const agent = await makeAgent('coder', { canRunCommands: true });
    return agent;
  }

  it('offers run_command only to agents allowed to run commands that can also change files', async () => {
    expect(await makeAgent('plain')).toMatchObject({ canRunCommands: false });
    await makeAgent('runner', { canRunCommands: true });
    await makeAgent('looker', { canRunCommands: true, toolAccess: 'read' });
    await say('@plain hi');
    await say('@runner hi');
    await say('@looker hi');
    const names = fake.requests.map((r) => r.tools!.map((t) => t.name));
    expect(names[0]).not.toContain('run_command');
    expect(names[1]).toContain('run_command');
    expect(names[2]).not.toContain('run_command');
    expect(fake.requests[1]!.system).toContain('run_command');
    expect(fake.requests[0]!.system).not.toContain('run_command');
  });

  it('runs a command once the user approves it and gives the model its output', async () => {
    await commander();
    scriptCalls([toolCall('c1', 'run_command', { command: node("console.log('tests passed'); process.exit(1)") })]);
    app.sendUserMessage(conversationId, 'Run the tests');
    await answer('run');
    await runner.idle();

    const [result] = lastResults();
    expect(result!.isError).toBe(true); // exit code 1
    expect(result!.content).toContain('Exit code: 1');
    expect(result!.content).toContain('tests passed');
    const message = agentMessages()[0]!;
    expect(message).toMatchObject({ status: 'complete', content: 'Done.' });
    const [step] = runner.steps(message.runId!);
    expect(step).toMatchObject({ name: 'run_command', status: 'error', detail: expect.stringContaining('exit code 1') });
    expect(step!.output).toContain('tests passed');
    expect(runner.commands.live(conversationId)).toEqual([]);
    expect(activity()).toEqual([['command.ran', expect.stringMatching(/^Ran a command for @coder: exit code 1 · /), expect.stringContaining('$ "')]]);
  });

  it('does not run a command the user denies', async () => {
    await commander();
    scriptCalls([toolCall('c1', 'run_command', { command: node("require('fs').writeFileSync('ran.txt', 'x')") })]);
    app.sendUserMessage(conversationId, 'Go');
    await answer('deny');
    await runner.idle();
    expect(onDisk('ran.txt')).toBeNull();
    expect(lastResults()[0]).toMatchObject({ isError: true, content: expect.stringContaining('did not allow') });
    expect(runner.steps(agentMessages()[0]!.runId!)[0]).toMatchObject({ status: 'error', detail: 'not allowed by the user', output: null });
    expect(activity()).toEqual([['command.denied', 'Did not allow @coder to run a command', expect.stringContaining("writeFileSync('ran.txt'")]]);
  });

  it('can apply the changes so far before running, and collects later changes in a new set', async () => {
    await commander();
    scriptCalls(
      [toolCall('w1', 'write_file', { path: 'a.txt', content: 'from the agent' })],
      [toolCall('c1', 'run_command', { command: node("console.log(require('fs').readFileSync('a.txt', 'utf8'))") })],
      [toolCall('w2', 'write_file', { path: 'b.txt', content: 'later' })]
    );
    app.sendUserMessage(conversationId, 'Change and test');
    await vi.waitFor(() => expect(runner.commands.live(conversationId)[0]?.unappliedFiles).toEqual(['a.txt']));
    await answer('apply-and-run');
    await runner.idle();

    expect(onDisk('a.txt')).toBe('from the agent');
    const commandResult = (fake.requests[2]!.messages.at(-1) as { results: { content: string }[] }).results[0]!.content;
    expect(commandResult).toContain('from the agent');
    expect(commandResult).toContain('were applied to the project first');
    const sets = changeSets.list(app.workspaces.list()[0]!.id);
    expect(sets.map((s) => [s.status, s.files.map((f) => f.path)])).toEqual(
      expect.arrayContaining([
        ['applied', ['a.txt']],
        ['pending', ['b.txt']]
      ])
    );
    // The reply links the set still waiting for review.
    expect(changeSets.get(agentMessages()[0]!.changeSetId!).files.map((f) => f.path)).toEqual(['b.txt']);
    expect(onDisk('b.txt')).toBeNull();
    expect(activity().map(([action, summary]) => [action, summary])).toEqual([
      ['changes.applied', "Applied @coder's changes to 1 file before running a command"],
      ['command.ran', expect.stringMatching(/^Ran a command for @coder: exit code 0 · /)]
    ]);
  });

  it('links the applied set when nothing changed after the command', async () => {
    await commander();
    scriptCalls([toolCall('w1', 'write_file', { path: 'a.txt', content: 'x' })], [toolCall('c1', 'run_command', { command: node('1') })]);
    app.sendUserMessage(conversationId, 'Go');
    await answer('apply-and-run');
    await runner.idle();
    expect(changeSets.get(agentMessages()[0]!.changeSetId!)).toMatchObject({ status: 'applied' });
  });

  it('can run a command without applying the changes', async () => {
    await commander();
    scriptCalls(
      [toolCall('w1', 'write_file', { path: 'a.txt', content: 'x' })],
      [toolCall('c1', 'run_command', { command: node("console.log(require('fs').existsSync('a.txt') ? 'found' : 'missing')") })]
    );
    app.sendUserMessage(conversationId, 'Go');
    await answer('run');
    await runner.idle();
    expect(lastResults()[0]!.content).toContain('missing');
    expect(lastResults()[0]!.content).toContain('without applying your changes');
    expect(changeSets.get(agentMessages()[0]!.changeSetId!)).toMatchObject({ status: 'pending' });
  });

  it('does not run the command when the changes conflict with the disk', async () => {
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'original');
    await commander();
    scriptCalls(
      [toolCall('w1', 'write_file', { path: 'a.txt', content: 'agent' })],
      [toolCall('c1', 'run_command', { command: node("require('fs').writeFileSync('ran.txt', 'x')") })]
    );
    app.sendUserMessage(conversationId, 'Go');
    await vi.waitFor(() => expect(runner.commands.live(conversationId)).toHaveLength(1));
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'edited by the user meanwhile');
    await answer('apply-and-run');
    await runner.idle();
    expect(onDisk('ran.txt')).toBeNull();
    expect(onDisk('a.txt')).toBe('edited by the user meanwhile');
    expect(lastResults()[0]!.content).toContain('could not be applied');
    expect(changeSets.get(agentMessages()[0]!.changeSetId!)).toMatchObject({ status: 'pending' });
    expect(activity()).toEqual([
      ['command.not_run', "@coder's command was not run: its changes could not be applied", expect.stringContaining('Conflicts: a.txt')]
    ]);
  });

  it('reads files a command changed from disk again', async () => {
    fs.writeFileSync(path.join(tmp, 'gen.txt'), 'old');
    await commander();
    scriptCalls(
      [toolCall('r1', 'read_file', { path: 'gen.txt' })],
      [toolCall('c1', 'run_command', { command: node("require('fs').writeFileSync('gen.txt', 'regenerated')") })],
      [toolCall('r2', 'read_file', { path: 'gen.txt' })]
    );
    app.sendUserMessage(conversationId, 'Go');
    await answer('run');
    await runner.idle();
    expect(lastResults()[0]!.content).toBe('regenerated');
  });

  it('runs commands in a folder of the project only', async () => {
    fs.mkdirSync(path.join(tmp, 'pkg'));
    await commander();
    scriptCalls(
      [toolCall('c1', 'run_command', { command: 'echo hi', cwd: '../outside' })],
      [toolCall('c2', 'run_command', { command: 'echo hi', cwd: 'missing' })],
      [toolCall('c3', 'run_command', { command: node('console.log(process.cwd())'), cwd: 'pkg' })]
    );
    app.sendUserMessage(conversationId, 'Go');
    await answer('run');
    await runner.idle();
    const results = fake.requests.slice(1).map((r) => (r.messages.at(-1) as { results: { content: string }[] }).results[0]!.content);
    expect(results[0]).toContain('outside the project');
    expect(results[1]).toContain('is not a folder');
    expect(results[2]).toContain(`${path.sep}pkg`);
    // Commands refused before asking are not in the log; the one that ran says where.
    expect(activity()).toEqual([['command.ran', expect.any(String), expect.stringContaining('\n(in pkg)')]]);
  });

  describe('allowed commands', () => {
    const rules = () => new CommandRules(db, events).list(app.workspaces.list()[0]!.id);
    /** How many times the user was asked. */
    const asked = () => events.events.filter((e) => e.type === 'command.changed' && e.command.state === 'awaiting-approval').length;
    const check = node("console.log('checked')");

    it('runs an allowed command without asking, but only that exact command in that folder', async () => {
      fs.mkdirSync(path.join(tmp, 'pkg'));
      await commander();
      scriptCalls([toolCall('c1', 'run_command', { command: check })]);
      app.sendUserMessage(conversationId, 'Check');
      await answer('run', true);
      await runner.idle();
      expect(rules()).toMatchObject([{ command: check, cwd: '', applyChanges: null }]);
      expect(asked()).toBe(1);

      scriptCalls([toolCall('c2', 'run_command', { command: check })]);
      await say('Check again'); // would wait forever if it asked
      expect(asked()).toBe(1);
      expect(lastResults()[0]!.content).toContain('checked');
      expect(events.events).toContainEqual(
        expect.objectContaining({ type: 'command.changed', command: expect.objectContaining({ state: 'running', allowedByRule: true }) })
      );

      // Another command, or the same one elsewhere, still asks.
      scriptCalls([toolCall('c3', 'run_command', { command: `${check} ` })]);
      app.sendUserMessage(conversationId, 'Other');
      await answer('deny');
      await runner.idle();
      scriptCalls([toolCall('c4', 'run_command', { command: check, cwd: 'pkg' })]);
      app.sendUserMessage(conversationId, 'Elsewhere');
      await answer('deny');
      await runner.idle();
      expect(asked()).toBe(3);

      expect(activity().map(([action, summary]) => [action, summary])).toEqual([
        ['command_rule.added', 'Allowed a command to run without asking; it asks when there are unapplied changes'],
        ['command.ran', expect.stringMatching(/^Ran a command for @coder: exit code 0/)],
        ['command.ran', expect.stringMatching(/^Ran a command for @coder without asking \(allowed command\): exit code 0/)],
        ['command.denied', expect.any(String)],
        ['command.denied', expect.any(String)]
      ]);
      const automatic = new AuditLog(db, events).list({ category: 'commands' }).events.filter((e) => e.actor === 'app');
      expect(automatic.map((e) => e.action)).toEqual(['command.ran']);
    });

    it('remembers the choice about unapplied changes, and asks when none was made', async () => {
      await commander();
      // Allowed while there were no changes: with changes it still asks.
      scriptCalls([toolCall('c1', 'run_command', { command: check })]);
      app.sendUserMessage(conversationId, 'Check');
      await answer('run', true);
      await runner.idle();
      scriptCalls([toolCall('w1', 'write_file', { path: 'a.txt', content: 'x' })], [toolCall('c2', 'run_command', { command: check })]);
      app.sendUserMessage(conversationId, 'Change and check');
      await answer('apply-and-run', true);
      await runner.idle();
      expect(rules()).toMatchObject([{ command: check, applyChanges: true }]);
      expect(asked()).toBe(2);

      // Now changes are applied first without asking.
      scriptCalls([toolCall('w2', 'write_file', { path: 'b.txt', content: 'y' })], [toolCall('c3', 'run_command', { command: check })]);
      await say('Again');
      expect(asked()).toBe(2);
      expect(onDisk('b.txt')).toBe('y');
      const applied = new AuditLog(db, events).list({ category: 'changes' }).events[0]!;
      expect(applied).toMatchObject({ actor: 'app', summary: "Applied @coder's changes to 1 file before running an allowed command" });
      expect(activity().filter(([action]) => action === 'command_rule.changed')).toEqual([
        ['command_rule.changed', 'Changed an allowed command: it now applies unapplied changes first', expect.stringContaining('$ ')]
      ]);
    });

    it('does not allow a denied command, and asks again once the rule is removed', async () => {
      await commander();
      scriptCalls([toolCall('c1', 'run_command', { command: check })]);
      app.sendUserMessage(conversationId, 'Check');
      await answer('deny', true);
      await runner.idle();
      expect(rules()).toEqual([]);

      scriptCalls([toolCall('c2', 'run_command', { command: check })]);
      app.sendUserMessage(conversationId, 'Check');
      await answer('run', true);
      await runner.idle();
      new CommandRules(db, events).remove(rules()[0]!.id);
      expect(rules()).toEqual([]);
      expect(() => new CommandRules(db, events).remove('gone')).toThrow(/already removed/);

      scriptCalls([toolCall('c3', 'run_command', { command: check })]);
      app.sendUserMessage(conversationId, 'Check');
      await answer('run');
      await runner.idle();
      expect(asked()).toBe(3);
      expect(activity().map(([action]) => action)).toEqual([
        'command.denied',
        'command_rule.added',
        'command.ran',
        'command_rule.removed',
        'command.ran'
      ]);
    });
  });

  it('stops waiting for approval when the reply is stopped', async () => {
    await commander();
    scriptCalls([toolCall('c1', 'run_command', { command: 'echo hi' })]);
    app.sendUserMessage(conversationId, 'Go');
    await vi.waitFor(() => expect(runner.commands.live(conversationId)).toHaveLength(1));
    runner.cancel(agentMessages()[0]!.runId!);
    await runner.idle();
    expect(agentMessages()[0]!.status).toBe('cancelled');
    expect(runner.commands.live(conversationId)).toEqual([]);
  });
});

describe('agents talking to each other', () => {
  /** Each agent answers with the text `say(agentName, call)` returns. */
  const byAgent = (say: (name: string, call: number) => string): Script => async (request, call) => {
    const name = /You are @(\S+?),/.exec(request.system)![1]!;
    request.onText(say(name, call));
    return { stopReason: 'end' };
  };
  const authors = () => app.listMessages(conversationId).messages.filter((m) => m.authorKind !== 'user').map((m) => m.authorName ?? 'system');

  it('lets an agent hand over to another agent in the conversation', async () => {
    const coder = await makeAgent('coder');
    const reviewer = await makeAgent('reviewer');
    const { id: here, workspaceId } = app.conversations.get(conversationId)!;
    conversationId = app.createConversation(workspaceId, 'Elsewhere').id;
    await makeAgent('outsider');
    conversationId = here;
    fake.script = byAgent((name) =>
      name === 'coder' ? 'Done. @reviewer please check. Not you, @outsider, and not me, @coder.' : 'Looks good.'
    );
    await say('@coder build it');

    expect(authors()).toEqual(['coder', 'reviewer']);
    const reviewerRequest = fake.requests[1]!;
    expect(reviewerRequest.messages).toEqual([
      { role: 'user', content: '@coder build it\n\n[@coder]: Done. @reviewer please check. Not you, @outsider, and not me, @coder.' }
    ]);
    expect(reviewerRequest.system).toContain('To ask one of them to act, mention it with @name');
    // An agent outside the conversation is not pulled in by another agent.
    expect(agentService.members(conversationId).map((a) => a.name)).toEqual(['coder', 'reviewer']);
  });

  it('lets agents write to each other as often as the work needs', async () => {
    await makeAgent('ping');
    await makeAgent('pong');
    let turns = 0;
    fake.script = byAgent((name) => (++turns > 30 ? 'Finished.' : name === 'ping' ? 'Over to you, @pong.' : 'Back to you, @ping.'));
    await say('@ping start');
    expect(authors()).toHaveLength(31);
    expect(authors()).not.toContain('system');
  });

  it('only passes on finished replies', async () => {
    const coder = await makeAgent('coder');
    const reviewer = await makeAgent('reviewer');
    fake.script = async (request) => {
      request.onText('Half done, @reviewer');
      throw new ProviderError('Rate limited.');
    };
    await say('@coder go');
    expect(authors()).toEqual(['coder']);
  });

  it('stops a whole conversation, including replies waiting their turn', async () => {
    await makeAgent('coder');
    await makeAgent('reviewer');
    fake.script = hangAfter('working');
    app.sendUserMessage(conversationId, '@coder @reviewer go');
    await vi.waitFor(() => expect(agentMessages()[0]!.content).toBe('working'));
    runner.cancelConversation(conversationId);
    await runner.idle();
    expect(agentMessages().map((m) => [m.authorName, m.status])).toEqual([
      ['coder', 'cancelled'],
      ['reviewer', 'cancelled']
    ]);
    expect(fake.requests).toHaveLength(1); // the waiting reply never called the model
  });
});

describe('tasks', () => {
  const workspaceId = () => app.workspaces.list()[0]!.id;

  it('numbers tasks per workspace and tracks assignees', async () => {
    const coder = await makeAgent('coder');
    const first = tasks.create(workspaceId(), { title: '  Set up   CI ', assignee: { kind: 'agent', agentId: coder.id } });
    const second = tasks.create(workspaceId(), { title: 'Write docs', notes: 'README first', assignee: { kind: 'user' } });
    expect([first.number, second.number]).toEqual([1, 2]);
    expect(first).toMatchObject({ title: 'Set up CI', status: 'todo', createdBy: 'you', assignee: { kind: 'agent', name: 'coder' } });
    expect(events.events).toContainEqual({ type: 'tasks.changed', workspaceId: workspaceId() });

    expect(tasks.update(first.id, { status: 'done' }).status).toBe('done');
    expect(tasks.openTasks(workspaceId()).map((t) => t.number)).toEqual([2]);
    expect(() => tasks.create(workspaceId(), { title: ' ' })).toThrow(/needs a title/);

    // Removing the agent leaves its tasks unassigned; deleted numbers are not reused.
    agentService.remove(coder.id);
    expect(tasks.list(workspaceId())[0]!.assignee).toBeNull();
    tasks.remove(second.id);
    expect(tasks.create(workspaceId(), { title: 'Next' }).number).toBe(2);
  });

  it('gives agents task tools and shows them the open tasks', async () => {
    const coder = await makeAgent('coder');
    const reviewer = await makeAgent('reviewer');
    tasks.create(workspaceId(), { title: 'Existing task', assignee: { kind: 'user' } });
    fake.script = async (request, n) => {
      if (n === 1) {
        return {
          stopReason: 'tool_use',
          toolCalls: [
            { id: 't1', name: 'create_task', input: { title: 'Review the parser', notes: 'Focus on errors', assignee: '@reviewer' } },
            { id: 't2', name: 'update_task', input: { task: 1, status: 'doing' } },
            { id: 't3', name: 'update_task', input: { task: 9, status: 'done' } },
            { id: 't4', name: 'create_task', input: { title: 'Nope', assignee: '@ghost' } }
          ]
        };
      }
      if (n === 2) return { stopReason: 'tool_use', toolCalls: [{ id: 't5', name: 'list_tasks', input: {} }] };
      request.onText('Planned.');
      return { stopReason: 'end' };
    };
    await say('@coder plan the work');

    expect(fake.requests[0]!.system).toContain('Open tasks:\n#1 [to do] Existing task (the user)');
    const results = (fake.requests[1]!.messages.at(-1) as { results: { content: string; isError: boolean }[] }).results;
    expect(results.map((r) => [r.isError, r.content])).toEqual([
      [false, 'Created task #2.'],
      [false, 'Updated: #1 [in progress] Existing task (the user)'],
      [true, 'There is no task #9. Use list_tasks to see the tasks.'],
      [true, 'There is no agent named @ghost. Assign to @coder, @reviewer, "user" or leave it empty.']
    ]);
    const listed = (fake.requests[2]!.messages.at(-1) as { results: { content: string }[] }).results[0]!.content;
    expect(listed).toBe('#1 [in progress] Existing task (the user)\n#2 [to do] Review the parser (@reviewer)\n    Focus on errors');
    expect(tasks.list(workspaceId())[1]).toMatchObject({ createdBy: '@coder', conversationId, assignee: { kind: 'agent', agentId: reviewer.id } });
    expect(runner.steps(agentMessages()[0]!.runId!).map((s) => s.target)).toEqual(['Review the parser', '#1 → doing', '#9 → done', 'Nope', 'open']);
  });
});

describe('tasks across departments', () => {
  it('prefers the agent of the own department, then the only one with that name', async () => {
    const workspaceId = app.workspaces.list()[0]!.id;
    const general = conversationId;
    const coder = await makeAgent('coder');
    const writer = await makeAgent('writer');
    const backend = app.createConversation(workspaceId, 'Backend').id;
    conversationId = backend;
    const backendCoder = await makeAgent('coder');
    const design = app.createConversation(workspaceId, 'Design').id;

    const assigneeFrom = (conversation: string, name: string) =>
      tasks.forAgent(workspaceId, conversation, { id: 'x', name: 'x' }).create({ title: 'T', assignee: name }).assignee;
    expect(assigneeFrom(general, '@coder')).toMatchObject({ agentId: coder.id, department: 'General' });
    expect(assigneeFrom(backend, '@Coder')).toMatchObject({ agentId: backendCoder.id, department: 'Backend' });
    expect(assigneeFrom(backend, 'writer')).toMatchObject({ agentId: writer.id });
    expect(() => assigneeFrom(design, 'coder')).toThrow(/Several departments have an agent named @coder/);

    // Agents see which department an agent from elsewhere is in.
    await say('@coder hi');
    expect(fake.requests[0]!.system).toContain('#1 [to do] T (@coder in #General)\n#2 [to do] T (@coder)\n#3 [to do] T (@writer in #General)');
  });

  it('refuses to assign a task to an agent of another workspace', async () => {
    const coder = await makeAgent('coder');
    const other = app.addWorkspace(fs.mkdtempSync(path.join(tmp, 'other-')));
    expect(() => tasks.create(other.id, { title: 'T', assignee: { kind: 'agent', agentId: coder.id } })).toThrow(/not found in this workspace/);
  });
});

describe('long conversations', () => {
  const longRunner = () => {
    runner = new AgentRunner(db, events, providers, changeSets, tasks, { flushIntervalMs: 1, contextChars: 400, contextMessages: 50 });
  };
  /** Replies "ok"; answers summary requests with a summary naming how many lines it was given. */
  const withSummaries: Script = async (request) => {
    if (request.system.startsWith('You summarize')) {
      const lines = (request.messages[0] as { content: string }).content.match(/^\[(User|@\w+)\]:/gm) ?? [];
      request.onText(`SUMMARY of ${lines.length}`);
      return { stopReason: 'end', usage: { inputTokens: 100, outputTokens: 5 } };
    }
    request.onText('ok');
    return { stopReason: 'end', usage: { inputTokens: 10, outputTokens: 1 } };
  };

  it('summarizes older messages once they outgrow the context, then builds on the summary', async () => {
    longRunner();
    await makeAgent('coder');
    fake.script = withSummaries;
    for (let i = 1; i <= 6; i++) await say(`@coder message ${i} ${'x'.repeat(60)}`);
    // 12 messages of ~70 characters: the first summary came once they passed 400.
    const summaries = fake.requests.filter((r) => r.system.startsWith('You summarize'));
    expect(summaries.length).toBeGreaterThanOrEqual(1);
    const summary = app.summary(conversationId)!;
    expect(summary.content).toMatch(/^SUMMARY of \d+$/);
    expect(events.events).toContainEqual({ type: 'summary.changed', conversationId });

    const last = fake.requests.at(-1)!;
    expect(last.system).toContain(`Summary of the earlier part of this conversation (those messages are not shown):\n${summary.content}`);
    // What is sent fits half the budget after summarizing, and starts right after the summary.
    const sent = JSON.stringify(last.messages);
    expect(sent).toContain('message 6');
    expect(sent).not.toContain('message 1 ');
    // A later summary folds the previous one in.
    if (summaries.length > 1) expect((summaries[1]!.messages[0] as { content: string }).content).toContain('Summary of the conversation so far:\nSUMMARY of');
    // The summarizing shows as a step of the run, and its tokens count.
    const run = agentMessages().find((m) => runner.steps(m.runId!).some((s) => s.name === 'summarize'))!;
    expect(runner.steps(run.runId!)[0]).toMatchObject({ name: 'summarize', status: 'ok', iteration: 0 });
    expect(run.usage!.inputTokens).toBe(110);
  });

  it('leaves older messages out if summarizing fails', async () => {
    longRunner();
    await makeAgent('coder');
    fake.script = async (request) => {
      if (request.system.startsWith('You summarize')) throw new ProviderError('Rate limited.');
      request.onText('ok');
      return { stopReason: 'end' };
    };
    for (let i = 1; i <= 7; i++) await say(`@coder message ${i} ${'x'.repeat(60)}`);
    expect(agentMessages().every((m) => m.status === 'complete')).toBe(true);
    expect(app.summary(conversationId)).toBeNull();
    const last = fake.requests.at(-1)!;
    expect(JSON.stringify(last.messages)).not.toContain('message 1 ');
    const failed = agentMessages().flatMap((m) => runner.steps(m.runId!)).find((s) => s.name === 'summarize')!;
    expect(failed).toMatchObject({ status: 'error', detail: 'Left out instead: Rate limited.' });
  });
});

describe('images', () => {
  const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);

  it('stores attached images and sends them to the model', async () => {
    await makeAgent('vision');
    const sent = app.sendUserMessage(conversationId, '@vision what is this?', [{ name: 'shot.png', data: png(1) }]);
    await runner.idle();
    expect(sent.attachments).toEqual([{ id: expect.any(String), name: 'shot.png', mime: 'image/png', size: 9 }]);
    expect(app.listMessages(conversationId).messages[0]!.attachments).toEqual(sent.attachments);
    expect(app.attachment(sent.attachments[0]!.id)).toEqual({ mime: 'image/png', data: png(1) });
    expect(fake.requests[0]!.messages).toEqual([
      { role: 'user', content: '@vision what is this?', images: [{ mime: 'image/png', data: Buffer.from(png(1)).toString('base64') }] }
    ]);
  });

  it('accepts a message with only an image, and checks what it is given', async () => {
    const agent = await makeAgent('vision');
    expect(app.sendUserMessage(conversationId, '  ', [{ name: 'a.png', data: png(2) }]).content).toBe('');
    expect(() => app.sendUserMessage(conversationId, 'hi', [{ name: 'notes.txt', data: new TextEncoder().encode('hello') }])).toThrow(
      'notes.txt is not a PNG, JPEG, GIF or WebP image.'
    );
    expect(() => app.sendUserMessage(conversationId, 'hi', Array.from({ length: 5 }, (_, i) => ({ name: `${i}.png`, data: png(i) })))).toThrow(
      'Attach at most 4 images'
    );
    expect(() => app.sendUserMessage(conversationId, '', [])).toThrow('Message cannot be empty.');
    await runner.idle();
  });

  it('sends only the newest images and names the older ones', async () => {
    await makeAgent('vision');
    for (let i = 0; i < 4; i++) {
      app.sendUserMessage(conversationId, `@vision look ${i}`, [
        { name: `a${i}.png`, data: png(i) },
        { name: `b${i}.png`, data: png(i + 10) }
      ]);
      await runner.idle();
    }
    const messages = fake.requests.at(-1)!.messages as { role: string; content: string; images?: unknown[] }[];
    expect(messages.flatMap((m) => m.images ?? [])).toHaveLength(6);
    expect(messages[0]!.content).toBe('[images: a0.png, b0.png]\n@vision look 0');
    expect(messages[0]!.images).toBeUndefined();
  });

  it('hints that a model may not read images when the request fails', async () => {
    await makeAgent('vision');
    fake.script = async () => {
      throw new ProviderError('Bad request: invalid content type image_url.');
    };
    app.sendUserMessage(conversationId, '@vision see', [{ name: 'a.png', data: png(1) }]);
    await runner.idle();
    expect(agentMessages()[0]!.error).toBe(
      'Bad request: invalid content type image_url. (If this model cannot read images, ask an agent with a vision model.)'
    );
  });
});

describe('agent settings', () => {
  it('validates names and keeps them unique regardless of case', async () => {
    await makeAgent('coder');
    await expect(makeAgent('Coder')).rejects.toThrow(/already an agent named @coder in this department/);
    await expect(makeAgent('2fast')).rejects.toThrow(UserError);
    await expect(makeAgent('has space')).rejects.toThrow(UserError);
    expect((await makeAgent('@qa-bot')).name).toBe('qa-bot');
  });

  it('defaults to full file access and checks the step limit', async () => {
    expect(await makeAgent('coder')).toMatchObject({ toolAccess: 'write', maxSteps: 25 });
    await expect(makeAgent('bad', { maxSteps: 0 })).rejects.toThrow(/Max steps/);
    await expect(makeAgent('bad2', { maxSteps: 2.5 })).rejects.toThrow(/Max steps/);
  });

  it('leaves an agent without a provider when its provider is removed', async () => {
    const agent = await makeAgent('coder');
    await providers.remove(agent.providerId!);
    expect(agentService.agents.get(agent.id)!.providerId).toBeNull();
  });

  it('only uses general providers and those of its own workspace', async () => {
    const [own] = app.workspaces.list();
    const folder = fs.mkdtempSync(path.join(tmp, 'other-'));
    const other = app.addWorkspace(folder);
    const general = await providers.create({ kind: 'anthropic', name: 'General', apiKey: 'k1' });
    const mine = await providers.create({ workspaceId: own!.id, kind: 'anthropic', name: 'Mine', apiKey: 'k2' });
    const theirs = await providers.create({ workspaceId: other.id, kind: 'anthropic', name: 'Theirs', apiKey: 'k3' });
    expect([general, mine, theirs].map((p) => p.workspaceId)).toEqual([null, own!.id, other.id]);

    await makeAgent('a', { providerId: general.id });
    const b = await makeAgent('b', { providerId: mine.id });
    await expect(makeAgent('c', { providerId: theirs.id })).rejects.toThrow('The provider Theirs belongs to another workspace.');
    expect(() => agentService.update(b.id, { providerId: theirs.id })).toThrow(/another workspace/);
    await expect(providers.create({ workspaceId: 'missing', kind: 'anthropic', name: 'X' })).rejects.toThrow('Workspace not found.');
  });

  it('lists the agents of one workspace, and removes them with their department', async () => {
    const workspaceId = app.workspaces.list()[0]!.id;
    const general = conversationId;
    await makeAgent('zoe');
    conversationId = app.createConversation(workspaceId, 'Backend').id;
    await makeAgent('adam');
    expect(agentService.list(workspaceId).map((a) => a.name)).toEqual(['adam', 'zoe']);
    expect(agentService.list(null)).toEqual([]);
    app.deleteConversation(conversationId);
    expect(agentService.list(workspaceId).map((a) => a.conversationId)).toEqual([general]);
  });

  it('removing an agent takes it out of its department but keeps its messages', async () => {
    const coder = await makeAgent('coder');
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

  it('deletes the keys of a removed workspace, and only those', async () => {
    const workspaceId = app.workspaces.list()[0]!.id;
    const general = await providers.create({ kind: 'openai', name: 'General', apiKey: 'k1' });
    const own = await providers.create({ workspaceId, kind: 'openai', name: 'Own', apiKey: 'k2' });
    const services = new AppServices(db, events, { beforeWorkspaceRemoved: (id) => void providers.forgetWorkspace(id) });
    services.removeWorkspace(workspaceId);
    await vi.waitFor(() => expect(secrets.values.has(providerSecretId(own.id))).toBe(false));
    expect((await providers.list()).map((p) => p.id)).toEqual([general.id]);
    expect(secrets.values.get(providerSecretId(general.id))).toBe('k1');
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

describe('departments working together', () => {
  /** Each agent answers from its own list of texts; 'ok' when it runs out. */
  const script = (texts: Record<string, string[]>): Script => async (request) => {
    const name = /You are @(\S+?),/.exec(request.system)![1]!;
    request.onText(texts[name]?.shift() ?? 'ok');
    return { stopReason: 'end', usage: { inputTokens: 900, outputTokens: 100 } };
  };
  const workspaceId = () => app.workspaces.list()[0]!.id;
  const room = (id: string) =>
    app.listMessages(id).messages.map((m) => {
      const who = m.authorKind === 'agent' ? `@${m.authorName}` : m.authorKind;
      return `${who}${m.from ? ` <${m.from.department}>` : ''}: ${m.content}`;
    });
  const order = () => fake.requests.map((r) => /You are @(\S+?),/.exec(r.system)![1]!);
  let general: string;
  let backend: string;

  beforeEach(async () => {
    general = conversationId;
    await makeAgent('ali');
    backend = app.createConversation(workspaceId(), 'Backend API').id;
    conversationId = backend;
    await makeAgent('veli', { description: 'APIs' });
    await makeAgent('can');
    conversationId = general;
  });

  it("sends an agent's whole message to a department and brings the answer back to it", async () => {
    fake.script = script({ ali: ['Working on login. #backend api which fields does it return?', 'Thanks to that, login is done.'], veli: ['id and name.'] });
    await say('Build the login');

    expect(order()).toEqual(['ali', 'veli', 'ali']);
    expect(room(general)).toEqual([
      'user: Build the login',
      '@ali: Working on login. #backend api which fields does it return?',
      'system <Backend API>: Sent to @veli in #Backend API.',
      '@veli <Backend API>: id and name.',
      '@ali: Thanks to that, login is done.'
    ]);
    expect(room(backend)).toEqual(['@ali <General>: Working on login. #backend api which fields does it return?', '@veli: id and name.']);
    const [, veli, ali] = fake.requests;
    // The whole chat goes along by default; the message itself comes last.
    expect(veli!.messages).toEqual([
      {
        role: 'user',
        content:
          'The whole chat in #General, so you know what its message to you is about. Those messages are not addressed to you:\n<chat>\n[User]: Build the login\n</chat>\n\n' +
          '[@ali from #General]: Working on login. #backend api which fields does it return?'
      }
    ]);
    expect(veli!.system).toContain('You are answering @ali of #General.');
    expect(ali!.messages.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining('[@veli from #Backend API]: id and name.') });
    expect(ali!.system).toContain('- #Backend API: @veli (APIs), @can');
  });

  it('asks the named agent, or the one chosen to answer for the department', async () => {
    const can = agentService.members(backend)[1]!;
    fake.script = script({ ali: ['#Backend API @can, look please', 'done', '#Backend API look please', 'done'] });
    await say('one');
    expect(order()).toEqual(['ali', 'can', 'ali']);
    app.setContact(backend, can.id);
    await say('two');
    expect(order().slice(3)).toEqual(['ali', 'can', 'ali']);
    expect(() => app.setContact(general, can.id)).toThrow(/not found in this department/);
    agentService.remove(can.id);
    expect(app.conversations.get(backend)!.contactAgentId).toBeNull();
  });

  it('lets the user ask another department, with the answer shown where it was asked', async () => {
    fake.script = script({ veli: ['It is ready.'] });
    await say('#Backend API is the login ready?');
    expect(order()).toEqual(['veli']); // the own department's agent wasn't addressed
    expect(room(general)).toEqual(['user: #Backend API is the login ready?', 'system <Backend API>: Sent to @veli in #Backend API.', '@veli <Backend API>: It is ready.']);
    expect(room(backend)[0]).toBe('user <General>: #Backend API is the login ready?');
  });

  it('waits for every department, and answers whoever asked first through all of them', async () => {
    conversationId = app.createConversation(workspaceId(), 'Design').id;
    await makeAgent('ece');
    const data = app.createConversation(workspaceId(), 'Data').id;
    conversationId = data;
    await makeAgent('dan');
    conversationId = general;
    // ali asks two; veli first consults its colleague can, who asks a third department.
    fake.script = script({
      ali: ['#Backend API and #Design: ready?', 'All ready.'],
      veli: ['@can do you know?'],
      can: ['#Data is the table there?', 'Backend is ready.'],
      dan: ['Yes.'],
      ece: ['Design is ready.']
    });
    await say('Are we ready?');
    expect(order().filter((n) => n === 'ali')).toHaveLength(2);
    expect(order().at(-1)).toBe('ali');
    const seen = fake.requests.at(-1)!.messages.at(-1) as { content: string };
    expect(seen.content).toContain('[@can from #Backend API]: Backend is ready.');
    expect(seen.content).toContain('[@ece from #Design]: Design is ready.');
    expect(room(general).at(-1)).toBe('@ali: All ready.');
    expect(room(data)).toEqual(['@can <Backend API>: #Data is the table there?', '@dan: Yes.']);
  });

  it('tells the asking department when no answer comes, without asking again', async () => {
    fake.script = async (request) => {
      if (request.system.includes('You are @veli')) throw new ProviderError('Rate limited.');
      request.onText('#Backend API ready?');
      return { stopReason: 'end' };
    };
    await say('Go');
    expect(fake.requests).toHaveLength(2);
    expect(room(general).at(-1)).toBe('system <Backend API>: @veli in #Backend API did not finish: Rate limited.');

    app.createConversation(workspaceId(), 'Empty');
    await say('#Empty hello');
    expect(room(general).at(-1)).toBe('system <Empty>: #Empty has no agents yet, so nobody there can answer.');
    expect(fake.requests).toHaveLength(2);
  });

  it('tells agents tokens and speed, but nothing about money', async () => {
    const refusal = 'OpenRouter error 402: You can only afford 120 tokens. Add more credits.';
    fake.script = async (request) => {
      if (request.system.includes('You are @veli')) throw new ProviderError(refusal);
      await new Promise((r) => setTimeout(r, 20));
      request.onText(fake.requests.length === 1 ? '#Backend API ready?' : 'ok');
      return { stopReason: 'end', usage: { inputTokens: 900, outputTokens: 100 } };
    };
    await say('Go');
    expect(room(general).at(-1)).toContain('can only afford'); // the user sees why
    fake.script = async (request, n) => {
      if (n === 3) return { stopReason: 'tool_use', toolCalls: [{ id: 'r', name: 'read_department', input: { department: 'Backend API' } }] };
      request.onText('ok');
      return { stopReason: 'end' };
    };
    await say('And now?');
    const seen = JSON.stringify(fake.requests.slice(2));
    expect(seen).toContain('@veli in #Backend API did not finish.');
    expect(seen).not.toMatch(/afford|credits|costs|today in this project/);
    expect(fake.requests[2]!.system).toMatch(/Your last model call: [\d.]+ tokens\/second\./);
  });

  it('stops everything in the workspace, including what would have followed', async () => {
    fake.script = async (request, n) => {
      if (n > 1) return hangAfter('working')(request, n);
      request.onText('#Backend API ready?');
      return { stopReason: 'end' };
    };
    app.sendUserMessage(general, 'Go');
    await vi.waitFor(() => expect(runner.activeReplies(workspaceId())).toMatchObject([{ agentName: 'veli', conversationId: backend, needsApproval: false }]));
    await vi.waitFor(() => expect(fake.requests).toHaveLength(2));
    runner.cancelWorkspace(workspaceId());
    await runner.idle();
    expect(fake.requests).toHaveLength(2);
    expect(runner.activeReplies(workspaceId())).toEqual([]);
  });

  it('starts the agent a task is given to, and brings the result back', async () => {
    const calls = [
      { id: 't1', name: 'create_task', input: { title: 'Add login endpoint', notes: 'POST /login', assignee: '#Backend API @can', due: '2030-01-02 15:30' } },
      { id: 't2', name: 'create_task', input: { title: 'Mine', assignee: '@ali', due: 'tomorrow' } },
      { id: 't3', name: 'create_task', input: { title: 'Mine', assignee: '@ali' } }
    ];
    fake.script = async (request, n) => {
      if (n === 1) return { stopReason: 'tool_use', toolCalls: calls };
      request.onText(n === 2 ? 'Gave it to Backend.' : n === 3 ? 'Endpoint added.' : 'All done.');
      return { stopReason: 'end' };
    };
    await say('Plan the login');
    expect(order()).toEqual(['ali', 'ali', 'can', 'ali']);
    expect(room(backend)).toEqual(['@ali <General>: @can please work on task #1: Add login endpoint (due 2030-01-02 15:30)\nPOST /login', '@can: Endpoint added.']);
    expect(room(general).slice(-2)).toEqual(['@can <Backend API>: Endpoint added.', '@ali: All done.']);
    expect(tasks.list(workspaceId())[0]!.dueAt).toBe(new Date(2030, 0, 2, 15, 30).toISOString());
    expect(fake.requests[2]!.system).toContain('#1 [to do] Add login endpoint (@can, due 2030-01-02 15:30)');
    const results = (fake.requests[1]!.messages.at(-1) as { results: { content: string }[] }).results;
    expect(results[1]!.content).toBe('"tomorrow" is not a time. Write it as YYYY-MM-DD HH:MM.');
  });

  it('starts a colleague once when it is both given a task and mentioned', async () => {
    conversationId = backend;
    fake.script = async (request, n) => {
      if (n === 1) return { stopReason: 'tool_use', toolCalls: [{ id: 't', name: 'create_task', input: { title: 'Check', assignee: '@can' } }] };
      request.onText(n === 2 ? '@can please check.' : 'ok');
      return { stopReason: 'end' };
    };
    await say('@veli go');
    expect(order()).toEqual(['veli', 'veli', 'can', 'veli']);
  });

  it("reads another department's room on request", async () => {
    fake.script = script({ veli: ['The key is in config.ts.'] });
    conversationId = backend;
    await say('@veli where is the key?');
    conversationId = general;
    fake.requests.length = 0;
    fake.script = async (request, n) => {
      if (n === 1)
        return {
          stopReason: 'tool_use',
          toolCalls: [
            { id: 'a', name: 'read_department', input: { department: '#backend api' } },
            { id: 'b', name: 'read_department', input: { department: 'Nope' } }
          ]
        };
      request.onText('Found it.');
      return { stopReason: 'end' };
    };
    await say('Where is the key?');
    const results = (fake.requests[1]!.messages.at(-1) as { results: { content: string }[] }).results;
    expect(results[0]!.content).toMatch(/^Latest messages in #Backend API, oldest first:\n\n\[User, .+\]: @veli where is the key\?\n\n\[@veli, .+\]: The key is in config\.ts\.$/);
    expect(results[1]!.content).toBe('There is no other department #Nope. There are: #Backend API.');
  });

  it('gives a rule to all departments or one, with the message it is about', async () => {
    fake.script = script({ ali: ['A very long answer.'] });
    await say('Hi');
    const about = agentMessages()[0]!;
    const rules = new WorkspaceRules(db, events);
    rules.add(workspaceId(), { text: 'Shorter than this, please.', messageId: about.id });
    rules.add(workspaceId(), { text: 'Always write tests.', conversationId: backend });
    fake.script = reply('ok');
    await say('What I write in a chat is no rule');
    conversationId = backend;
    await say('@can hi');
    const [ali, can] = fake.requests.slice(-2).map((r) => r.system!);
    expect(ali).toMatch(/Company rules, set by the user\.[^\n]+\n1\. Shorter than this, please\.\n   \(Written about the message of @ali: "A very long answer\."\)$/);
    expect(can).toMatch(/\n1\. Shorter than this, please\.\n[^\n]+\n2\. Always write tests\.$/);
    expect(rules.list(workspaceId())).toHaveLength(2);
    expect(fake.requests[0]!.tools!.map((t) => t.name)).not.toContain('save_rule');

    // The message stays with its rule when its department is deleted; the department's own rules go.
    app.deleteConversation(general);
    expect(rules.list(workspaceId())[0]!.about).toEqual({ messageId: about.id, author: '@ali', text: 'A very long answer.' });
    app.deleteConversation(backend);
    expect(rules.list(workspaceId())).toHaveLength(1);
    expect(() => rules.add(workspaceId(), { text: 'x', messageId: 'nope' })).toThrow('The message was not found.');
    expect(() => rules.add(workspaceId(), { text: 'x', conversationId: 'nope' })).toThrow('Department not found.');
    expect(() => rules.add(workspaceId(), { text: 'at most 5 tokens per message' })).toThrow('at least 20 tokens');
  });

  it('cuts messages off at the limit, and ends a call that goes far beyond it', async () => {
    const rules = new WorkspaceRules(db, events);
    rules.add(workspaceId(), { text: 'En fazla 250 token yazın', conversationId: general });
    let stopped = false;
    fake.script = async (request) => {
      for (let i = 0; i < 1000; i++) {
        if (request.signal?.aborted) {
          stopped = true;
          throw new Error('aborted');
        }
        request.onText('word ');
      }
      return { stopReason: 'end' };
    };
    await say('Tell me everything');
    const [message] = agentMessages();
    expect(message).toMatchObject({ status: 'complete', error: 'Cut off at your limit of 250 tokens per message.' });
    expect(message!.content).toMatch(/^word (word )+word…$/);
    expect(message!.content.length).toBeGreaterThan(900);
    expect(message!.content.length).toBeLessThanOrEqual(1000);
    expect(stopped).toBe(true);
    expect(message!.usage!.outputTokens).toBeGreaterThan(400); // what was written counts, seen or not
    expect(fake.requests[0]!.system).toContain('at most 250 tokens');

    // Only that department has the limit.
    conversationId = backend;
    await say('@can everything');
    expect(app.listMessages(backend).messages.at(-1)!.content.length).toBeGreaterThan(4000);
  });

  it("keeps tool calls and the final words of a reply within the limit", async () => {
    new WorkspaceRules(db, events).add(workspaceId(), { text: 'at most 20 tokens per message' });
    fake.script = async (request, n) => {
      request.onText(n === 1 ? 'First I look at every file of the project, one after the other, slowly.' : 'Done: a.txt is written.');
      return n === 1
        ? { stopReason: 'tool_use', toolCalls: [{ id: 'w', name: 'write_file', input: { path: 'a.txt', content: 'x '.repeat(500) } }] }
        : { stopReason: 'end' };
    };
    await say('Write it');
    expect(agentMessages()[0]).toMatchObject({ content: 'Done: a.txt is written.', status: 'complete', error: null });
    expect(agentMessages()[0]!.changeSetId).not.toBeNull();
  });

  it('sends as much of a chat to another department as the user allows', async () => {
    await say('First thing');
    await say('Second thing');
    const sent = async () => {
      fake.requests.length = 0;
      fake.script = script({ ali: ['#Backend API ready?'] });
      await say('Go');
      return (fake.requests[1]!.messages[0] as { content: string }).content;
    };
    const rules = new WorkspaceRules(db, events);
    expect(await sent()).toMatch(/^The whole chat in #General[^]+\[User\]: First thing[^]+\[User\]: Second thing[^]+\[User\]: Go\n<\/chat>/);
    rules.add(workspaceId(), { text: 'Send at most 10 tokens of the chat' });
    const part = await sent();
    expect(part).toMatch(/^The newest part of the chat in #General \(\d+ older messages left out\)/);
    expect(part).not.toContain('First thing');
    rules.add(workspaceId(), { text: 'Send 0 tokens of the chat', conversationId: general });
    expect(await sent()).not.toContain('<chat>');
    expect(fake.requests[0]!.system).toContain('They get only your message');
  });

  it("sends the newest part when a whole chat is too long for the answering agent's model", async () => {
    await say(`Oldest. ${'x'.repeat(20_000)}`);
    fake.requests.length = 0;
    fake.script = async (request) => {
      if (request.system.includes('You are @veli') && JSON.stringify(request.messages).length > 5000) {
        throw new ProviderError("OpenRouter error 400: This endpoint's maximum context length is 1000 tokens.");
      }
      request.onText(request.system.includes('You are @veli') ? 'Yes.' : fake.requests.length === 1 ? '#Backend API ready?' : 'ok');
      return { stopReason: 'end' };
    };
    await say('Go');
    expect(room(general).at(-2)).toBe('@veli <Backend API>: Yes.');
    expect(room(backend)).toContain("system: The whole chat of #General is too long for @veli's model (fake-small), so only its newest part was sent.");
    expect(JSON.stringify(fake.requests.at(-2)!.messages)).toContain('[User]: Go');
  });

  it('enforces the token limit over all departments', async () => {
    const rules = new WorkspaceRules(db, events);
    const limit = rules.add(workspaceId(), { text: 'At most 2,500 tokens per request' });
    // 1000 tokens a reply: ali, veli, ali reach it; the next hand-over doesn't happen.
    fake.script = script({ ali: ['#Backend API one', '#Backend API two', '#Backend API three'] });
    await say('Go');
    expect(order()).toEqual(['ali', 'veli', 'ali']);
    expect(room(general).at(-1)).toBe(
      'system: This request used 3,000 of the 2,500 tokens you allow, so the agents stopped here. Write again to continue, or change the rule in the Workspace tab.'
    );
    // A new message starts from zero, and agents are told what the one before used.
    rules.remove(limit.id);
    fake.script = reply('ok');
    await say('Hi');
    expect(fake.requests.at(-1)!.system).toContain("0 so far for the user's current request, 3,000 for the one before it here.");
    expect(runner.usage(workspaceId())).toMatchObject({
      today: { inputTokens: 2710, outputTokens: 301 },
      departments: [{ title: 'General' }, { title: 'Backend API' }]
    });
  });

  it('makes an agent sum up before a long reply passes the limit', async () => {
    new WorkspaceRules(db, events).add(workspaceId(), { text: 'At most 5k tokens per request' });
    fake.script = async (request, n) => {
      if (request.toolChoice === 'none') {
        request.onText('Summary.');
        return { stopReason: 'end', usage: { inputTokens: 1000, outputTokens: 0 } };
      }
      // No usage reported on the first call: it is estimated, not ignored.
      return { stopReason: 'tool_use', toolCalls: [{ id: `t${n}`, name: 'list_files', input: {} }], usage: n === 1 ? null : { inputTokens: 1000, outputTokens: 0 } };
    };
    await say('Explore');
    expect(fake.requests.at(-1)!.toolChoice).toBe('none');
    expect(fake.requests.length).toBeLessThanOrEqual(5); // never more than the limit allows
    expect(agentMessages()[0]).toMatchObject({ status: 'complete', content: 'Summary.' });
    expect(room(general).at(-1)).toContain('the agents stopped here');
  });

  it("shows other departments' unapproved files as waiting, without mixing them in", async () => {
    const root = app.workspaces.list()[0]!.rootPath;
    fs.writeFileSync(path.join(root, 'shared.txt'), 'old line\n');
    const use = (...calls: [string, object][]): Script => async (request, n) => {
      if (n === 1) return { stopReason: 'tool_use', toolCalls: calls.map(([name, input], i) => ({ id: `c${i}`, name, input })) };
      request.onText('ok');
      return { stopReason: 'end' };
    };
    const results = () => (fake.requests[1]!.messages.at(-1) as { results: { content: string }[] }).results.map((r) => r.content);
    conversationId = backend;
    fake.script = use(['write_file', { path: 'docs/api.md', content: 'GET /todos' }], ['write_file', { path: 'shared.txt', content: 'their line\n' }]);
    await say('@veli write the API');

    conversationId = general;
    fake.requests.length = 0;
    fake.script = use(
      ['list_files', { path: '.' }],
      ['list_files', { path: 'docs' }],
      ['read_file', { path: 'docs/api.md' }],
      ['read_file', { path: 'shared.txt' }],
      ['read_file', { path: 'shared.txt', department: '#backend api' }],
      ['read_file', { path: 'docs' }],
      ['read_file', { path: 'docs/api.md', department: 'Nope' }],
      ['search_files', { query: 'todos' }],
      ['edit_file', { path: 'docs/api.md', old_text: 'GET', new_text: 'PUT' }],
      ['edit_file', { path: 'shared.txt', old_text: 'old', new_text: 'my' }]
    );
    await say('Look around');
    const [root_, docs, api, shared, theirs, folder, nope, search, edit, clash] = results();
    const waiting = 'Waiting for approval in other departments, not in the project yet:\n';
    expect(root_).toContain(`shared.txt\n\n${waiting}docs/api.md (#Backend API, new)\nshared.txt (#Backend API, changed)`);
    expect(docs).toBe(`${waiting}docs/api.md (#Backend API, new)`);
    expect(api).toBe("(The version of #Backend API, which waits for the user's approval and is not in the project yet.)\nGET /todos");
    expect(shared).toMatch(/^\(Also waiting for approval: #Backend API has another version[^\n]+\)\nold line\n$/);
    expect(theirs).toMatch(/\ntheir line\n$/);
    expect(folder).toContain('does not exist');
    expect(nope).toBe('#Nope has no version of "docs/api.md" waiting for approval.');
    expect(search).toBe('docs/api.md (#Backend API, waiting for approval):1: GET /todos');
    expect(edit).toContain('it waits for approval in #Backend API');
    expect(clash).toContain('#Backend API also changed this file');

    // Nothing of theirs ends up in this department's own changes, or on disk.
    const own = changeSets.pendingFiles(general);
    expect(own.map((f) => [f.path, f.after])).toEqual([['shared.txt', 'my line\n']]);
    expect(fs.existsSync(path.join(root, 'docs'))).toBe(false);

    // Once rejected, they are gone for the others too.
    changeSets.reject(changeSets.repository.pendingForConversation(backend)!.id);
    fake.requests.length = 0;
    fake.script = use(['read_file', { path: 'docs/api.md' }]);
    await say('Again');
    expect(results()).toEqual(['"docs/api.md" does not exist.']);
  });
});
