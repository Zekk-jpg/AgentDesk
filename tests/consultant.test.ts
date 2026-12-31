import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ConsultantMessage, PlanDecision, PlanReview } from '../src/shared/domain';
import { planParts } from '../src/shared/planParts';
import { onlyId, type ModelInfo } from '../src/main/providers/modelInfo';
import { limitIn } from '../src/shared/ruleLimit';
import { migrate } from '../src/main/db/migrations';
import { openSqlite, type Db } from '../src/main/db/sqlite';
import type { ChatProvider, ChatRequest, ChatResult } from '../src/main/providers';
import { AgentService } from '../src/main/services/agentService';
import { AppServices } from '../src/main/services/appServices';
import { ConsultantService } from '../src/main/services/consultantService';
import { RecordingEventSink } from '../src/main/services/events';
import { ProviderService } from '../src/main/services/providerService';
import { TaskService } from '../src/main/services/taskService';
import { WorkspaceRules } from '../src/main/services/workspaceRules';

type Turn = string | [tool: string, input: unknown] | ((request: ChatRequest) => Promise<ChatResult>);

/** Answers each model call with the next turn: text, or a tool call. */
class Scripted implements ChatProvider {
  turns: Turn[] = [];
  readonly requests: ChatRequest[] = [];
  async chat(request: ChatRequest): Promise<ChatResult> {
    this.requests.push({ ...request, messages: structuredClone(request.messages) });
    const turn = this.turns.shift() ?? 'ok';
    if (typeof turn === 'function') return turn(request);
    const usage = { inputTokens: 100, outputTokens: 10 };
    if (typeof turn !== 'string') return { stopReason: 'tool_use', text: '', toolCalls: [{ id: `c${this.requests.length}`, name: turn[0], input: turn[1] }], usage };
    request.onText(turn);
    return { stopReason: 'end', text: turn, toolCalls: [], usage };
  }
  async listModels() {
    return ['big-model', 'small-model', 'small-model:batch'];
  }
  details: ModelInfo[] | null = null;
  async describeModels() {
    return this.details ?? (await this.listModels()).map(onlyId);
  }
  /** What the model was told the last tool call gave. */
  lastResult(): string {
    return (this.requests.at(-1)!.messages.at(-1) as { results: { content: string }[] }).results[0]!.content;
  }
}

let db: Db;
let tmp: string;
let model: Scripted;
let catalogue: ModelInfo[] = [];
let events: RecordingEventSink;
let providers: ProviderService;
let agents: AgentService;
let app: AppServices;
let rules: WorkspaceRules;
let consultant: ConsultantService;

const start = () =>
  new ConsultantService(
    db,
    events,
    { services: app, agents, providers, catalogue: { models: async () => catalogue }, rules, tasks: new TaskService(db, events), usage: () => ({ departments: [{ title: 'Backend', usage: { inputTokens: 1000, outputTokens: 234 } }] }) },
    1
  );

beforeEach(async () => {
  db = openSqlite(':memory:');
  migrate(db);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-consultant-'));
  events = new RecordingEventSink();
  model = new Scripted();
  const secrets = new Map<string, string>();
  providers = new ProviderService(
    db,
    {
      get: async (id) => secrets.get(id) ?? null,
      set: async (id, value) => void secrets.set(id, value),
      has: async (id) => secrets.has(id),
      delete: async (id) => void secrets.delete(id)
    },
    events,
    () => model
  );
  agents = new AgentService(db, events);
  app = new AppServices(db, events);
  rules = new WorkspaceRules(db, events);
  consultant = start();
  const general = await providers.create({ kind: 'openai', name: 'Router', apiKey: 'secret-key' });
  consultant.setSettings({ providerId: general.id, model: 'big-model' });
});

