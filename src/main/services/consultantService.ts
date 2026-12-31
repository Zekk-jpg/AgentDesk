import { z } from 'zod';
import { BENCHMARKS, type CompanyPlan, type ConsultantMessage, type ConsultantSettings, type PlanAgent, type PlanReview, type TokenUsage, type Workspace } from '../../shared/domain';
import { decisions, planParts } from '../../shared/planParts';
import { define, parseTextualToolCall, prepareCall, toolSpecs, type ToolContext, type ToolDef, type ToolOutcome } from '../agent/tools';
import { transaction, type Db } from '../db/sqlite';
import { ProviderError, type ChatMessage, type ToolResult } from '../providers';
import { ConsultantRepository } from '../repositories/consultantRepository';
import { SettingsRepository } from '../repositories/settingsRepository';
import { sameTitle } from './addresses';
import { describeAccess, type AgentService } from './agentService';
import type { AppServices } from './appServices';
import { describeNow } from './clock';
import type { ModelCatalogue } from '../providers/modelCatalogue';
import { describeBenchmarks, describeModel, hasScores, reaching, withCatalogue, type ModelInfo } from '../providers/modelInfo';
import { BENCHMARKS_HELP, describePart, instructionsFor, keepDecisions, planInput, planModels, reviewProblems, toPlan, withChosenModels, type CompanyNow, type UsableProvider } from './companyPlan';
import { UserError } from './errors';
import type { EventSink } from './events';
import type { ProviderService } from './providerService';
import type { TaskService } from './taskService';
import type { WorkspaceRules } from './workspaceRules';

const SETTINGS_KEY = 'consultant';
const MAX_MESSAGE_LENGTH = 100_000;
/** Model calls per answer. */
const MAX_STEPS = 15;
/** The newest part of the chat that is sent, in characters. */
const MAX_CHAT_CHARS = 80_000;
const MAX_MODELS_SHOWN = 80;
const MAX_FITTING_SHOWN = 25;
const MODELS_FRESH_MS = 10 * 60 * 1000;
/** How much of each agent's instructions the overview of a company shows. */
const INSTRUCTIONS_SHOWN = 600;
const TASKS_SHOWN = 30;
const INTERRUPTED = 'Interrupted: AgentDesk was closed while this answer was being written.';

export interface ConsultantDeps {
  services: AppServices;
  agents: AgentService;
  providers: ProviderService;
  /** Test scores of models whose provider has none. */
  catalogue: Pick<ModelCatalogue, 'models'>;
  rules: WorkspaceRules;
  tasks: TaskService;
  /** Tokens a workspace's departments used. */
  usage(workspaceId: string): { departments: { title: string; usage: TokenUsage }[] };
}

const count = (n: number) => n.toLocaleString('en-US');
const add = (a: TokenUsage | null, b: TokenUsage | null): TokenUsage | null =>
  a && b ? { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens } : (a ?? b);

interface KnownModels {
  models: ModelInfo[];
  /** All models with scores, whoever offers them. */
  tested: ModelInfo[];
}

/**
 * The consultant helps the user set up and run their companies (workspaces). It talks with
 * the user and proposes plans; only the user can have one set up. It has no access to project
 * files, chats or keys. It sees what models cost, to choose cheap ones that are good enough;
 * the companies' agents never do.
 */
export class ConsultantService {
  private readonly messages: ConsultantRepository;
  private readonly settingsStore: SettingsRepository;
  /** Answers being written, by chat (workspace id, or '' for a new company). */
  private readonly running = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private readonly modelLists = new Map<string, { at: number } & KnownModels>();
  private closed = false;

  constructor(
    private readonly db: Db,
    private readonly events: EventSink,
    private readonly deps: ConsultantDeps,
    private readonly flushIntervalMs = 60
  ) {
    this.messages = new ConsultantRepository(db);
    this.settingsStore = new SettingsRepository(db);
    this.messages.failInterrupted(INTERRUPTED);
  }

  // ---- settings ----------------------------------------------------------------------------

  settings(): ConsultantSettings {
    const { providerId, model } = this.settingsStore.get<ConsultantSettings>(SETTINGS_KEY, { providerId: null, model: '' });
    const provider = providerId ? this.deps.providers.repository.get(providerId) : null;
    return provider?.workspaceId === null ? { providerId, model } : { providerId: null, model: '' };
  }

  setSettings(input: { providerId: string; model: string }): ConsultantSettings {
    const provider = this.deps.providers.repository.get(input.providerId);
    if (!provider) throw new UserError('Provider not found.');
    // A workspace's own key is only for that workspace's work.
    if (provider.workspaceId !== null) throw new UserError('The consultant works for all companies, so it needs a general provider.');
    const model = input.model.trim();
    if (!model) throw new UserError('Choose a model.');
    this.settingsStore.set(SETTINGS_KEY, { providerId: provider.id, model });
    this.events.emit({ type: 'consultant.changed' });
    return this.settings();
  }

