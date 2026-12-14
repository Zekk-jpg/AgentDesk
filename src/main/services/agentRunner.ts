import type { Agent, ConversationSummary, Message, MessageStatus, TokenUsage, ToolStep } from '../../shared/domain';
import { describeTask, parseTextualToolCall, prepareCall, toolSpecs, toolsFor, type ToolContext } from '../agent/tools';
import { transaction, type Db } from '../db/sqlite';
import {
  ProviderError,
  type ChatImage,
  type ChatMessage,
  type ChatProvider,
  type ChatRequest,
  type ChatResult,
  type ToolCall,
  type ToolResult
} from '../providers';
import { AgentRepository } from '../repositories/agentRepository';
import { AttachmentRepository } from '../repositories/attachmentRepository';
import { ConversationRepository } from '../repositories/conversationRepository';
import { MessageRepository } from '../repositories/messageRepository';
import { ProviderRepository } from '../repositories/providerRepository';
import { RunRepository } from '../repositories/runRepository';
import { SummaryRepository } from '../repositories/summaryRepository';
import { ToolCallRepository } from '../repositories/toolCallRepository';
import { WorkspaceRepository } from '../repositories/workspaceRepository';
import { FileView } from '../workspace/fileView';
import { parseMentions } from './agentService';
import type { ChangeSetService } from './changeSetService';
import { planContext, SUMMARY_SYSTEM, summaryInput, toTranscript, type ContextLimits } from './contextBuilder';
import { UserError } from './errors';
import type { EventSink } from './events';
import type { ProviderService } from './providerService';
import type { TaskService } from './taskService';

export interface RunnerOptions {
  /** How often streamed text is saved and pushed to the UI. */
  flushIntervalMs?: number;
  /** How many earlier messages an agent sees, at most. */
  contextMessages?: number;
  /** Rough size of the earlier messages an agent sees, in characters; older ones are summarized. */
  contextChars?: number;
}

/** Messages after the summary that are loaded to build a context. */
const MAX_LOADED_MESSAGES = 400;

/** Where a run sits in a chain of agents mentioning each other. */
interface Chain {
  /** 0 for a reply to a person; n for the n-th agent in a row. */
  depth: number;
  /** The person's message that started it all. */
  rootMessageId: string;
}

/** How many agents in a row may hand the conversation on before a person must step in. */
export const MAX_CHAIN_DEPTH = 4;
/** How many agent replies one message from a person may lead to in total. */
export const MAX_RUNS_PER_MESSAGE = 12;
/** Open tasks listed in an agent's instructions. */
const TASKS_IN_PROMPT = 30;

interface ActiveRun {
  controller: AbortController;
  conversationId: string;
  done: Promise<void>;
}

const INTERRUPTED = 'Interrupted: AgentDesk was closed while this reply was being written.';
const WRAP_UP =
  'You have used all your steps for this reply. Do not call any more tools. Summarize what you did, what you changed, and what is still left to do.';

/** Joins the usage of several model calls. */
function addUsage(total: TokenUsage | null, more: TokenUsage | null): TokenUsage | null {
  if (!more) return total;
  if (!total) return { ...more };
  return { inputTokens: total.inputTokens + more.inputTokens, outputTokens: total.outputTokens + more.outputTokens };
}

/**
 * Decides which agents answer a user message and runs them. A run is a loop: call the model,
 * run the tools it asks for, repeat, until it answers without tools or reaches its step limit
 * (then it is asked to summarize). Text streams into one agent message; file changes go to the
 * conversation's pending change set. Every run ends complete, error or cancelled, so no
 * conversation is left waiting. Runs in one conversation take turns.
 */
export class AgentRunner {
  private readonly agents: AgentRepository;
  private readonly conversations: ConversationRepository;
  private readonly workspaces: WorkspaceRepository;
  private readonly messages: MessageRepository;
  private readonly runs: RunRepository;
  private readonly toolCalls: ToolCallRepository;
  private readonly providerRecords: ProviderRepository;
  private readonly active = new Map<string, ActiveRun>();
  /** Per conversation: resolves when its last queued run has finished. */
  private readonly queues = new Map<string, Promise<void>>();
  private readonly flushIntervalMs: number;
  private readonly attachments: AttachmentRepository;
  private readonly summaries: SummaryRepository;
  private readonly limits: ContextLimits;
  private closed = false;