afterEach(async () => {
  consultant.shutdown();
  await consultant.idle();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const agent = (name: string, extra: object = {}) => ({
  name,
  description: `${name} role`,
  instructions: `Do ${name} work.`,
  provider: 'Router',
  model: 'small-model',
  file_access: 'write',
  reason: `Nobody else does ${name} work.`,
  benchmark: 'coding',
  min_score: 36,
  ...extra
});

const shop = {
  summary: 'A small team for a shop.',
  company_name: 'Shop',
  new_departments: [
    { name: 'Backend', purpose: 'API', contact: 'lead', agents: [agent('coder', { can_run_commands: true }), agent('lead')] },
    { name: 'Frontend', purpose: 'Screens', agents: [agent('ui')] }
  ],
  communication: [{ from: 'Frontend', to: 'Backend', about: 'the API contract' }],
  rules: [{ text: 'At most 250 tokens per message.' }, { text: 'Write tests.', department: 'Backend' }]
};

async function ask(workspaceId: string | null, text: string, ...turns: Turn[]): Promise<ConsultantMessage> {
  model.turns = turns;
  consultant.send(workspaceId, text);
  await consultant.idle();
  return consultant.list(workspaceId).at(-1)!;
}

const all = { rules: [0, 1], models: [] };

/** Reviews a plan: accepts every part but those of the named agents. */
function decide(message: ConsultantMessage, declined: string[] = [], more: Partial<PlanReview> = {}): void {
  const parts = Object.fromEntries(planParts(message.plan!).map((p) => [p.key, (declined.includes(p.agent ?? '') ? 'declined' : 'accepted') as PlanDecision]));
  consultant.review(message.id, { parts, rules: [], models: [], ...more });
}

/** Accepts all parts of a plan, with only these rules, and sets it up. */
function setUp(id: string, { rules: wanted, models }: { rules: number[]; models: PlanReview['models'] }, folder?: string) {
  const message = [...consultant.list(null), ...app.workspaces.list().flatMap((w) => consultant.list(w.id))].find((m) => m.id === id)!;
  if (message.planStatus === 'pending') decide(message, [], { rules: wanted, models });
  return consultant.apply(id, folder);
}

/** Sets up the shop and returns its workspace id. */
async function setUpShop(): Promise<string> {
  const answer = await ask(null, 'A shop', ['propose_plan', shop], 'Here it is.');
  return setUp(answer.id, all, tmp).id;
}

describe('consultant', () => {
  it('proposes a company, and nothing exists until the user sets it up', async () => {
    const answer = await ask(null, 'I want a shop', ['list_models', { provider: 'router', search: 'SMALL' }], ['propose_plan', shop], 'Here it is.');
    expect(model.requests[1]!.messages.at(-1)).toMatchObject({ results: [{ content: 'small-model', isError: false }] });
    expect(answer).toMatchObject({ role: 'consultant', content: 'Here it is.', status: 'complete', planStatus: 'pending', usage: { inputTokens: 300, outputTokens: 30 } });
    expect(app.workspaces.list()).toEqual([]);
    expect(consultant.needsFolder(answer.id)).toBe(true);
    expect(() => setUp(answer.id, all)).toThrow('Choose a folder');

    const general = (await providers.list())[0]!;
    const workspace = setUp(
      answer.id,
      { rules: [1], models: [{ department: 'Frontend', agent: 'ui', providerId: general.id, model: 'big-model' }] },
      tmp
    );
    expect(workspace).toMatchObject({ name: 'Shop', rootPath: tmp });
    const departments = app.conversations.listByWorkspace(workspace.id);
    expect(departments.map((d) => d.title)).toEqual(['Backend', 'Frontend']); // no leftover General
    const [backend, frontend] = departments.map((d) => agents.members(d.id));
    expect(backend).toMatchObject([
      { name: 'coder', canRunCommands: true, toolAccess: 'write', model: 'small-model', systemPrompt: 'Do coder work.' },
      { name: 'lead', canRunCommands: false }
    ]);
    expect(departments[0]!.contactAgentId).toBe(backend![1]!.id);
    expect(frontend).toMatchObject([{ name: 'ui', model: 'big-model', systemPrompt: 'Do ui work.\n\nWorking with other departments:\n- #Backend: the API contract' }]);
    // Only the rule the user accepted became one.
    expect(rules.list(workspace.id)).toMatchObject([{ text: 'Write tests.', conversationId: departments[0]!.id, createdBy: 'you' }]);

    // The chat goes on as the company's; the plan can't be set up twice.
    expect(consultant.list(null)).toEqual([]);
    expect(consultant.list(workspace.id).map((m) => [m.role, m.planStatus])).toEqual([['user', null], ['consultant', 'applied'], ['note', null]]);
    expect(consultant.list(workspace.id).at(-1)!.content).toBe('The plan was set up: 2 new departments, 3 new agents, 1 new rule.');
    expect(() => setUp(answer.id, all, tmp)).toThrow('already set up');
  });

  it('sends a plan with mistakes back to the model instead of showing it', async () => {
    const bad = {
      ...shop,
      new_departments: [
        { name: 'Backend', purpose: '', contact: 'nobody', agents: [agent('ayşe'), agent('a', { provider: 'Other' }), agent('b', { model: 'made-up' }), agent('B')] },
        { name: '#backend', purpose: '', agents: [agent('x', { file_access: 'read', can_run_commands: true })] }
      ],
      communication: [{ from: 'Frontend', to: 'Sales', about: 'x' }],
      rules: [{ text: 'At most 5 tokens per message.' }]
    };
    const answer = await ask(null, 'A shop', ['propose_plan', bad], 'Sorry.');
    const problems = model.lastResult();
    for (const part of [
      '"ayşe" can\'t be an agent name',
      'no provider "Other"',
      'Router has no model "made-up"',
      'would be called @B',
      'would be called "backend"',
      '@nobody is not an agent of #Backend',
      '@x in #backend can only run commands',
      '#Frontend gets no new agents',
      'no department "Sales"',
      'needs at least 20 tokens'
    ]) {
      expect(problems).toContain(part);
    }
    expect(answer).toMatchObject({ plan: null, planStatus: null, content: 'Sorry.' });
  });

  it('knows an existing company and changes it only through a plan', async () => {
    const id = await setUpShop();
    await ask(id, 'How is it going?', 'Fine.');
    const { system, tools } = model.requests.at(-1)!;
    for (const part of ['"Shop", which exists', '- #Backend (contact: @lead); used 1,234 tokens', '@coder: coder role; small-model from Router; can read and change files, can ask to run commands', 'At most 250 tokens per message.', 'Write tests. (only #Backend)', '(set up by the user)']) {
      expect(system).toContain(part);
    }
    expect(system).not.toContain('secret-key');
    expect(tools!.map((t) => t.name)).toEqual(['list_benchmarks', 'list_models', 'read_instructions', 'propose_plan']);

    const answer = await ask(
      id,
      'Change it',
      ['read_instructions', { department: '#backend', agent: '@coder' }],
      [
        'propose_plan',
        {
          summary: 'Changes',
          rename_departments: [{ department: 'Frontend', new_name: 'Web' }],
          remove_agents: [{ department: 'Backend', agent: 'lead' }],
          change_agents: [{ department: 'Backend', agent: 'coder', new_name: 'lead', model: 'big-model' }],
          add_agents: [{ department: 'Frontend', ...agent('tester') }]
        }
      ],
      'Done.'
    );
    expect((model.requests.at(-2)!.messages.at(-1) as { results: { content: string }[] }).results[0]!.content).toBe('Do coder work.');
    expect(answer.planStatus).toBe('pending');
    expect(consultant.needsFolder(answer.id)).toBe(false);
    setUp(answer.id, { rules: [], models: [] });
    const departments = app.conversations.listByWorkspace(id);
    expect(departments.map((d) => [d.title, agents.members(d.id).map((a) => `${a.name} ${a.model}`)])).toEqual([
      ['Backend', ['lead big-model']],
      ['Web', ['ui small-model', 'tester small-model']]
    ]);
  });

  it('sets up all of a plan or nothing, and only the newest one', async () => {
    const first = await ask(null, 'A shop', ['propose_plan', shop], 'One.');
    const second = await ask(null, 'Smaller', ['propose_plan', { ...shop, company_name: 'Tiny' }], 'Two.');
    expect(() => setUp(first.id, all, tmp)).toThrow('newer plan');
    // A model choice for a provider that is gone fails half-way: nothing may be left behind.
    expect(() => setUp(second.id, { rules: [], models: [{ department: 'Frontend', agent: 'ui', providerId: 'gone', model: 'm' }] }, tmp)).toThrow('Provider not found');
    expect(app.workspaces.list()).toEqual([]);
    expect(consultant.list(null).at(-1)!.planStatus).toBe('pending');

    // A folder that is already a workspace isn't taken over.
    const other = app.addWorkspace(tmp);
    expect(() => setUp(second.id, all, tmp)).toThrow('already belongs to the workspace');
    expect(app.conversations.listByWorkspace(other.id).map((d) => d.title)).toEqual(['General']);
  });

  it('makes a new plan that keeps what the user accepted, without what they declined', async () => {
    const first = await ask(null, 'A shop', ['propose_plan', shop], 'One.');
    expect(() => consultant.apply(first.id, tmp)).toThrow('Accept or decline every part');
    const general = (await providers.list())[0]!;
    decide(first, ['lead'], { rules: [1], models: [{ department: 'Frontend', agent: 'ui', providerId: general.id, model: 'big-model' }] });
    expect(() => consultant.apply(first.id, tmp)).toThrow('You declined parts');

    const without = (coder: object, ui: object, extra: object[] = []) => ({
      ...shop,
      new_departments: [
        { name: 'Backend', purpose: 'API', agents: [agent('coder', { can_run_commands: true, ...coder }), ...extra] },
        { name: 'Frontend', purpose: 'Screens', agents: [agent('ui', ui)] }
      ]
    });
    model.turns = [
      // It brings back a declined agent and loses the model the user chose, then an accepted agent.
      ['propose_plan', without({}, {}, [agent('Lead')])],
      ['propose_plan', { ...shop, new_departments: [shop.new_departments[1]], communication: [], rules: [] }],
      ['propose_plan', without({ instructions: 'Do coder work and review it.' }, { model: 'big-model', reason: 'Said differently.' })],
      'Two.'
    ];
    const note = consultant.revise(first.id);
    expect(note).toMatchObject({ role: 'note', content: 'Review of the plan. Accepted: @coder in #Backend, @ui in #Frontend. Declined: @lead in #Backend.' });
    expect(() => decide(first)).toThrow('Wait until');
    await consultant.idle();

    expect(model.requests.at(-4)!.system).toContain('Accepted: @coder in #Backend, @ui in #Frontend\nDeclined: @lead in #Backend');
    const results = model.requests.at(-1)!.messages.filter((m) => m.role === 'tool').map((m) => (m as { results: { content: string }[] }).results[0]!.content);
    expect(results[0]).toContain('declined @lead in #Backend: leave it out');
    expect(results[0]).toContain('accepted @ui in #Frontend with the model big-model');
    expect(results[1]).toContain('accepted @coder in #Backend: keep it');

    // The part that stayed the same is still accepted; the user decides again on the changed one.
    const second = consultant.list(null).at(-1)!;
    expect(second).toMatchObject({ planStatus: 'pending', plan: { adjusted: ['department:0:0'], review: { parts: { 'department:1:0': 'accepted' }, rules: [1] } } });
    expect(consultant.list(null).find((m) => m.id === first.id)!.planStatus).toBe('replaced');
    expect(() => consultant.apply(second.id, tmp)).toThrow('Accept or decline every part');
    decide(second, [], { rules: [1] });
    expect(() => consultant.revise(second.id)).toThrow('accepted the whole plan');
    const made = consultant.apply(second.id, tmp);
    expect(app.conversations.listByWorkspace(made.id).map((d) => agents.members(d.id).map((a) => `${a.name} ${a.model}`))).toEqual([['coder small-model'], ['ui big-model']]);
    expect(rules.list(made.id).map((r) => r.text)).toEqual(['Write tests.']);
  });

  it('is told to propose the whole team at once', async () => {
    await ask(null, 'A shop', 'What does it sell?');
    const system = model.requests.at(-1)!.system;
    expect(system).toContain('every agent you mention belongs in the plan');
    expect(system).toContain('only uses tokens, when someone writes to it');
  });

  it('finds the cheapest model that is good enough, and shows the user its score and price', async () => {
    const info = (id: string, score: number | null, input: number, more: Partial<ModelInfo> = {}): ModelInfo => ({ ...onlyId(id), scores: score === null ? {} : { coding: score, general: 70 - score }, price: { input, output: input * 5 }, tools: true, ...more });
    model.details = [info('big-model', 60, 4), info('mid-model', 45, 1), info('small-model', 36, 0.1), info('weak-model', 20, 0.01), info('no-tools', 50, 0.01, { tools: false }), info('leaving', 50, 0.01, { ends: '2027-01-10' }), info('gift:free', 50, 0), info('untested', null, 0.01)];
    const message = await ask(null, 'A shop', ['list_models', { provider: 'Router', benchmark: 'coding', min_score: 36 }], (request) => {
      expect(model.lastResult().split('\n')).toEqual(['small-model | coding score 36 | $0.1 in / $0.5 out per 1M tokens', 'mid-model | coding score 45 | $1 in / $5 out per 1M tokens', 'big-model | coding score 60 | $4 in / $20 out per 1M tokens']);
      return Promise.resolve({ stopReason: 'tool_use', text: '', toolCalls: [{ id: 'p', name: 'propose_plan', input: shop }], usage: null });
    }, 'ok');
    expect(message.plan!.departments[0]!.agents[0]).toMatchObject({ benchmark: 'coding', minScore: 36, modelFacts: { score: 36, price: { input: 0.1, output: 0.5 } } });
    decide(message);
    const made = consultant.apply(message.id, tmp);
    expect(JSON.stringify(agents.members(app.conversations.listByWorkspace(made.id)[0]!.id))).not.toMatch(/modelFacts|minScore|benchmark|\$/);
  });

  it('shows how models score on each benchmark, and refuses a model that does not reach the score it names', async () => {
    model.details = [{ ...onlyId('big-model'), scores: { coding: 60 } }, { ...onlyId('small-model'), scores: { coding: 30 } }];
    const message = await ask(null, 'A shop', ['list_benchmarks', { provider: 'Router' }], (request) => {
      expect(model.lastResult()).toMatch(/^coding \| Artificial Analysis Coding Agent Index \| best 60, .*this provider: 2 usable models, best 60$/);
      return Promise.resolve({ stopReason: 'tool_use', text: '', toolCalls: [{ id: 'p', name: 'propose_plan', input: shop }], usage: null });
    }, 'ok');
    expect(model.lastResult()).toContain('needs a coding score of at least 36, but small-model has 30');
    expect(message.plan).toBeNull();
  });

  it('knows the scores of models from providers that publish none, by their names', async () => {
    catalogue = [
      { ...onlyId('maker/big.model'), scores: { coding: 60 }, price: { input: 4, output: 20 } },
      { ...onlyId('other/small'), weights: 'Other/Small-Model', scores: { general: 30 }, price: { input: 1, output: 5 } },
      { ...onlyId('other/strongest'), scores: { general: 60 } }
    ];
    await ask(null, 'A shop', ['list_models', { provider: 'Router', benchmark: 'coding' }], 'ok');
    expect(model.lastResult().split('\n')).toEqual(['big-model | coding score 60 | about $4 in / $20 out per 1M tokens', 'small-model | about $1 in / $5 out per 1M tokens']);
  });

  it('says when nothing is known about the models', async () => {
    catalogue = [];
    await ask(null, 'A shop', ['list_models', { provider: 'Router', min_score: 36 }], 'ok');
    expect(model.lastResult()).toContain('no test scores');
  });

  it('makes only the rules the user ticked', async () => {
    const first = await ask(null, 'A shop', ['propose_plan', shop], 'One.');
    expect(first.plan!.rules).toHaveLength(2);
    // As 0.7.0 saved it: the ticks of that version don't count as the user's choice.
    const { rules: _, ...old } = { parts: Object.fromEntries(planParts(first.plan!).map((p) => [p.key, 'accepted' as const])), rules: [], models: [] };
    consultant.review(first.id, old);
    const made = consultant.apply(first.id, tmp);
    expect(rules.list(made.id)).toEqual([]);
  });

  it('keeps decisions on changes to a company, and an answer without a plan leaves them as they are', async () => {
    const id = await setUpShop();
    const input = { summary: 's', remove_agents: [{ department: 'Backend', agent: 'lead' }], change_agents: [{ department: 'Backend', agent: 'coder', description: 'All of it' }], add_agents: [{ department: 'Frontend', ...agent('tester') }] };
    const first = await ask(id, 'Change it', ['propose_plan', input], 'ok');
    decide(first, ['tester', 'lead']);
    model.turns = ['Who should test then?'];
    consultant.revise(first.id);
    await consultant.idle();
    expect(consultant.list(id).find((m) => m.id === first.id)).toMatchObject({ planStatus: 'pending', plan: { review: { parts: { 'agent:0': 'declined', 'change:0': 'accepted', 'removal:0': 'declined' } } } });
    const second = await ask(id, 'coder', ['propose_plan', { ...input, remove_agents: [], add_agents: [] }], 'ok');
    expect(second.plan!.review!.parts).toEqual({ 'change:0': 'accepted' });
    consultant.apply(second.id);
    expect(agents.members(app.conversations.listByWorkspace(id)[0]!.id).map((a) => a.description)).toEqual(['All of it', 'lead role']);
  });

  it('renames departments in instructions too, even when they swap names', async () => {
    const id = await setUpShop();
    const swap = [
      { department: 'Frontend', new_name: 'Backend' },
      { department: 'Backend', new_name: 'Arayüz' }
    ];
    const instructions = 'Ask #Backend, #frontend\'s boss or #Backend-old; see x#Backend.';
    const answer = await ask(id, 'Rename', ['propose_plan', { summary: 's', rename_departments: swap, change_agents: [{ department: 'Backend', agent: 'lead', instructions }] }], 'ok');
    setUp(answer.id, { rules: [], models: [] });
    const [first, second] = app.conversations.listByWorkspace(id);
    expect([first!.title, second!.title]).toEqual(['Arayüz', 'Backend']);
    expect(agents.members(first!.id)[1]!.systemPrompt).toBe('Ask #Arayüz, #Backend\'s boss or #Backend-old; see x#Backend.');
    expect(agents.members(second!.id)[0]!.systemPrompt).toContain('- #Arayüz: the API contract');
  });

  it('gives the model rule examples AgentDesk really enforces', async () => {
    await ask(null, 'Hi', 'Hello');
    const examples = [...model.requests[0]!.system.matchAll(/"([^"]*token[^"]*)"/gi)].map((m) => limitIn(m[1]!));
    expect(examples).toEqual([
      { kind: 'reply', tokens: 250 },
      { kind: 'request', tokens: 50_000 },
      { kind: 'chat', tokens: 2000 },
      { kind: 'reply', tokens: 250 },
      { kind: 'request', tokens: 50_000 },
      { kind: 'chat', tokens: 2000 }
    ]);
  });

  it('refuses a plan the company has moved on from', async () => {
    const id = await setUpShop();
    const answer = await ask(id, 'Drop ui', ['propose_plan', { summary: 's', remove_agents: [{ department: 'Frontend', agent: 'ui' }] }], 'ok');
    const frontend = app.conversations.listByWorkspace(id)[1]!;
    app.deleteConversation(frontend.id);
    expect(() => setUp(answer.id, { rules: [], models: [] })).toThrow('no department #Frontend any more');
  });

  it('uses only general providers itself, and offers a company its own provider first', async () => {
    const id = await setUpShop();
    const own = await providers.create({ workspaceId: id, kind: 'openai', name: 'Router', apiKey: 'k' });
    expect(() => consultant.setSettings({ providerId: own.id, model: 'm' })).toThrow('general provider');
    await ask(id, 'Hi', 'Hello');
    expect(model.requests.at(-1)!.system).toContain('prefer those): Router, Router (2).');
    await ask(null, 'Hi', 'Hello');
    expect(model.requests.at(-1)!.system).toContain('agents can use: Router.');
    // Without its provider it asks for a new model.
    await providers.remove(consultant.settings().providerId!);
    expect(consultant.settings()).toEqual({ providerId: null, model: '' });
    expect(() => consultant.send(null, 'Hi')).toThrow('Choose a model');
  });

  it('can be stopped, and marks an interrupted answer at the next start', async () => {
    const hang: Turn = (request) =>
      new Promise((_resolve, reject) => {
        request.onText('Thinking');
        request.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    model.turns = [hang];
    consultant.send(null, 'Hi');
    expect(() => consultant.send(null, 'Again')).toThrow('still answering');
    expect(() => consultant.clear(null)).toThrow('Stop the consultant');
    await new Promise((r) => setTimeout(r, 20));
    consultant.stop(null);
    await consultant.idle();
    expect(consultant.list(null).at(-1)).toMatchObject({ content: 'Thinking', status: 'cancelled', error: null });

    model.turns = [hang];
    consultant.send(null, 'Hi');
    await new Promise((r) => setTimeout(r, 20));
    consultant.shutdown();
    await consultant.idle();
    expect(consultant.list(null).at(-1)!.status).toBe('streaming');
    consultant = start();
    expect(consultant.list(null).at(-1)).toMatchObject({ status: 'error', error: expect.stringContaining('Interrupted') });
    consultant.clear(null);
    expect(consultant.list(null)).toEqual([]);
  });

  it('loses the chat about a workspace with the workspace', async () => {
    const id = await setUpShop();
    app.removeWorkspace(id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM consultant_messages').get()!.n).toBe(0);
  });
});