  // ---- chat --------------------------------------------------------------------------------

  list(workspaceId: string | null): ConsultantMessage[] {
    return this.messages.list(workspaceId);
  }

  send(workspaceId: string | null, content: string): ConsultantMessage {
    const text = content.trim();
    if (!text) throw new UserError('Message cannot be empty.');
    if (text.length > MAX_MESSAGE_LENGTH) throw new UserError('Message is too long.');
    if (workspaceId !== null && !this.deps.services.workspaces.get(workspaceId)) throw new UserError('Workspace not found.');
    return this.begin(workspaceId, 'user', text);
  }

  /** Writes a message and starts the answer to it. */
  private begin(workspaceId: string | null, role: 'user' | 'note', content: string, reviewed = false): ConsultantMessage {
    if (!this.settings().providerId) throw new UserError('Choose a model for the consultant first.');
    const key = workspaceId ?? '';
    if (this.running.has(key)) throw new UserError('The consultant is still answering.');

    const message = this.messages.create({ workspaceId, role, content, status: 'complete' });
    const answer = this.messages.create({ workspaceId, role: 'consultant', content: '', status: 'streaming' });
    this.emit(message);
    this.emit(answer);
    const abort = new AbortController();
    const done = this.answer(answer, abort.signal, reviewed)
      .catch((error: unknown) => console.error('[consultant]', error))
      .finally(() => this.running.delete(key));
    this.running.set(key, { abort, done });
    return message;
  }

  stop(workspaceId: string | null): void {
    this.running.get(workspaceId ?? '')?.abort.abort();
  }

  /** Deletes the chat; what was set up stays. */
  clear(workspaceId: string | null): void {
    if (this.running.has(workspaceId ?? '')) throw new UserError('Stop the consultant first.');
    this.messages.clear(workspaceId);
    this.events.emit({ type: 'consultant.changed' });
  }