  constructor(
    private readonly db: Db,
    private readonly events: EventSink,
    private readonly providers: Pick<ProviderService, 'resolve'>,
    private readonly changeSets: ChangeSetService,
    private readonly taskService: TaskService,
    options: RunnerOptions = {}
  ) {
    this.agents = new AgentRepository(db);
    this.conversations = new ConversationRepository(db);
    this.workspaces = new WorkspaceRepository(db);
    this.messages = new MessageRepository(db);
    this.runs = new RunRepository(db);
    this.toolCalls = new ToolCallRepository(db);
    this.providerRecords = new ProviderRepository(db);
    this.attachments = new AttachmentRepository(db);
    this.summaries = new SummaryRepository(db);
    changeSets.isConversationBusy = (conversationId) => this.isConversationBusy(conversationId);
    this.flushIntervalMs = options.flushIntervalMs ?? 80;
    this.limits = { messages: options.contextMessages ?? 50, chars: options.contextChars ?? 60_000 };
  }

  /** Call once at startup: fails runs a previous session left unfinished. */
  recoverInterrupted(): number {
    return this.runs.failInterrupted(INTERRUPTED);
  }

  /**
   * Who answers: every agent @mentioned in the message (joining the conversation if it wasn't
   * a member yet); with no mentions, the conversation's only agent, if it has exactly one.
   */
  pickResponders(message: Message): Agent[] {
    const members = this.agents.listMembers(message.conversationId);
    const mentioned = parseMentions(message.content)
      .map((name) => this.agents.findByName(name))
      .filter((agent): agent is Agent => agent !== null);
    if (mentioned.length > 0) {
      for (const agent of mentioned) {
        if (!members.some((m) => m.id === agent.id) && this.agents.addMember(message.conversationId, agent.id)) {
          this.events.emit({ type: 'conversation.agents.changed', conversationId: message.conversationId });
        }
      }
      return mentioned;
    }
    return members.length === 1 ? members : [];
  }

  /** Starts a run for each agent that should answer; returns their run ids. */
  handleUserMessage(message: Message): string[] {
    if (this.closed || message.authorKind !== 'user') return [];
    const chain: Chain = { depth: 0, rootMessageId: message.id };
    return this.pickResponders(message).map((agent) => this.startRun(agent, message, chain));
  }

  /**
   * After an agent's reply: the other agents of the conversation it @mentioned answer next,
   * within the chain limits. Mentions of agents outside the conversation are ignored.
   */
  private passOn(from: Agent, reply: Message, chain: Chain): void {
    const members = this.agents.listMembers(reply.conversationId);
    const targets = parseMentions(reply.content)
      .map((name) => members.find((m) => m.name.toLowerCase() === name.toLowerCase()))
      .filter((agent): agent is Agent => agent !== undefined && agent.id !== from.id);
    if (targets.length === 0) return;

    const next: Chain = { depth: chain.depth + 1, rootMessageId: chain.rootMessageId };
    const budget = MAX_RUNS_PER_MESSAGE - this.runs.countByRoot(chain.rootMessageId);
    const allowed = next.depth > MAX_CHAIN_DEPTH ? [] : targets.slice(0, Math.max(0, budget));
    for (const agent of allowed) this.startRun(agent, reply, next);

    const skipped = targets.slice(allowed.length);
    if (skipped.length > 0) {
      const names = skipped.map((a) => `@${a.name}`).join(', ');
      const why =
        next.depth > MAX_CHAIN_DEPTH
          ? `agents have handed the conversation to each other ${MAX_CHAIN_DEPTH} times in a row`
          : `your last message has already led to ${MAX_RUNS_PER_MESSAGE} agent replies`;
      this.systemMessage(reply.conversationId, `${names} ${skipped.length === 1 ? 'was' : 'were'} not asked to reply: ${why}. Mention an agent to continue.`);
    }
  }

  private systemMessage(conversationId: string, content: string): void {
    const message = transaction(this.db, () => {
      const created = this.messages.create({ conversationId, authorKind: 'system', content, status: 'complete' });
      this.conversations.touch(conversationId);
      return created;
    });
    this.events.emit({ type: 'message.created', message });
  }

