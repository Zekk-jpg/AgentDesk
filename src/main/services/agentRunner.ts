import type { Agent, Message, MessageStatus, TokenUsage } from '../../shared/domain';
import { transaction, type Db } from '../db/sqlite';
import { ProviderError, type ChatMessage, type ChatResult } from '../providers';
import { AgentRepository } from '../repositories/agentRepository';
import { ConversationRepository } from '../repositories/conversationRepository';
import { MessageRepository } from '../repositories/messageRepository';
import { ProviderRepository } from '../repositories/providerRepository';
import { RunRepository } from '../repositories/runRepository';
import { WorkspaceRepository } from '../repositories/workspaceRepository';
import { parseMentions } from './agentService';
import { UserError } from './errors';
import type { EventSink } from './events';
import type { ProviderService } from './providerService';

export interface RunnerOptions {
  /** How often streamed text is saved and pushed to the UI. */
  flushIntervalMs?: number;
  /** How many earlier messages an agent sees. */
  contextMessages?: number;
}

interface ActiveRun {
  controller: AbortController;
  conversationId: string;
  done: Promise<void>;
}

const INTERRUPTED = 'Interrupted: AgentDesk was closed while this reply was being written.';

/**
 * Decides which agents answer a user message and runs them: each run streams one reply into
 * one agent message. Every run ends in a final state (complete, error or cancelled), so no
 * conversation is left waiting on a reply that will never come.
 */
export class AgentRunner {
  private readonly agents: AgentRepository;
  private readonly conversations: ConversationRepository;
  private readonly workspaces: WorkspaceRepository;
  private readonly messages: MessageRepository;
  private readonly runs: RunRepository;
  private readonly providerRecords: ProviderRepository;
  private readonly active = new Map<string, ActiveRun>();
  private readonly flushIntervalMs: number;
  private readonly contextMessages: number;
  private closed = false;

  constructor(
    private readonly db: Db,
    private readonly events: EventSink,
    private readonly providers: Pick<ProviderService, 'resolve'>,
    options: RunnerOptions = {}
  ) {
    this.agents = new AgentRepository(db);
    this.conversations = new ConversationRepository(db);
    this.workspaces = new WorkspaceRepository(db);
    this.messages = new MessageRepository(db);
    this.runs = new RunRepository(db);
    this.providerRecords = new ProviderRepository(db);
    this.flushIntervalMs = options.flushIntervalMs ?? 80;
    this.contextMessages = options.contextMessages ?? 50;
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
    return this.pickResponders(message).map((agent) => this.startRun(agent, message));
  }

  private startRun(agent: Agent, trigger: Message): string {
    const conversationId = trigger.conversationId;
    const { runId, message } = transaction(this.db, () => {
      const id = this.runs.create({
        conversationId,
        agentId: agent.id,
        triggerMessageId: trigger.id,
        providerKind: agent.providerId ? (this.providerRecords.get(agent.providerId)?.kind ?? null) : null,
        model: agent.model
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
    entry.done = this.execute(runId, agent, trigger, message.id, controller.signal).finally(() => this.active.delete(runId));
    return runId;
  }

  private async execute(runId: string, agent: Agent, trigger: Message, messageId: string, signal: AbortSignal): Promise<void> {
    let text = '';
    let timer: ReturnType<typeof setTimeout> | undefined;

    const flush = () => {
      timer = undefined;
      if (this.closed) return;
      this.messages.update(messageId, { content: text });
      const current = this.messages.get(messageId);
      if (current) this.events.emit({ type: 'message.updated', message: current });
    };
    const onText = (delta: string) => {
      text += delta;
      timer ??= setTimeout(flush, this.flushIntervalMs);
    };

    let status: Exclude<MessageStatus, 'streaming'> = 'complete';
    let error: string | null = null;
    let usage: TokenUsage | null = null;
    try {
      const provider = await this.providers.resolve(agent.providerId);
      signal.throwIfAborted(); // stopped while the provider was being set up
      const request = {
        model: agent.model,
        system: this.systemPrompt(agent, trigger.conversationId),
        messages: this.context(agent, trigger),
        signal,
        onText
      };
      let result: ChatResult = await provider.chat(request);
      // Small or overloaded models sometimes return nothing; one retry usually fixes it.
      if (!text.trim() && result.stopReason === 'end' && !signal.aborted) {
        const first = result.usage;
        result = await provider.chat(request);
        if (first && result.usage) {
          result.usage = {
            inputTokens: first.inputTokens + result.usage.inputTokens,
            outputTokens: first.outputTokens + result.usage.outputTokens
          };
        }
      }
      usage = result.usage;
      // Some SDKs end a stream quietly when it is aborted instead of throwing.
      signal.throwIfAborted();
      if (result.stopReason === 'refusal') {
        status = 'error';
        error = 'The model declined to answer this request.';
      } else if (result.stopReason === 'max_tokens') {
        error = 'The reply reached the output limit and was cut short.';
      } else if (!text.trim()) {
        status = 'error';
        error = 'The model returned an empty reply.';
      }
    } catch (caught) {
      if (signal.aborted) {
        status = 'cancelled';
      } else {
        status = 'error';
        error = describeError(caught);
        if (!(caught instanceof UserError || caught instanceof ProviderError)) console.error('[agent run]', caught);
      }
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (this.closed) return; // the app is quitting; the next start marks this run interrupted
    transaction(this.db, () => {
      this.messages.update(messageId, { content: text, status, error });
      this.runs.finish(runId, { status, error, usage });
    });
    const final = this.messages.get(messageId);
    if (final) this.events.emit({ type: 'message.updated', message: final });
  }

  private systemPrompt(agent: Agent, conversationId: string): string {
    const conversation = this.conversations.get(conversationId);
    const workspace = conversation ? this.workspaces.get(conversation.workspaceId) : null;
    const others = this.agents.listMembers(conversationId).filter((a) => a.id !== agent.id);
    const lines = [
      `You are @${agent.name}, an AI agent in AgentDesk, a desktop app where a person and AI agents work together on software projects.`,
      workspace && conversation ? `This conversation is #${conversation.title} in the project "${workspace.name}".` : '',
      others.length > 0
        ? `Other agents here: ${others.map((a) => `@${a.name}`).join(', ')}. Their messages appear as "[@name]: ...".`
        : '',
      "You can't read or change the project's files yet; if a task needs that, say so.",
      'Reply in Markdown.'
    ].filter(Boolean);
    return agent.systemPrompt ? `${agent.systemPrompt}\n\n${lines.join('\n')}` : lines.join('\n');
  }

  /** Recent finished messages as a chat transcript from this agent's point of view. */
  private context(agent: Agent, trigger: Message): ChatMessage[] {
    const transcript: ChatMessage[] = [];
    for (const m of this.messages.recentFinished(trigger.conversationId, trigger.id, this.contextMessages)) {
      if (!m.content.trim() || m.authorKind === 'system') continue;
      const own = m.authorKind === 'agent' && m.authorId === agent.id;
      const entry: ChatMessage = own
        ? { role: 'assistant', content: m.content }
        : { role: 'user', content: m.authorKind === 'agent' ? `[@${m.authorName ?? 'agent'}]: ${m.content}` : m.content };
      const last = transcript.at(-1);
      if (last && last.role === entry.role) last.content += `\n\n${entry.content}`;
      else transcript.push(entry);
    }
    // Chat APIs expect the conversation to open with a user turn.
    while (transcript[0]?.role === 'assistant') transcript.shift();
    return transcript;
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

  isRunning(runId: string): boolean {
    return this.active.has(runId);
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