  /** Resolves when no answer is being written (for tests). */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running.values()].map((r) => r.done));
  }

  shutdown(): void {
    this.closed = true;
    for (const { abort } of this.running.values()) abort.abort();
  }

  private emit(message: ConsultantMessage | null, activity: string | null = null): void {
    if (message) this.events.emit({ type: 'consultant.message', message: { ...message, activity } });
  }

  private async answer({ id, workspaceId }: ConsultantMessage, signal: AbortSignal, reviewed: boolean): Promise<void> {
    let text = '';
    let turnStart = 0;
    let activity: string | null = null;
    let usage: TokenUsage | null = null;
    let status: 'complete' | 'error' | 'cancelled' = 'complete';
    let error: string | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      timer = undefined;
      if (this.closed) return;
      this.messages.setContent(id, text);
      this.emit(this.messages.get(id), activity);
    };
    const changed = () => {
      timer ??= setTimeout(flush, this.flushIntervalMs);
    };

    try {
      const { providerId, model } = this.settings();
      const provider = await this.deps.providers.resolve(providerId, signal);
      const usable = this.usableProviders(workspaceId);
      const tools = this.tools(id, workspaceId, usable, signal, reviewed);
      const specs = toolSpecs(tools);
      const history = this.transcript(workspaceId, id);
      const system = this.systemPrompt(workspaceId, usable);
      let proposed = false;

      for (let step = 1; ; step++) {
        signal.throwIfAborted();
        const last = step >= MAX_STEPS;
        turnStart = text.length;
        let separated = false;
        const result = await provider.chat({
          model,
          system,
          messages: [...history],
          tools: specs,
          toolChoice: last ? 'none' : 'auto',
          signal,
          onText: (delta) => {
            if (!separated && turnStart > 0 && delta.trim()) {
              text += '\n\n';
              separated = true;
            }
            if (text || delta.trim()) text += delta;
            changed();
          },
          onRetry: () => {
            text = text.slice(0, turnStart);
            separated = false;
            changed();
          }
        });
        usage = add(usage, result.usage);
        signal.throwIfAborted();
        if (result.stopReason === 'refusal') throw new UserError('The model declined to answer this request.');

        let calls = result.toolCalls;
        const written = calls.length || last ? null : parseTextualToolCall(result.text, tools.map((t) => t.name));
        if (written) {
          calls = [{ id: `text_${step}`, ...written }];
          text = text.slice(0, turnStart);
        }
        if (!calls.length || last) {
          if (result.stopReason === 'max_tokens') error = 'The answer reached the output limit and was cut short.';
          break;
        }
        // An input cut off at the limit can still look valid.
        if (result.stopReason === 'max_tokens') throw new UserError('The plan was too long for one answer of this model. Ask for a smaller one, or in parts.');

        const results: ToolResult[] = [];
        for (const call of calls) {
          activity = call.name === 'propose_plan' ? 'Checking the plan…' : call.name === 'list_models' || call.name === 'list_benchmarks' ? 'Looking at the models…' : 'Looking at the company…';
          flush();
          const outcome = await prepareCall(tools, {} as ToolContext, call.name, call.input).run();
          if (call.name === 'propose_plan' && outcome.ok) proposed = true;
          results.push({ callId: call.id, content: outcome.content, isError: !outcome.ok });
        }
        activity = null;
        if (written) {
          history.push({ role: 'assistant', content: result.text });
          history.push({ role: 'user', content: `Result of ${written.name}:\n${results[0]!.content}` });
        } else {
          history.push({ role: 'assistant', content: result.text, toolCalls: calls, providerData: result.providerData });
          history.push({ role: 'tool', results, ...(step + 1 >= MAX_STEPS && { note: 'You can\'t use more tools for this answer. Tell the user where you are and what is still open.' }) });
        }
      }
      if (!text.trim() && !proposed) throw new UserError('The model returned an empty reply.');
    } catch (caught) {
      if (signal.aborted) status = 'cancelled';
      else {
        status = 'error';
        error = caught instanceof Error ? caught.message : String(caught);
        if (!(caught instanceof UserError || caught instanceof ProviderError)) console.error('[consultant]', caught);
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (this.closed) return; // the next start marks it interrupted
    this.messages.finish(id, { content: text.trim(), status, error, usage });
    this.emit(this.messages.get(id));
  }

  /** The chat as the model gets it. Plans are only mentioned: the newest is in the instructions. */
  private transcript(workspaceId: string | null, answerId: string): ChatMessage[] {
    const turns: ChatMessage[] = [];
    for (const m of this.messages.list(workspaceId)) {
      if (m.id === answerId) continue;
      if (m.role === 'user') turns.push({ role: 'user', content: m.content });
      else if (m.role === 'note') turns.push({ role: 'user', content: `[AgentDesk]: ${m.content}` });
      else {
        if (m.content) turns.push({ role: 'assistant', content: m.content });
        if (m.plan) turns.push({ role: 'user', content: '[AgentDesk]: The consultant proposed a plan here; the user saw it as a card.' });
      }
    }
    let room = MAX_CHAT_CHARS;
    let start = turns.length;
    while (start > 0) {
      const size = (turns[start - 1] as { content: string }).content.length;
      if (start < turns.length && size > room) break;
      room -= size;
      start--;
    }
    const kept = turns.slice(start);
    while (kept[0]?.role === 'assistant') kept.shift();
    return kept;
  }

  // ---- what it knows -----------------------------------------------------------------------

  /** The providers a company's agents may use: its own first, then the general ones. */
  private usableProviders(workspaceId: string | null): UsableProvider[] {
    const all = this.deps.providers.repository.list();
    const usable = [...all.filter((p) => workspaceId !== null && p.workspaceId === workspaceId), ...all.filter((p) => p.workspaceId === null)];
    const labels = new Map<string, number>();
    return usable.map((p) => {
      const same = (labels.get(p.name.toLowerCase()) ?? 0) + 1;
      labels.set(p.name.toLowerCase(), same);
      return { id: p.id, label: same === 1 ? p.name : `${p.name} (${same})` };
    });
  }

  private async models(providerId: string): Promise<KnownModels> {
    const cached = this.modelLists.get(providerId);
    if (cached && Date.now() - cached.at < MODELS_FRESH_MS) return cached;
    // Batch variants (OpenRouter's ":batch") answer hours later, so no agent can work with them.
    const own = (await this.deps.providers.describeModels(providerId)).filter((m) => !m.id.endsWith(':batch'));
    // A provider that has scores (OpenRouter) needs no catalogue.
    const catalogue = hasScores(own) ? null : await this.deps.catalogue.models();
    // Anthropic and OpenAI cost the same there; what other servers charge isn't known.
    const listPrices = this.deps.providers.repository.get(providerId)?.kind !== 'openai-compatible';
    const known = { at: Date.now(), models: catalogue ? withCatalogue(own, catalogue, listPrices) : own, tested: catalogue ?? own };
    this.modelLists.set(providerId, known);
    return known;
  }

  private company(workspaceId: string | null): CompanyNow | null {
    if (workspaceId === null) return null;
    return {
      departments: this.deps.services.conversations.listByWorkspace(workspaceId),
      members: (id) => this.deps.agents.members(id)
    };
  }

  private tools(messageId: string, workspaceId: string | null, usable: UsableProvider[], signal: AbortSignal, reviewed: boolean): ToolDef<z.ZodType>[] {
    /** The plan the user was deciding on when this answer began. */
    const before = this.messages.list(workspaceId).findLast((m) => m.planStatus === 'pending')?.plan;
    const byLabel = (label: string): UsableProvider => {
      const found = usable.find((p) => p.label.toLowerCase() === label.trim().toLowerCase());
      if (!found) throw new UserError(`There is no provider "${label}". Available: ${usable.map((p) => p.label).join(', ') || 'none'}.`);
      return found;
    };
    const noScores = (label: string): ToolOutcome => ({
      ok: true,
      content: `There are no test scores for the models of ${label}. List them without min_score, propose what you know to be suitable with min_score null, and tell the user that there is no data on these models so the choice is theirs.`,
      summary: 'no scores'
    });
    const listBenchmarks = define({
      name: 'list_benchmarks',
      description: 'The independent benchmarks models are compared by, each with its own scale: how all tested models score, and the best model of this provider. Look here before you decide which score a job needs.',
      schema: z.object({ provider: z.string() }),
      group: 'team',
      target: (i) => i.provider,
      run: async (_ctx, input): Promise<ToolOutcome> => {
        const provider = byLabel(input.provider);
        const { models, tested } = await this.models(provider.id);
        return hasScores(models) ? { ok: true, content: describeBenchmarks(tested, models), summary: 'shown' } : noScores(provider.label);
      }
    });
    const listModels = define({
      name: 'list_models',
      description: 'The models a provider offers, by id. Providers such as OpenRouter have hundreds: narrow with search (all its words must occur in the id). With what is known of each: its score on the benchmark, price, context size. With min_score: only models with at least that score that suit agents, cheapest first.',
      schema: z.object({ provider: z.string(), search: z.string().default(''), benchmark: z.enum(BENCHMARKS).default('general').describe(BENCHMARKS_HELP), min_score: z.number().min(0).optional().describe('On the benchmark\'s own scale.') }),
      group: 'team',
      target: (i) => i.provider,
      run: async (_ctx, { search, benchmark, min_score: min, ...input }): Promise<ToolOutcome> => {
        const provider = byLabel(input.provider);
        const words = search.toLowerCase().split(/\s+/).filter(Boolean);
        const { models: all } = await this.models(provider.id);
        if (min !== undefined && !hasScores(all)) return noScores(provider.label);
        const limit = min === undefined ? MAX_MODELS_SHOWN : MAX_FITTING_SHOWN;
        const found = (min === undefined ? all : reaching(all, benchmark, min)).filter((m) => words.every((w) => m.id.toLowerCase().includes(w)));
        const more = found.length > limit ? `\n(${found.length - limit} more: narrow the search)` : '';
        const none = `None of its ${all.length} models match.${min === undefined ? '' : ' Try a lower min_score, or the general benchmark (with a score on its own scale).'}`;
        return { ok: true, content: found.length ? `${found.slice(0, limit).map((m) => describeModel(m, benchmark)).join('\n')}${more}` : none, summary: `${found.length} models` };
      }
    });
    const readInstructions = define({
      name: 'read_instructions',
      description: 'The full instructions of one of the company\'s agents.',
      schema: z.object({ department: z.string(), agent: z.string() }),
      group: 'team',
      target: (i) => `#${i.department} @${i.agent}`,
      run: (_ctx, input): ToolOutcome => {
        const agent = this.findAgent(workspaceId, input.department, input.agent);
        return { ok: true, content: agent.systemPrompt || '(none)', summary: 'read' };
      }
    });
    const proposePlan = define({
      name: 'propose_plan',
      description:
        'Shows the user a plan as a card they can set up with one click. Nothing changes until they do. A new plan replaces the one before it, so always give the complete plan.',
      schema: planInput,
      group: 'team',
      target: () => '',
      run: async (_ctx, input): Promise<ToolOutcome> => {
        const { plan: proposed, problems } = toPlan(input, this.company(workspaceId), usable);
        const plan = before ? keepDecisions(before, proposed) : proposed;
        if (before && reviewed) problems.push(...reviewProblems(before, plan));
        const unchecked = new Set<string>();
        const proposedAgents = [...plan.departments.flatMap((d) => d.agents), ...plan.newAgents.map((n) => n.agent)];
        for (const { providerId, model } of [...planModels(plan), ...this.changedModels(workspaceId, plan)]) {
          const provider = usable.find((p) => p.id === providerId);
          if (!provider) continue; // already among the problems, or an agent without a provider
          try {
            if (!(await this.models(provider.id)).models.some((m) => m.id === model)) problems.push(`${provider.label} has no model "${model}": take an exact id from list_models.`);
          } catch {
            unchecked.add(provider.label);
          }
        }
        for (const agent of proposedAgents) {
          const info = this.modelLists.get(agent.providerId)?.models.find((m) => m.id === agent.model);
          if (!info) continue; // a problem already, or its provider can't be reached
          const score = agent.benchmark && info.scores[agent.benchmark];
          if (score !== undefined && agent.minScore != null && score < agent.minScore) {
            problems.push(`@${agent.name} needs a ${agent.benchmark} score of at least ${agent.minScore}, but ${agent.model} has ${score}: take a model that reaches it, or correct min_score.`);
          }
          agent.modelFacts = { score: score ?? null, price: info.price };
        }
        if (problems.length) throw new UserError(`The plan was not shown. Correct this and call propose_plan again:\n- ${[...new Set(problems)].join('\n- ')}`);
        signal.throwIfAborted();
        transaction(this.db, () => {
          this.messages.replacePending(workspaceId);
          this.messages.setPlan(messageId, plan, 'pending');
        });
        this.events.emit({ type: 'consultant.changed' });
        const note = unchecked.size ? ` The models of ${[...unchecked].join(', ')} could not be checked.` : '';
        return {
          ok: true,
          content: `The user now sees the plan below your message, with everything in it.${note} Finish with one or two sentences and don't repeat the plan. It is not set up yet: only the user can do that.`,
          summary: 'shown'
        };
      }
    });
    return [listBenchmarks, listModels, ...(workspaceId === null ? [] : [readInstructions]), proposePlan] as ToolDef<z.ZodType>[];
  }

  /** Models existing agents get from the plan, with the provider they will use. */
  private changedModels(workspaceId: string | null, plan: CompanyPlan): { providerId: string; model: string }[] {
    return plan.changes.flatMap(({ department, agent, set }) => {
      if (set.model === undefined) return [];
      const now = this.company(workspaceId);
      const id = now?.departments.find((d) => sameTitle(d.title, department))?.id;
      const current = id && now!.members(id).find((a) => a.name.toLowerCase() === agent.toLowerCase());
      return [{ providerId: set.providerId ?? (current ? (current.providerId ?? '') : ''), model: set.model }];
    });
  }

  private findAgent(workspaceId: string | null, departmentName: string, agentName: string) {
    const company = this.company(workspaceId);
    const department = company?.departments.find((d) => sameTitle(d.title, departmentName.trim().replace(/^#/, '')));
    if (!department) throw new UserError(`There is no department "${departmentName}".`);
    const agent = company!.members(department.id).find((a) => a.name.toLowerCase() === agentName.trim().replace(/^@/, '').toLowerCase());
    if (!agent) throw new UserError(`There is no @${agentName} in #${department.title}.`);
    return agent;
  }

  private systemPrompt(workspaceId: string | null, usable: UsableProvider[]): string {
    const workspace = workspaceId === null ? null : this.deps.services.workspaces.get(workspaceId);
    const latest = this.messages.list(workspaceId).findLast((m) => m.plan);
    const labelOf = (id: string) => usable.find((p) => p.id === id)?.label ?? id;
    const planText = latest?.plan && JSON.stringify(withChosenModels(latest.plan), (key, value: unknown) => (key === 'providerId' ? labelOf(String(value)) : value));
    const state = { pending: 'waiting for the user', applied: 'set up by the user', replaced: 'replaced' }[latest?.planStatus ?? 'pending'];
    return [
      'You are the consultant in AgentDesk, a desktop app where a person builds software projects with teams of AI agents. The user is the boss and owns the companies; you advise them on setting up a company and running it. You decide nothing: you ask, recommend and propose plans, and only the user can have a plan set up.',
      [
        'How a company works in AgentDesk:',
        '- A company is a workspace: one project folder on the user\'s computer. It has departments; each is a chat room with its own agents.',
        '- An agent is an AI model with a name, a one-line role, instructions, access to the project\'s files (none, read, write) and maybe permission to ask to run commands. Only its own department is its room.',
        '- The user writes in a department, mentioning who should answer with @name. Agents ask colleagues in the same way. Writing #Department in a message sends it to that department; its contact answers, and the answer comes back by itself. Agents can also give each other tasks on the company\'s shared task board. An agent only works, and only uses tokens, when someone writes to it or gives it a task; until then it waits and costs practically nothing.',
        '- File changes wait for the user\'s approval; so does every command. Agents of all departments work in the same project folder and can read what others changed even before it is approved.',
        '- AgentDesk itself tells every agent who its colleagues are, which departments exist, how to write to them, to keep messages short, the time and the token use. Don\'t repeat that in instructions.',
        '- Company rules go to all agents with every reply. Only the user makes them; you may suggest some in a plan, but only those the user ticks become rules. A rule with a token limit is enforced, e.g. "At most 250 tokens per message", "At most 50,000 tokens per request" or "Send at most 2,000 tokens of a chat to other departments" (in Turkish: "Her mesaj en fazla 250 token olsun", "Her istek en fazla 50.000 token harcasın", "Diğer departmanlara sohbetin en fazla 2.000 tokeni gitsin"; limits are only recognised in these two languages). Suggest rules only where they really help.'
      ].join('\n'),
      [
        'How you work:',
        '- Understand the project first. Ask what you need to know, at most three short questions at a time; if the user already told you enough, don\'t ask. Then propose a plan with propose_plan.',
        '- The user decides how big the company is: they accept or decline every agent and every change of a plan one by one. They want the whole team there and ready from the start. So put everyone the project will need into the plan now, in every department, also for later phases and for reviewing, testing, design and security where the project needs them. Never leave an agent out, or advise adding it later, because its work comes later or to save tokens: every agent you mention belongs in the plan. Don\'t add two agents for the same job. In "reason" say what the user gets from the agent, what nobody does without it, and when its work starts if that is later. For an existing company, propose what is still missing in each department in the same way.',
        '- When the user declines parts, propose a new complete plan. Keep every accepted agent, with its department, name, provider and model, and leave out what was declined. Give the work of the declined agents to accepted ones by extending their instructions and roles, or propose another way if that is better, such as one new agent that covers two jobs. Repeat accepted parts word for word where nothing has to change: they stay accepted; the user decides again on those you change. Say briefly who takes over what, and which work nobody does now.',
        '- Give each agent clear responsibilities that don\'t overlap, and instructions that are specific to this project: what it owns, how it should work, when it is done. No filler.',
        '- Plan how the departments work together: who owns what the others depend on (such as an API contract), who asks whom, and who answers for each department.',
        '- Give write access only to agents that change files, and commands only to those that build or test.',
        '- Choose models only from what list_models shows for the providers below; never write an id from memory. Look at the provider\'s models before you propose any. If you don\'t know a model, say that.',
        '- Match every agent\'s model to its work, to keep the user\'s costs down. First pick the benchmark that tests what its work mostly is, and see with list_benchmarks how models score on it. Then decide the score the work needs at least (min_score), on that benchmark\'s own scale and honestly: most work doesn\'t need the best, but mistakes in architecture, security or core code are expensive. Then call list_models with that benchmark and min_score and choose one of the models that reach it: the cheapest that suits the job. Take a dearer one only for a reason, and give it in "reason". Scores of different benchmarks can\'t be compared, so name the benchmark when you mention one. If no model tested for the work will do, use the general benchmark. If several providers can be used, compare them. Where nothing is known about a provider\'s models, say so to the user and leave the choice to them; don\'t guess scores or prices. If the user asks for a certain model, use it, with a min_score it reaches.',
        '- Prices are for the user only: never put them in an agent\'s instructions or role, or in rules.',
        '- When a plan renames a department, AgentDesk itself puts the new name into all agents\' instructions ("#Old" becomes "#New"), so don\'t change them for that.',
        '- Never say something is set up unless AgentDesk says so. To change a plan, propose the complete new one.',
        '- Departments and rules can only be deleted by the user, in the app. You can\'t see project files, what is written in the departments, or API keys.',
        '- Answer in the user\'s language, briefly and in plain text without Markdown. Write everything in a plan (names, roles, instructions, rules) in that language too, spelled properly: names of companies and departments keep letters such as ü, ş or é, exactly as the user writes them. Only agent names are limited to a-z.'
      ].join('\n'),
      usable.length
        ? `Providers this company's agents can use${workspace ? ' (its own first; prefer those)' : ''}: ${usable.map((p) => p.label).join(', ')}.`
        : 'There is no provider this company\'s agents could use: the user has to add one in Settings first.',
      workspace
        ? `This chat is about the company "${workspace.name}", which exists. Propose changes to it with add_agents, change_agents and so on.\n\n${this.overview(workspace)}`
        : 'This chat is about a new company that does not exist yet. When the user sets up your plan, AgentDesk asks them for the project folder.',
      planText ? `Your latest plan (${state}):\n${planText}` : '',
      latest?.planStatus === 'pending' ? describeReview(latest.plan!) : '',
      `Now: ${describeNow(new Date())}.`
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  /** The company as the consultant sees it: departments, agents, rules, open tasks and token use. */
  private overview(workspace: Workspace): string {
    const { services, agents, rules, tasks, usage } = this.deps;
    const departments = services.conversations.listByWorkspace(workspace.id);
    const providerNames = new Map(this.deps.providers.repository.list().map((p) => [p.id, p.name]));
    const used = usage(workspace.id).departments;
    const lines = departments.map((d) => {
      const members = agents.members(d.id);
      const contact = members.find((m) => m.id === d.contactAgentId) ?? members[0];
      const list = members.map((a) => {
        const flat = a.systemPrompt.replace(/\s+/g, ' ');
        const model = a.providerId ? `${a.model} from ${providerNames.get(a.providerId) ?? '?'}` : `${a.model}, but no provider, so it can't answer`;
        return `  - @${a.name}: ${a.description || 'no role given'}; ${model}; ${describeAccess(a)}\n    Instructions: ${flat.length > INSTRUCTIONS_SHOWN ? `${flat.slice(0, INSTRUCTIONS_SHOWN)}… (read_instructions shows all)` : flat || 'none'}`;
      });
      const tokens = used.find((u) => u.title === d.title)?.usage;
      return `- #${d.title}${contact ? ` (contact: @${contact.name})` : ''}${tokens ? `; used ${count(tokens.inputTokens + tokens.outputTokens)} tokens in the last 7 days` : ''}\n${list.join('\n') || '  no agents yet'}`;
    });
    const open = tasks.list(workspace.id).filter((t) => t.status !== 'done');
    const ruleList = rules.list(workspace.id).map((r) => {
      const where = r.conversationId ? departments.find((d) => d.id === r.conversationId)?.title : null;
      return `- ${r.text.replace(/\s+/g, ' ')}${where ? ` (only #${where})` : ''}`;
    });
    return [
      `The company now:\n${lines.join('\n') || 'No departments yet.'}`,
      `Company rules:\n${ruleList.join('\n') || 'none'}`,
      `Open tasks: ${open.length || 'none'}${open
        .slice(0, TASKS_SHOWN)
        .map((t) => `\n- #${t.number} ${t.title} (${t.status}${t.assignee ? `, ${t.assignee.kind === 'user' ? 'the user' : `@${t.assignee.name}`}` : ', nobody'})`)
        .join('')}${open.length > TASKS_SHOWN ? `\n(${open.length - TASKS_SHOWN} more)` : ''}`
    ].join('\n\n');
  }

  // ---- setting up --------------------------------------------------------------------------

  /** Whether setting up this plan makes a new company, which needs a folder. */
  needsFolder(messageId: string): boolean {
    return this.pending(messageId).workspaceId === null;
  }

  private pending(messageId: string): ConsultantMessage & { plan: CompanyPlan } {
    const message = this.messages.get(messageId);
    if (!message?.plan) throw new UserError('The plan was not found.');
    if (message.planStatus !== 'pending') throw new UserError(message.planStatus === 'applied' ? 'This plan is already set up.' : 'There is a newer plan.');
    if (this.running.has(message.workspaceId ?? '')) throw new UserError('Wait until the consultant has finished.');
    return message as ConsultantMessage & { plan: CompanyPlan };
  }

  /** Keeps what the user decided about a plan so far. */
  review(messageId: string, { parts, rules = [], models }: PlanReview): ConsultantMessage {
    const { plan } = this.pending(messageId);
    const keys = new Set(planParts(plan).map((p) => p.key));
    const review: PlanReview = {
      parts: Object.fromEntries(Object.entries(parts).filter(([key]) => keys.has(key))),
      rules: rules.filter((i) => i < plan.rules.length),
      models
    };
    this.messages.setPlan(messageId, { ...plan, review }, 'pending');
    const message = this.messages.get(messageId)!;
    this.emit(message);
    return message;
  }

  /** Asks for a new plan that keeps what the user accepted and does without what they declined. */
  revise(messageId: string): ConsultantMessage {
    const { plan, workspaceId } = this.pending(messageId);
    const { accepted, declined, open } = decisions(plan);
    if (open.length) throw new UserError('Accept or decline every part of the plan first.');
    if (!declined.length) throw new UserError('You accepted the whole plan: set it up, or tell the consultant what to change.');
    const names = (parts: typeof accepted) => parts.map(describePart).join(', ') || 'nothing';
    return this.begin(workspaceId, 'note', `Review of the plan. Accepted: ${names(accepted)}. Declined: ${names(declined)}.`, true);
  }

  /** Sets up a plan as the user reviewed it: all of it, or nothing if something fails. */
  apply(messageId: string, folder?: string): Workspace {
    const message = this.pending(messageId);
    const { declined, open } = decisions(message.plan);
    if (open.length) throw new UserError('Accept or decline every part of the plan first.');
    if (declined.length) throw new UserError('You declined parts of this plan. Ask the consultant for a new one.');
    const ticked = message.plan.review?.rules ?? [];
    const plan: CompanyPlan = { ...withChosenModels(message.plan), rules: message.plan.rules.filter((_, i) => ticked.includes(i)) };
    const workspace = transaction(this.db, () => {
      const target = message.workspaceId === null ? this.newCompany(plan, folder) : this.deps.services.workspaces.get(message.workspaceId);
      if (!target) throw new UserError('Workspace not found.');
      this.carryOut(target, plan);
      this.messages.setPlan(messageId, plan, 'applied');
      if (message.workspaceId === null) this.messages.moveToWorkspace(target.id);
      this.messages.create({ workspaceId: target.id, role: 'note', content: `${describeSetup(plan)}`, status: 'complete' });
      return target;
    });
    this.events.emit({ type: 'consultant.changed' });
    return workspace;
  }

  private newCompany(plan: CompanyPlan, folder: string | undefined): Workspace {
    if (!folder) throw new UserError('Choose a folder for the company.');
    const { services } = this.deps;
    const before = new Set(services.workspaces.list().map((w) => w.id));
    const workspace = services.addWorkspace(folder, plan.companyName ?? undefined);
    if (before.has(workspace.id)) throw new UserError(`That folder already belongs to the workspace ${workspace.name}. Choose another folder, or talk to the consultant about ${workspace.name}.`);
    // A new workspace starts with an empty department; the plan says which ones it should have.
    for (const d of services.conversations.listByWorkspace(workspace.id)) services.deleteConversation(d.id);
    return workspace;
  }

  private carryOut(workspace: Workspace, plan: CompanyPlan): void {
    const { services, agents, rules } = this.deps;
    const ids = services.conversations.listByWorkspace(workspace.id).map((d) => ({ id: d.id, names: [d.title] }));
    const department = (name: string): string => {
      const found = ids.find((d) => d.names.some((n) => sameTitle(n, name)));
      if (!found) throw new UserError(`There is no department #${name} any more. Ask the consultant for a new plan.`);
      return found.id;
    };
    const agentIn = (name: string, agent: string) => {
      const found = agents.members(department(name)).find((a) => a.name.toLowerCase() === agent.toLowerCase());
      if (!found) throw new UserError(`There is no @${agent} in #${name} any more. Ask the consultant for a new plan.`);
      return found;
    };
    const create = (name: string, { instructions, reason: _reason, benchmark: _benchmark, minScore: _score, modelFacts: _facts, ...fields }: PlanAgent) =>
      agents.create(department(name), { ...fields, systemPrompt: instructionsFor(plan, name, { ...fields, instructions }), canRunCommands: fields.canRunCommands && fields.toolAccess === 'write' });

    // Found under their present names first: the plan may swap names.
    const renames = plan.renames.map((r) => ({ id: department(r.department), old: ids.find((d) => d.id === department(r.department))!.names[0]!, name: r.name }));
    for (const { id, name } of renames) {
      services.renameConversation(id, name);
      ids.find((d) => d.id === id)!.names.push(name);
    }
    for (const d of plan.departments) {
      if (ids.some((known) => known.names.some((n) => sameTitle(n, d.name)))) throw new UserError(`There is already a department #${d.name}. Ask the consultant for a new plan.`);
      ids.push({ id: services.createConversation(workspace.id, d.name).id, names: [d.name] });
    }
    for (const r of plan.removals) agents.remove(agentIn(r.department, r.agent).id);
    for (const { department: name, agent, set } of plan.changes) {
      const { instructions, ...fields } = set;
      agents.update(agentIn(name, agent).id, { ...fields, ...(instructions !== undefined && { systemPrompt: instructions }) });
    }
    for (const { department: name, agent } of plan.newAgents) create(name, agent);
    for (const d of plan.departments) {
      const made = d.agents.map((a) => create(d.name, a));
      const contact = d.contact && made.find((a) => a.name.toLowerCase() === d.contact!.toLowerCase());
      if (contact) services.setContact(department(d.name), contact.id);
    }
    // Agents write to a department by its name, so their instructions follow a rename.
    if (renames.length) {
      for (const { id } of ids) {
        for (const agent of agents.members(id)) {
          const systemPrompt = renameMentions(agent.systemPrompt, renames);
          if (systemPrompt !== agent.systemPrompt) agents.update(agent.id, { systemPrompt });
        }
      }
    }
    // Only those the user accepted are left in the plan, so these are the user's own rules.
    for (const r of plan.rules) rules.add(workspace.id, { text: r.text, conversationId: r.department ? department(r.department) : null });
  }
}

/** Replaces every "#Old name" at once, so swapped names don't get mixed up. */
function renameMentions(text: string, renames: { old: string; name: string }[]): string {
  const longestFirst = [...renames].sort((a, b) => b.old.length - a.old.length);
  const names = longestFirst.map((r) => r.old.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return text.replace(new RegExp(`(?<![\\p{L}\\p{N}_#/&@])#(${names})(?!-?[\\p{L}\\p{N}_])`, 'giu'), (whole, found: string) => {
    const match = renames.find((r) => sameTitle(r.old, found));
    return match ? `#${match.name}` : whole;
  });
}

/** The user's decisions on a plan, for the consultant. */
function describeReview(plan: CompanyPlan): string {
  const { accepted, declined, open } = decisions(plan);
  if (!accepted.length && !declined.length) return '';
  const list = (what: string, parts: typeof accepted) => (parts.length ? `\n${what}: ${parts.map(describePart).join(', ')}` : '');
  return `The user's decisions on it so far:${list('Accepted', accepted)}${list('Declined', declined)}${list('Not decided yet', open)}`;
}

/** "The user set up the plan: 2 new departments, 3 new agents, 1 rule." */
function describeSetup(plan: CompanyPlan): string {
  const parts = [
    [plan.departments.length, 'new department'],
    [plan.departments.reduce((n, d) => n + d.agents.length, 0) + plan.newAgents.length, 'new agent'],
    [plan.changes.length, 'changed agent'],
    [plan.removals.length, 'removed agent'],
    [plan.renames.length, 'renamed department'],
    [plan.rules.length, 'new rule']
  ] as const;
  const list = parts.filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}${n === 1 ? '' : 's'}`);
  return `The plan was set up: ${list.join(', ') || 'nothing changed'}.`;
}