  private startRun(agent: Agent, trigger: Message, chain: Chain): string {
    const conversationId = trigger.conversationId;
    const { runId, message } = transaction(this.db, () => {
      const id = this.runs.create({
        conversationId,
        agentId: agent.id,
        triggerMessageId: trigger.id,
        providerKind: agent.providerId ? (this.providerRecords.get(agent.providerId)?.kind ?? null) : null,
        model: agent.model,
        depth: chain.depth,
        rootMessageId: chain.rootMessageId
      });
      const created = this.messages.create({
        conversationId,
        authorKind: 'agent',
        authorId: agent.id,
        authorName: agent.name,
        content: '',
        status: 'streaming',
        runId: id
      });
      this.conversations.touch(conversationId);
      return { runId: id, message: created };
    });
    this.events.emit({ type: 'message.created', message });

    const controller = new AbortController();
    const entry: ActiveRun = { controller, conversationId, done: Promise.resolve() };
    this.active.set(runId, entry);
    // Runs in a conversation take turns: each sees the replies (and changes) before it.
    const previous = this.queues.get(conversationId) ?? Promise.resolve();
    const done = previous
      .then(() => this.execute(runId, agent, trigger, message.id, chain, controller.signal))
      .finally(() => {
        this.active.delete(runId);
        if (this.queues.get(conversationId) === done) this.queues.delete(conversationId);
      });
    entry.done = done;
    this.queues.set(conversationId, done);
    return runId;
  }

  private async execute(
    runId: string,
    agent: Agent,
    trigger: Message,
    messageId: string,
    chain: Chain,
    signal: AbortSignal
  ): Promise<void> {
    let text = '';
    /** Where the current model call's text starts (to drop it if the call is retried). */
    let turnStart = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const flush = () => {
      timer = undefined;
      if (this.closed) return;
      this.messages.update(messageId, { content: text });
      const current = this.messages.get(messageId);
      if (current) this.events.emit({ type: 'message.updated', message: current });
    };
    const scheduleFlush = () => {
      timer ??= setTimeout(flush, this.flushIntervalMs);
    };

    let status: Exclude<MessageStatus, 'streaming'> = 'complete';
    let error: string | null = null;
    let usage: TokenUsage | null = null;
    let view: FileView | null = null;
    let toolContext: ToolContext | null = null;
    let sentImages = false;
    const conversation = this.conversations.get(trigger.conversationId);

    try {
      signal.throwIfAborted();
      if (!conversation) throw new UserError('The conversation was deleted.');
      // May start a local model server first, which can take a while.
      const provider = await this.providers.resolve(agent.providerId, signal);
      signal.throwIfAborted(); // stopped while the provider was being set up

      const tools = toolsFor(agent.toolAccess);
      if (tools.length) {
        const sandbox = this.changeSets.sandboxFor(conversation.workspaceId);
        view = new FileView(sandbox, this.changeSets.pendingFiles(conversation.id));
        toolContext = { view, tasks: this.taskService.forAgent(conversation.workspaceId, conversation.id, agent.name) };
      }
      const specs = toolSpecs(tools);
      const context = await this.context(agent, trigger, provider, runId, signal);
      usage = addUsage(usage, context.usage);
      const history: ChatMessage[] = context.history;
      sentImages = history.some((m) => m.role === 'user' && m.images?.length);
      const system = this.systemPrompt(agent, conversation.id, tools.length > 0, context.summary);

      for (let iteration = 1; ; iteration++) {
        const wrapUp = iteration > agent.maxSteps;
        turnStart = text.length;
        let separated = false;
        const request: ChatRequest = {
          model: agent.model,
          system,
          messages: history,
          ...(specs.length && { tools: specs, toolChoice: wrapUp ? ('none' as const) : ('auto' as const) }),
          signal,
          onText: (delta) => {
            // Separate the text of successive model calls by a blank line.
            if (!separated && turnStart > 0 && delta.trim()) {
              text += '\n\n';
              separated = true;
            }
            if (text.length > 0 || delta.trim()) text += delta;
            scheduleFlush();
          },
          onRetry: () => {
            text = text.slice(0, turnStart);
            separated = false;
            scheduleFlush();
          }
        };
        let result: ChatResult = await provider.chat(request);
        usage = addUsage(usage, result.usage);
        // Small or overloaded models sometimes return nothing; one retry usually fixes it.
        if (iteration === 1 && !result.text.trim() && !result.toolCalls.length && result.stopReason === 'end') {
          signal.throwIfAborted();
          result = await provider.chat(request);
          usage = addUsage(usage, result.usage);
        }
        // Some SDKs end a stream quietly when it is aborted instead of throwing.
        signal.throwIfAborted();

        if (result.stopReason === 'refusal') {
          status = 'error';
          error = 'The model declined to answer this request.';
          break;
        }

        let calls = result.toolCalls;
        let textual = false;
        if (!calls.length && tools.length && !wrapUp) {
          const parsed = parseTextualToolCall(result.text, tools.map((t) => t.name));
          if (parsed) {
            calls = [{ id: `text_${iteration}`, name: parsed.name, input: parsed.input }];
            textual = true;
            // The JSON was the "reply"; don't show it as the agent's text.
            text = text.slice(0, turnStart);
            scheduleFlush();
          }
        }

        if (!calls.length || wrapUp) {
          if (result.stopReason === 'max_tokens') error = 'The reply reached the output limit and was cut short.';
          break;
        }
        if (result.stopReason === 'max_tokens') {
          // A tool input cut off at the limit can still look valid: never run it.
          status = 'error';
          error = 'The reply reached the output limit while calling a tool, so the tool was not run.';
          break;
        }

        const results = this.runTools(runId, conversation.id, iteration, tools, toolContext!, calls);
        const note = iteration === agent.maxSteps ? WRAP_UP : undefined;
        if (textual) {
          history.push({ role: 'assistant', content: result.text });
          history.push({
            role: 'user',
            content: `Result of ${calls[0]!.name}:\n${results[0]!.isError ? 'Error: ' : ''}${results[0]!.content}${note ? `\n\n${note}` : ''}`
          });
        } else {
          history.push({ role: 'assistant', content: result.text, toolCalls: calls, providerData: result.providerData });
          history.push({ role: 'tool', results, ...(note && { note }) });
        }
        signal.throwIfAborted();
      }

      if (status === 'complete' && !text.trim() && !view?.changes().length) {
        status = 'error';
        error = 'The model returned an empty reply.';
      }
    } catch (caught) {
      if (signal.aborted) {
        status = 'cancelled';
      } else {
        status = 'error';
        error = describeError(caught);
        if (sentImages && caught instanceof ProviderError) error += ' (If this model cannot read images, ask an agent with a vision model.)';
        if (!(caught instanceof UserError || caught instanceof ProviderError)) console.error('[agent run]', caught);
      }
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (this.closed) return; // the app is quitting; the next start marks this run interrupted

    // Keep the run's file changes as a pending change set, even if the run failed or was
    // stopped: the user decides. In auto mode, a run that finished is applied right away.
    let changeSetId: string | null = null;
    if (view && conversation) {
      try {
        changeSetId = this.changeSets.saveRunChanges({
          workspaceId: conversation.workspaceId,
          conversationId: conversation.id,
          agentId: agent.id,
          agentName: agent.name,
          files: view.changes()
        });
        const workspace = this.workspaces.get(conversation.workspaceId);
        if (changeSetId && status === 'complete' && workspace?.approvalMode === 'auto') {
          const applied = this.changeSets.autoApply(changeSetId);
          if (!applied.ok) {
            error = 'Some files changed on disk while the agent worked, so its changes were not applied. Review them in Changes.';
          }
        }
      } catch (saveError) {
        console.error('[agent run] saving changes failed:', saveError);
        error = `The file changes could not be saved: ${describeError(saveError)}`;
      }
    }

    transaction(this.db, () => {
      this.messages.update(messageId, { content: text, status, error });
      this.runs.finish(runId, { status, error, usage });
      this.runs.setChangeSet(runId, changeSetId);
    });
    const final = this.messages.get(messageId);
    if (final) this.events.emit({ type: 'message.updated', message: final });
    if (final && status === 'complete') this.passOn(agent, final, chain);
  }

  private runTools(
    runId: string,
    conversationId: string,
    iteration: number,
    tools: ReturnType<typeof toolsFor>,
    ctx: ToolContext,
    calls: ToolCall[]
  ): ToolResult[] {
    return calls.map((call) => {
      const prepared = prepareCall(tools, ctx, call.name, call.input);
      let step: ToolStep = this.toolCalls.start({ runId, iteration, name: call.name, target: prepared.target, input: call.input });
      this.events.emit({ type: 'run.step', conversationId, step });
      const started = performance.now();
      const outcome = prepared.run();
      step = this.toolCalls.finish(step, {
        ok: outcome.ok,
        detail: outcome.summary.slice(0, 300),
        durationMs: Math.round(performance.now() - started)
      });
      this.events.emit({ type: 'run.step', conversationId, step });
      return { callId: call.id, content: outcome.content, isError: !outcome.ok };
    });
  }

  private systemPrompt(agent: Agent, conversationId: string, hasTools: boolean, summary: ConversationSummary | null): string {
    const conversation = this.conversations.get(conversationId);
    const workspace = conversation ? this.workspaces.get(conversation.workspaceId) : null;
    const others = this.agents.listMembers(conversationId).filter((a) => a.id !== agent.id);
    let fileLine: string;
    if (!hasTools) {
      fileLine = "You can't read or change the project's files; if a task needs that, say so.";
    } else if (agent.toolAccess === 'read') {
      fileLine =
        'You can read and search the project with your tools (paths are relative to the project root), but not change files: describe the changes you suggest instead.';
    } else {
      const auto = workspace?.approvalMode === 'auto';
      fileLine = [
        'You can read, search and change the project with your tools. Paths are relative to the project root.',
        auto
          ? 'Your file changes are applied to the project when you finish your reply; the user can undo them.'
          : 'Your file changes are not written to disk right away: they are collected and shown to the user, who approves or rejects them. Until then you see your own changes when you read the files.',
        'Read a file before you change it, prefer edit_file for small changes, and keep changes focused on the request.',
        'At the end, say briefly what you changed.'
      ].join(' ');
    }
    const lines = [
      `You are @${agent.name}, an AI agent in AgentDesk, a desktop app where a person and AI agents work together on software projects.`,
      workspace && conversation ? `This conversation is #${conversation.title} in the project "${workspace.name}".` : '',
      others.length > 0
        ? `Other agents here: ${others.map((a) => `@${a.name}`).join(', ')}. Their messages appear as "[@name]: ...". To ask one of them to act, mention it with @name in your reply; it answers after you. Mention an agent only when you want it to do something.`
        : '',
      fileLine,
      hasTools && workspace ? this.taskLines(workspace.id) : '',
      'Reply in Markdown.',
      summary ? `\nSummary of the earlier part of this conversation (those messages are not shown):\n${summary.content}` : ''
    ].filter(Boolean);
    return agent.systemPrompt ? `${agent.systemPrompt}\n\n${lines.join('\n')}` : lines.join('\n');
  }

  private taskLines(workspaceId: string): string {
    const open = this.taskService.openTasks(workspaceId);
    const head =
      'The project has a shared task board (list_tasks, create_task, update_task). Use it to plan and hand off work that takes several steps or agents, and keep the status of tasks you work on current.';
    if (open.length === 0) return head;
    const shown = open.slice(0, TASKS_IN_PROMPT).map((t) => describeTask(t).split('\n')[0]);
    const more = open.length > shown.length ? `\n(${open.length - shown.length} more; use list_tasks)` : '';
    return `${head}\nOpen tasks:\n${shown.join('\n')}${more}`;
  }

  /**
   * The conversation as this agent sees it: the summary of its older part, if any, and the
   * recent messages. When the recent messages outgrow the limits, the older ones are first
   * summarized with the agent's own model; if that fails, they are just left out.
   */
  private async context(
    agent: Agent,
    trigger: Message,
    provider: ChatProvider,
    runId: string,
    signal: AbortSignal
  ): Promise<{ history: ChatMessage[]; summary: ConversationSummary | null; usage: TokenUsage | null }> {
    let summary = this.summaries.latest(trigger.conversationId);
    const messages = this.messages
      .finishedBetween(trigger.conversationId, summary?.throughMessageId ?? null, trigger.id, MAX_LOADED_MESSAGES)
      .filter((m) => m.authorKind !== 'system' && (m.content.trim() || m.attachments.length));
    const plan = planContext(messages, this.limits);
    let recent = plan.recent;
    let usage: TokenUsage | null = null;
    if (plan.toSummarize.length) {
      try {
        const made = await this.summarize(agent, provider, summary, plan.toSummarize, runId, trigger.conversationId, signal);
        summary = made.summary;
        usage = made.usage;
      } catch (error) {
        if (signal.aborted) throw error;
        console.warn('[agent run] summarizing failed:', error instanceof Error ? error.message : error);
        recent = plan.fallback;
      }
    }
    const images = new Map<string, ChatImage>();
    const withImages = recent.filter((m) => m.attachments.length).map((m) => m.id);
    for (const a of this.attachments.forMessages(withImages)) images.set(a.id, { mime: a.mime, data: Buffer.from(a.data).toString('base64') });
    return { history: toTranscript(agent, recent, images), summary, usage };
  }

  private async summarize(
    agent: Agent,
    provider: ChatProvider,
    previous: ConversationSummary | null,
    older: Message[],
    runId: string,
    conversationId: string,
    signal: AbortSignal
  ): Promise<{ summary: ConversationSummary; usage: TokenUsage | null }> {
    let step = this.toolCalls.start({
      runId,
      iteration: 0,
      name: 'summarize',
      target: `${older.length} earlier ${older.length === 1 ? 'message' : 'messages'}`,
      input: {}
    });
    this.events.emit({ type: 'run.step', conversationId, step });
    const started = performance.now();
    const finish = (ok: boolean, detail: string) => {
      step = this.toolCalls.finish(step, { ok, detail, durationMs: Math.round(performance.now() - started) });
      this.events.emit({ type: 'run.step', conversationId, step });
    };
    try {
      const result = await provider.chat({
        model: agent.model,
        system: SUMMARY_SYSTEM,
        messages: [{ role: 'user', content: summaryInput(previous?.content ?? null, older) }],
        signal,
        onText: () => {}
      });
      const content = result.text.trim();
      if (!content || result.stopReason === 'refusal') throw new ProviderError('The model returned no summary.');
      const summary = this.summaries.create({
        conversationId,
        content,
        messageCount: (previous?.messageCount ?? 0) + older.length,
        throughMessageId: older.at(-1)!.id,
        agentName: agent.name,
        model: agent.model
      });
      finish(true, `Summarized ${summary.messageCount} messages in ${content.length} characters.`);
      this.events.emit({ type: 'summary.changed', conversationId });
      return { summary, usage: result.usage };
    } catch (error) {
      finish(false, signal.aborted ? 'Stopped.' : `Left out instead: ${describeError(error)}`);
      throw error;
    }
  }

  /** Stops a run; its partial reply is kept and marked cancelled. Returns false if not running. */
  cancel(runId: string): boolean {
    const run = this.active.get(runId);
    if (!run) return false;
    run.controller.abort();
    return true;
  }

  cancelConversations(conversationIds: string[]): void {
    const ids = new Set(conversationIds);
    for (const run of this.active.values()) if (ids.has(run.conversationId)) run.controller.abort();
  }

  isConversationBusy(conversationId: string): boolean {
    for (const run of this.active.values()) if (run.conversationId === conversationId) return true;
    return false;
  }

  /** Stops every reply in a conversation, including ones waiting their turn. */
  cancelConversation(conversationId: string): void {
    this.cancelConversations([conversationId]);
  }

  isRunning(runId: string): boolean {
    return this.active.has(runId);
  }

  steps(runId: string): ToolStep[] {
    return this.toolCalls.listByRun(runId);
  }

  /** Resolves when every run in flight has finished (for tests and orderly shutdown). */
  async idle(): Promise<void> {
    while (this.active.size > 0) await Promise.all([...this.active.values()].map((r) => r.done));
  }

  /** The app is quitting: stop everything and touch the database no more. */
  shutdown(): void {
    this.closed = true;
    for (const run of this.active.values()) run.controller.abort();
  }
}

function describeError(error: unknown): string {
  if (error instanceof UserError || error instanceof ProviderError) return error.message;
  return `Unexpected error: ${error instanceof Error ? error.message : String(error)}`;
}
