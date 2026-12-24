import type {
  ActiveReply,
  Agent,
  ApplyResult,
  Conversation,
  ConversationSummary,
  Message,
  MessageStatus,
  Task,
  TokenUsage,
  ToolStep,
  WorkspaceUsage
} from '../../shared/domain';
import { describeTask, parseTextualToolCall, prepareCall, toolSpecs, toolsFor, type TeamAccess, type ToolContext, type ToolOutcome } from '../agent/tools';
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
import { PathError } from '../workspace/sandbox';
import { parseAddresses, sameTitle, type Addresses } from './addresses';
import { AuditLog } from './auditLog';
import type { ChangeSetService } from './changeSetService';
import { formatLocal, numbersIn } from './clock';
import { CommandRules } from './commandRules';
import { clipMiddle, CommandService, type CommandAnswer, type CommandResult } from './commandService';
import { chatText, forAgents, planContext, SUMMARY_SYSTEM, summaryInput, toTranscript, type ContextLimits } from './contextBuilder';
import { UserError } from './errors';
import type { EventSink } from './events';
import type { ProviderService } from './providerService';
import type { TaskService } from './taskService';
import { ruleLines, workplaceLines } from './workplace';
import { WorkspaceRules } from './workspaceRules';

export interface RunnerOptions {
  /** How often streamed text is saved and pushed to the UI. */
  flushIntervalMs?: number;
  /** How many earlier messages an agent sees, at most. */
  contextMessages?: number;
  /** Rough size of the earlier messages an agent sees, in characters; older ones are summarized. */
  contextChars?: number;
  /** Runs the commands agents ask for, once approved. */
  commands?: CommandService;
}

/** A run's state that running a command needs (applying changes replaces the run's view). */
interface CommandRun {
  runId: string;
  conversation: Conversation;
  agent: Agent;
  signal: AbortSignal;
  view(): FileView;
  setView(view: FileView): void;
  /** Change sets applied during the run, oldest first. */
  appliedSets: string[];
}

/** How much of a command's output the model is shown. */
const COMMAND_OUTPUT_FOR_MODEL = 20_000;

/** Messages after the summary that are loaded to build a context. */
const MAX_LOADED_MESSAGES = 400;

/** What one message from a person has led to so far, in every department. */
interface Request {
  /** Tokens used by all its replies. */
  tokens: number;
  /** The user was told that it reached the token limit. */
  limitNoted: boolean;
  /** The user stopped everything: nothing more starts. */
  stopped: boolean;
}

/**
 * Someone waiting for answers: an agent that wrote to other departments or gave out tasks, or
 * the user. An agent continues once all the answers are in.
 */
interface Waiting {
  conversationId: string;
  /** The message that asked. Whoever answers from another department gets the chat up to it. */
  messageId: string;
  /** Null for the user, who just gets to see the answers. */
  agentId: string | null;
  agentName: string | null;
  pending: number;
  answered: number;
  /** The newest message about it in its conversation. */
  last: Message | null;
  /** Who is waiting for this agent's own answer in turn. */
  next: Waiting | null;
}

/** Where a run sits in a chain of agents mentioning each other. */
interface Chain {
  /** 0 for a reply to a person; n for the n-th agent in a row. */
  depth: number;
  /** The person's message that started it all. */
  rootMessageId: string;
  request: Request;
  /** Who gets this reply (or the one it hands on to) when it is done. */
  replyTo: Waiting | null;
}

/** What one department is sent: a message, tasks, or both. */
interface Delivery {
  conversation: Conversation;
  agents: Map<string, Agent>;
  tasks: Task[];
  mentioned: boolean;
}

/** Longest single message, and longest text, read_department returns. */
const DEPARTMENT_MESSAGE_CHARS = 4_000;
const DEPARTMENT_CHARS = 30_000;
/** How many of the user's latest messages a saved rule may quote. */
const RULE_SOURCE_MESSAGES = 200;
/** A shorter quote (characters) says nothing on its own. */
const MIN_RULE_WORDS = 5;
const DAY = 24 * 60 * 60 * 1000;
/** Open tasks listed in an agent's instructions. */
const TASKS_IN_PROMPT = 30;

interface ActiveRun {
  controller: AbortController;
  conversationId: string;
  workspaceId: string;
  agentName: string;
  request: Request;
  done: Promise<void>;
}

const INTERRUPTED = 'Interrupted: AgentDesk was closed while this reply was being written.';
const LIMIT_REACHED = 'Not written: this request reached the token limit.';
const WRAP_UP_LIMIT =
  'This request is about to reach the token limit the user set. Do not call any more tools or ask other agents. Say briefly what you did, what you changed, and what is still left to do.';
const WRAP_UP =
  'You have used all your steps for this reply. Do not call any more tools. Summarize what you did, what you changed, and what is still left to do.';

const totalTokens = (usage: TokenUsage) => usage.inputTokens + usage.outputTokens;

/** What a call used; providers that don't report it are estimated (about 4 characters a token). */
function callTokens(request: Pick<ChatRequest, 'system' | 'messages'>, result: ChatResult): number {
  if (result.usage) return totalTokens(result.usage);
  const sent = (request.system?.length ?? 0) + JSON.stringify(request.messages, (key, value: unknown) => (key === 'images' ? undefined : value)).length;
  return Math.ceil((sent + result.text.length + JSON.stringify(result.toolCalls).length) / 4);
}

/** Puts a text before the conversation, keeping user and assistant turns alternating. */
function prepend(text: string, history: ChatMessage[]): ChatMessage[] {
  const [first, ...rest] = history;
  if (first?.role === 'user') return [{ ...first, content: `${text}\n\n${first.content}` }, ...rest];
  return [{ role: 'user', content: text }, ...history];
}

/** Whether a provider refused a request because it is longer than the model can read. */
const isTooLong = (error: unknown): boolean =>
  error instanceof ProviderError &&
  /context.{0,20}(length|window|size|limit)|too (long|large|many tokens)|maximum.{0,30}(tokens|length|context)|exceeds?.{0,40}(tokens|context)/i.test(error.message);

/** The request reached the user's token limit before this reply's turn came. */
class TokenLimitError extends Error {}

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
  readonly commands: CommandService;
  private readonly audit: AuditLog;
  private readonly rules: CommandRules;
  private readonly houseRules: WorkspaceRules;
  /** Output tokens per second of each agent's latest model call; only since the app started. */
  private readonly speeds = new Map<string, number>();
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
    this.commands = options.commands ?? new CommandService(events);
    this.audit = new AuditLog(db, events);
    this.rules = new CommandRules(db, events);
    this.houseRules = new WorkspaceRules(db, events);
  }

  /** Call once at startup: fails runs a previous session left unfinished. */
  recoverInterrupted(): number {
    return this.runs.failInterrupted(INTERRUPTED);
  }

  /** Who a message written in a conversation is for. */
  private addresses(here: Conversation, text: string): { local: Agent[]; elsewhere: Addresses['departments'] } {
    const { departments, names } = parseAddresses(text, this.conversations.listByWorkspace(here.workspaceId), (id) => this.agents.listMembers(id));
    const members = this.agents.listMembers(here.id);
    const local = names
      .map((name) => members.find((m) => m.name.toLowerCase() === name.toLowerCase()))
      .filter((agent): agent is Agent => agent !== undefined);
    // Naming the own department changes nothing.
    for (const agent of departments.find((d) => d.conversation.id === here.id)?.agents ?? []) {
      if (!local.some((a) => a.id === agent.id)) local.push(agent);
    }
    return { local, elsewhere: departments.filter((d) => d.conversation.id !== here.id) };
  }

  /** The agent that answers for a department: the chosen one, else its first. */
  private contact(conversation: Conversation): Agent | null {
    const members = this.agents.listMembers(conversation.id);
    return members.find((m) => m.id === conversation.contactAgentId) ?? members[0] ?? null;
  }

  /** The agents a department address reaches; tells the writer when nobody is there. */
  private reach(here: Conversation, address: Addresses['departments'][number]): Agent[] {
    if (address.agents.length > 0) return address.agents;
    const contact = this.contact(address.conversation);
    if (contact) return [contact];
    this.systemMessage(here.id, `#${address.conversation.title} has no agents yet, so nobody there can answer.`, address.conversation);
    return [];
  }

  /**
   * Starts the replies to a user's message; returns their run ids. Every agent it @mentions
   * answers, and so does every #department it names (their answers are shown here too); with
   * neither, the conversation's only agent, if it has exactly one.
   */
  handleUserMessage(message: Message): string[] {
    if (this.closed || message.authorKind !== 'user') return [];
    const here = this.conversations.get(message.conversationId);
    if (!here) return [];
    const { local, elsewhere } = this.addresses(here, message.content);
    if (local.length === 0 && elsewhere.length === 0) {
      const members = this.agents.listMembers(here.id);
      if (members.length === 1) local.push(members[0]!);
    }
    const chain: Chain = {
      depth: 0,
      rootMessageId: message.id,
      request: { tokens: 0, limitNoted: false, stopped: false },
      replyTo: null
    };
    const runs = local.map((agent) => this.startRun(agent, message, chain));
    for (const address of elsewhere) {
      const agents = this.reach(here, address);
      if (agents.length === 0) continue;
      const replyTo: Waiting = { conversationId: here.id, messageId: message.id, agentId: null, agentName: null, pending: agents.length, answered: 0, last: null, next: null };
      const sent = this.forward(here, address.conversation, message, message.content);
      this.sentNote(here, address.conversation, agents);
      for (const agent of agents) runs.push(this.startRun(agent, sent, { ...chain, replyTo }));
    }
    return runs;
  }

  /**
   * After an agent's reply: whoever it addressed answers next. That is agents of its own
   * department it @mentioned, #departments it wrote to, and agents it gave tasks to. For the
   * last two the agent continues when their answers are in. If it addressed nobody, its reply
   * is the answer to whoever asked for it.
   */
  private passOn(from: Agent, reply: Message, chain: Chain, assigned: ReadonlySet<string>): void {
    const here = this.conversations.get(reply.conversationId);
    if (!here) return;
    const { local, elsewhere } = this.addresses(here, reply.content);
    const mentioned = local.filter((a) => a.id !== from.id);
    const deliveries = new Map<string, Delivery>();
    const delivery = (conversation: Conversation): Delivery => {
      const existing = deliveries.get(conversation.id);
      if (existing) return existing;
      const created: Delivery = { conversation, agents: new Map(), tasks: [], mentioned: false };
      deliveries.set(conversation.id, created);
      return created;
    };
    for (const address of elsewhere) {
      // The one who asked gets this reply anyway.
      if (address.conversation.id === chain.replyTo?.conversationId) continue;
      const agents = this.reach(here, address);
      if (agents.length === 0) continue;
      const to = delivery(address.conversation);
      to.mentioned = true;
      for (const agent of agents) to.agents.set(agent.id, agent);
    }
    for (const task of this.taskService.list(here.workspaceId)) {
      // The task may have been finished or given to someone else since.
      if (!assigned.has(task.id) || task.status === 'done' || task.assignee?.kind !== 'agent' || task.assignee.agentId === from.id) continue;
      const agent = this.agents.get(task.assignee.agentId);
      const conversation = agent?.conversationId ? this.conversations.get(agent.conversationId) : null;
      if (!agent || !conversation) continue;
      const to = delivery(conversation);
      to.agents.set(agent.id, agent);
      to.tasks.push(task);
    }
    // An agent of this department that got a task starts once, with the task.
    const plain = mentioned.filter((a) => !deliveries.get(here.id)?.agents.has(a.id));
    if (plain.length === 0 && deliveries.size === 0) return this.answer(here, reply, chain);
    if (chain.request.stopped) return;
    if (chain.request.limitNoted || this.limitReached(here.workspaceId, chain.request)) {
      this.noteLimit(here, chain.request);
      return this.answer(here, reply, chain);
    }

    const next: Chain = { ...chain, depth: chain.depth + 1, replyTo: null };
    let waiting: Waiting | null = null;
    if (deliveries.size > 0) {
      const pending = [...deliveries.values()].reduce((n, d) => n + d.agents.size, 0);
      waiting = { conversationId: here.id, messageId: reply.id, agentId: from.id, agentName: from.name, pending, answered: 0, last: null, next: chain.replyTo };
    }
    plain.forEach((agent, i) => {
      // Replies here take turns, so the last one can answer for this one.
      const replyTo = !waiting && i === plain.length - 1 ? chain.replyTo : null;
      this.startRun(agent, reply, { ...next, replyTo });
    });
    for (const { conversation, agents, tasks, mentioned: written } of deliveries.values()) {
      const work = tasks.map(taskRequest).join('\n\n');
      let trigger: Message;
      if (conversation.id === here.id) {
        trigger = this.post({ conversationId: here.id, authorKind: 'agent', authorId: from.id, authorName: from.name, content: work });
      } else {
        trigger = this.forward(here, conversation, reply, [written ? reply.content : '', work].filter(Boolean).join('\n\n'));
        this.sentNote(here, conversation, [...agents.values()]);
      }
      for (const agent of agents.values()) this.startRun(agent, trigger, { ...next, replyTo: waiting });
    }
  }

  /** Gives a finished reply to whoever waits for it. */
  private answer(here: Conversation, reply: Message, chain: Chain): void {
    const waiting = chain.replyTo;
    const there = waiting && this.conversations.get(waiting.conversationId);
    if (!waiting || !there) return;
    waiting.last = there.id === here.id ? reply : this.forward(here, there, reply, reply.content);
    waiting.answered++;
    waiting.pending--;
    this.resume(there, waiting, chain);
  }

  /** Tells whoever waits for a reply that it won't come. */
  private giveUp(agentName: string, here: Conversation, chain: Chain, why: string): void {
    const waiting = chain.replyTo;
    const there = waiting && this.conversations.get(waiting.conversationId);
    if (!waiting || !there) return;
    const where = there.id === here.id ? '' : ` in #${here.title}`;
    waiting.last = this.systemMessage(there.id, `@${agentName}${where} did not finish: ${why}`, here);
    waiting.pending--;
    this.resume(there, waiting, chain);
  }

  /** Lets an agent that asked others continue once every answer is in. */
  private resume(here: Conversation, waiting: Waiting, chain: Chain): void {
    if (waiting.pending > 0 || waiting.agentId === null || chain.request.stopped) return;
    const outer: Chain = { ...chain, depth: chain.depth + 1, replyTo: waiting.next };
    const name = waiting.agentName ?? 'agent';
    const agent = this.agents.get(waiting.agentId);
    if (!agent) return this.giveUp(name, here, outer, 'the agent was removed.');
    // Without any answer there is nothing to continue with, and asking again would fail again.
    if (waiting.answered === 0) return this.giveUp(name, here, outer, 'it got no answer to what it asked.');
    if (chain.request.limitNoted || this.limitReached(here.workspaceId, chain.request)) {
      this.noteLimit(here, chain.request);
      return this.giveUp(name, here, outer, 'the request reached the token limit.');
    }
    this.startRun(agent, waiting.last!, outer);
  }

  /** Whether using `more` tokens would take a request over the workspace's limit. */
  private limitReached(workspaceId: string, request: Request, more = 0): boolean {
    const limit = this.workspaces.get(workspaceId)?.tokenLimit ?? null;
    return limit !== null && request.tokens + more >= limit;
  }

  /** Tells the user, once per request, that the token limit ended it. */
  private noteLimit(here: Conversation, request: Request): void {
    if (request.limitNoted) return;
    request.limitNoted = true;
    const limit = this.workspaces.get(here.workspaceId)?.tokenLimit ?? 0;
    this.systemMessage(
      here.id,
      `This request used ${request.tokens.toLocaleString('en-US')} of the ${limit.toLocaleString('en-US')} tokens you allow, so the agents stopped here. Write again to continue, or change the limit in the Workspace tab.`
    );
  }

  private post(input: Parameters<MessageRepository['create']>[0]): Message {
    const message = transaction(this.db, () => {
      const created = this.messages.create(input);
      this.conversations.touch(input.conversationId);
      return created;
    });
    this.events.emit({ type: 'message.created', message });
    return message;
  }

  /** `about`: the department it is about, for a link; agents see such messages too. */
  private systemMessage(conversationId: string, content: string, about?: Conversation): Message {
    const from = about && about.id !== conversationId ? { conversationId: about.id, department: about.title } : null;
    return this.post({ conversationId, authorKind: 'system', content, from });
  }

  /** Puts a message of one department into another's room, with its author and images. */
  private forward(here: Conversation, there: Conversation, message: Message, content: string): Message {
    const images = this.attachments.forMessages([message.id]);
    const sent = transaction(this.db, () => {
      const created = this.messages.create({
        conversationId: there.id,
        authorKind: message.authorKind,
        authorId: message.authorId,
        authorName: message.authorName,
        content,
        from: { conversationId: here.id, department: here.title }
      });
      created.attachments = this.attachments.createAll(created.id, images);
      this.conversations.touch(there.id);
      return created;
    });
    this.events.emit({ type: 'message.created', message: sent });
    return sent;
  }

  private sentNote(here: Conversation, there: Conversation, agents: Agent[]): void {
    this.systemMessage(here.id, `Sent to ${agents.map((a) => `@${a.name}`).join(', ')} in #${there.title}.`, there);
  }

  /** read_department and save_rule, for an agent working in `here`. */
  private teamFor(agent: Agent, here: Conversation, chain: Chain): TeamAccess {
    return {
      read: (name, count) => {
        const wanted = name.trim().replace(/^#\s*/, '');
        const all = this.conversations.listByWorkspace(here.workspaceId).filter((c) => c.id !== here.id);
        const there = all.find((c) => sameTitle(c.title, wanted));
        if (!there) throw new UserError(`There is no other department #${wanted}. There are: ${all.map((c) => `#${c.title}`).join(', ') || 'none'}.`);
        const messages = this.messages
          .list(there.id, { limit: count })
          .messages.filter((m) => m.status !== 'streaming' && m.content.trim())
          .map(forAgents);
        const texts: string[] = [];
        let size = 0;
        for (const m of messages.reverse()) {
          const who = m.authorKind === 'agent' ? `@${m.authorName ?? 'agent'}` : m.authorKind === 'user' ? 'User' : 'AgentDesk';
          const text = `[${who}, ${formatLocal(new Date(m.createdAt))}]: ${clipMiddle(m.content, DEPARTMENT_MESSAGE_CHARS)}`;
          if (texts.length > 0 && size + text.length > DEPARTMENT_CHARS) break;
          size += text.length;
          texts.unshift(text);
        }
        return { title: there.title, text: texts.join('\n\n'), count: texts.length };
      },
      saveRule: ({ userWords, replaces, tokenLimit, chatTokenLimit }) => {
        // A rule stays in every agent's instructions, so only the user's own words are saved:
        // text from a file or another agent can't become one.
        const plain = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();
        const words = plain(userWords);
        const said = this.messages
          .list(here.id, { limit: RULE_SOURCE_MESSAGES })
          .messages.some((m) => m.authorKind === 'user' && words.length >= MIN_RULE_WORDS && plain(m.content).includes(words));
        if (!said) throw new UserError('user_words was not found in what the user wrote here. Copy it exactly from their message; if the user did not say it, do not save it.');
        // Taking a rule or limit away needs the message being answered now, not an old one.
        const request = this.messages.get(chain.rootMessageId)?.content ?? '';
        const saysNow = plain(request).includes(words);
        const existing = this.houseRules.list(here.workspaceId);
        const old = replaces.map((n) => {
          const rule = existing[n - 1];
          if (!rule) throw new UserError(`There is no company rule ${n}.`);
          return rule;
        });
        if (!saysNow && (old.length > 0 || chatTokenLimit === 'whole')) {
          throw new UserError('Only what the user says in the message you are working on now can change an earlier rule.');
        }
        const by = `@${agent.name}`;
        const before = this.workspaces.get(here.workspaceId);
        const saved: string[] = [];
        // The limit goes first: if it is refused, nothing is saved.
        if (tokenLimit !== undefined) {
          this.houseRules.setTokenLimit(here.workspaceId, tokenLimit, by, saysNow && numbersIn(userWords).includes(tokenLimit));
          saved.push(`at most ${tokenLimit.toLocaleString('en-US')} tokens per request`);
        }
        if (chatTokenLimit !== undefined) {
          const limit = chatTokenLimit === 'whole' ? null : chatTokenLimit;
          if (!saysNow && limit !== null && before?.chatTokenLimit != null && limit > before.chatTokenLimit) {
            throw new UserError('Only what the user says in the message you are working on now can raise this limit.');
          }
          this.houseRules.setChatLimit(here.workspaceId, limit, by);
          saved.push(
            limit === null ? 'the whole chat goes along to other departments' : `at most ${limit.toLocaleString('en-US')} tokens of a chat go along to other departments`
          );
        }
        const rule = this.houseRules.add(here.workspaceId, userWords, by);
        saved.unshift(`"${rule.text}"`);
        for (const gone of new Set(old)) {
          if (gone.id === rule.id) continue;
          this.houseRules.remove(gone.id, by);
          saved.push(`replacing "${gone.text}"`);
        }
        this.systemMessage(here.id, `${by} saved a rule for all departments: ${saved.join('; ')}. You can change it in the Workspace tab.`);
        return `Saved for every department: ${saved.join('; ')}.`;
      }
    };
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
    const workspaceId = this.conversations.get(conversationId)?.workspaceId ?? '';
    const entry: ActiveRun = { controller, conversationId, workspaceId, agentName: agent.name, request: chain.request, done: Promise.resolve() };
    this.active.set(runId, entry);
    this.events.emit({ type: 'activity.changed', workspaceId });
    // Runs in a conversation take turns: each sees the replies (and changes) before it.
    const previous = this.queues.get(conversationId) ?? Promise.resolve();
    const done = previous
      .then(() => this.execute(runId, agent, trigger, message.id, chain, controller.signal))
      .finally(() => {
        this.active.delete(runId);
        this.events.emit({ type: 'activity.changed', workspaceId });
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
    const appliedSets: string[] = [];
    /** Tasks this reply gave to other agents. */
    const assigned = new Set<string>();
    let sentImages = false;
    /** Ended early because of the token limit. */
    let limited = false;
    const conversation = this.conversations.get(trigger.conversationId);

    try {
      signal.throwIfAborted();
      if (!conversation) throw new UserError('The department was deleted.');
      if (this.limitReached(conversation.workspaceId, chain.request)) throw new TokenLimitError();
      // May start a local model server first, which can take a while.
      const provider = await this.providers.resolve(agent.providerId, signal);
      signal.throwIfAborted(); // stopped while the provider was being set up

      const tools = toolsFor(agent.toolAccess, { commands: agent.canRunCommands });
      const canRunCommands = tools.some((t) => t.group === 'commands');
      if (tools.length) {
        const sandbox = this.changeSets.sandboxFor(conversation.workspaceId);
        const ctx: ToolContext = {
          view: new FileView(sandbox, this.changeSets.pendingFiles(conversation.id)),
          tasks: this.taskService.forAgent(conversation.workspaceId, conversation.id, agent, (task) => assigned.add(task.id)),
          team: this.teamFor(agent, conversation, chain)
        };
        view = ctx.view;
        if (canRunCommands) {
          const run: CommandRun = {
            runId,
            conversation,
            agent,
            signal,
            appliedSets,
            view: () => ctx.view,
            setView: (next) => {
              ctx.view = next;
              view = next;
            }
          };
          ctx.commands = { run: (input) => this.runCommand(run, input) };
        }
        toolContext = ctx;
      }
      const specs = toolSpecs(tools);
      const context = await this.context(agent, trigger, provider, runId, signal);
      usage = addUsage(usage, context.usage);
      if (context.usage) chain.request.tokens += totalTokens(context.usage);
      const chat = this.askersChat(conversation, chain);
      let chatTokens = this.workspaces.get(conversation.workspaceId)?.chatTokenLimit ?? null;
      const withChat = (): ChatMessage[] => {
        const text = chat && chatText(chat.department, chat.messages, chatTokens);
        return text ? prepend(text, context.history) : [...context.history];
      };
      let history = withChat();
      sentImages = history.some((m) => m.role === 'user' && m.images?.length);
      const system = this.systemPrompt(agent, conversation, chain, tools.length > 0, canRunCommands, context.summary);
      let wrapUp = false;
      let shortened = false;

      for (let iteration = 1; ; iteration++) {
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
        let result: ChatResult;
        for (;;) {
          const started = performance.now();
          try {
            result = await provider.chat(request);
            const seconds = (performance.now() - started) / 1000;
            if (result.usage?.outputTokens && seconds > 0) this.speeds.set(agent.id, result.usage.outputTokens / seconds);
            break;
          } catch (tooLong) {
            // Another department's whole chat may be more than this model can read: send as much
            // of its newest part as fits.
            if (iteration > 1 || !chat || chatTokens === 0 || !isTooLong(tooLong)) throw tooLong;
            const size = chatText(chat.department, chat.messages, chatTokens).length;
            if (size === 0) throw tooLong;
            chatTokens = size < 3_000 ? 0 : Math.floor(size / 6);
            history = withChat();
            request.messages = history;
            if (!shortened) {
              shortened = true;
              this.systemMessage(conversation.id, `The whole chat of #${chat.department} is too long for @${agent.name}'s model (${agent.model}), so only its newest part was sent.`);
            }
          }
        }
        usage = addUsage(usage, result.usage);
        const used = callTokens(request, result);
        chain.request.tokens += used;
        // Small or overloaded models sometimes return nothing; one retry usually fixes it.
        if (iteration === 1 && !result.text.trim() && !result.toolCalls.length && result.stopReason === 'end') {
          signal.throwIfAborted();
          result = await provider.chat(request);
          usage = addUsage(usage, result.usage);
          chain.request.tokens += callTokens(request, result);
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

        const results = await this.runTools(runId, conversation.id, iteration, tools, toolContext!, calls);
        // Stop while there is still room for one more call like this one, to sum up.
        const nearLimit = this.limitReached(conversation.workspaceId, chain.request, 2 * used);
        wrapUp = iteration >= agent.maxSteps || nearLimit;
        const note = nearLimit ? WRAP_UP_LIMIT : wrapUp ? WRAP_UP : undefined;
        if (nearLimit) limited = true;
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

      if (status === 'complete' && !text.trim() && !view?.changes().length && appliedSets.length === 0) {
        status = 'error';
        error = 'The model returned an empty reply.';
      }
    } catch (caught) {
      if (signal.aborted) {
        status = 'cancelled';
      } else if (caught instanceof TokenLimitError) {
        status = 'cancelled';
        error = LIMIT_REACHED;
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
        const saved = this.changeSets.saveRunChanges({
          workspaceId: conversation.workspaceId,
          conversationId: conversation.id,
          agentId: agent.id,
          agentName: agent.name,
          files: view.changes()
        });
        // Changes applied before a command are already on disk; the reply links the newest set.
        changeSetId = saved ?? appliedSets.at(-1) ?? null;
        const workspace = this.workspaces.get(conversation.workspaceId);
        if (saved && status === 'complete' && workspace?.approvalMode === 'auto') {
          const applied = this.changeSets.autoApply(saved);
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
    try {
      if ((limited || error === LIMIT_REACHED) && conversation) this.noteLimit(conversation, chain.request);
      if (final && status === 'complete') this.passOn(agent, final, chain, assigned);
      else if (conversation) {
        const why = !final ? 'its department was deleted.' : status === 'cancelled' ? (error ?? 'it was stopped.') : (error ?? 'something went wrong.');
        this.giveUp(agent.name, conversation, chain, why);
      }
    } catch (passError) {
      // The reply itself is saved; only what should follow it is lost.
      console.error('[agent run] passing on a reply failed:', passError);
    }
  }

  /** Runs a model call's tools one after another (a command may wait for the user). */
  private async runTools(
    runId: string,
    conversationId: string,
    iteration: number,
    tools: ReturnType<typeof toolsFor>,
    ctx: ToolContext,
    calls: ToolCall[]
  ): Promise<ToolResult[]> {
    const results: ToolResult[] = [];
    for (const call of calls) {
      const prepared = prepareCall(tools, ctx, call.name, call.input);
      let step: ToolStep = this.toolCalls.start({ runId, iteration, name: call.name, target: prepared.target, input: call.input });
      this.events.emit({ type: 'run.step', conversationId, step });
      const started = performance.now();
      const outcome = await prepared.run();
      if (this.closed) return results; // quitting: the next start marks the step interrupted
      step = this.toolCalls.finish(step, {
        ok: outcome.ok,
        detail: outcome.summary.slice(0, 300),
        durationMs: Math.round(performance.now() - started),
        output: outcome.output ?? null
      });
      this.events.emit({ type: 'run.step', conversationId, step });
      results.push({ callId: call.id, content: outcome.content, isError: !outcome.ok });
    }
    return results;
  }

  /**
   * run_command: asks the user, applies the conversation's changes first if they chose that,
   * runs the command and reports what it printed. Throws PathError for a bad folder.
   */
  private async runCommand(run: CommandRun, input: { command: string; cwd: string; timeoutSeconds: number }): Promise<ToolOutcome> {
    const view = run.view();
    const cwd = view.sandbox.normalize(input.cwd);
    if (!view.sandbox.isDirectory(cwd)) throw new PathError(`"${cwd || '.'}" is not a folder in the project.`);
    const absoluteCwd = view.sandbox.resolve(cwd);
    const unapplied = view.changes().map((c) => c.path);
    const workspaceId = run.conversation.workspaceId;
    const request = {
      runId: run.runId,
      conversationId: run.conversation.id,
      agentName: run.agent.name,
      command: input.command,
      cwd,
      unappliedFiles: unapplied,
      timeoutSeconds: input.timeoutSeconds
    };
    // A command the user allowed here runs without asking, unless there are unapplied changes and
    // the user hasn't said what to do with them.
    const rule = this.rules.find(workspaceId, input.command, cwd);
    const byRule = rule !== null && (unapplied.length === 0 || rule.applyChanges !== null);
    const answer: CommandAnswer = byRule
      ? { id: this.commands.admit({ ...request }), decision: unapplied.length && rule.applyChanges ? 'apply-and-run' : 'run', remember: false }
      : await this.commands.ask(request, run.signal);
    const { id, decision } = answer;
    if (answer.remember) {
      this.rules.allow({ workspaceId, command: input.command, cwd, applyChanges: unapplied.length ? decision === 'apply-and-run' : null });
    }
    const log = (action: string, summary: string, extra = '') =>
      this.audit.record({
        workspaceId,
        category: 'commands',
        action,
        actor: byRule ? 'app' : 'user',
        summary,
        detail: `$ ${input.command}${cwd ? `\n(in ${cwd})` : ''}${extra}`
      });
    if (decision === 'deny') {
      log('command.denied', `Did not allow @${run.agent.name} to run a command`);
      return {
        ok: false,
        content: 'The user did not allow this command, so it was not run. Do not try to get the same effect another way; continue without it, or ask the user.',
        summary: 'not allowed by the user'
      };
    }
    let note = '';
    if (decision === 'apply-and-run' && unapplied.length) {
      let applied: ApplyResult;
      try {
        applied = this.applyRunChanges(run, view, byRule);
      } catch (error) {
        this.commands.discard(id);
        throw error;
      }
      if (!applied.ok) {
        this.commands.discard(id);
        const files = applied.conflicts.map((c) => `${c.path} (${c.reason})`).join(', ');
        log('command.not_run', `@${run.agent.name}'s command was not run: its changes could not be applied`, `\n\nConflicts: ${files}`);
        return {
          ok: false,
          content: `Your file changes could not be applied, so the command was not run: ${files}. Your changes stay pending for the user to review.`,
          summary: 'changes not applied (conflict)'
        };
      }
      note = `Your changes to ${unapplied.length} file${unapplied.length === 1 ? '' : 's'} were applied to the project first.`;
    } else if (unapplied.length) {
      note = `The user ran it without applying your changes: it saw the files on disk, not your unapplied changes to ${unapplied.length} file${unapplied.length === 1 ? '' : 's'}.`;
    }
    const result = await this.commands.execute(id, absoluteCwd, run.signal);
    // The command may have changed files: read unchanged ones from disk again.
    run.view().forgetUnchanged();
    const outcome = describeCommand(input.command, cwd, input.timeoutSeconds, result, note);
    log('command.ran', `Ran a command for @${run.agent.name}${byRule ? ' without asking (allowed command)' : ''}: ${outcome.summary}`);
    return outcome;
  }

  /** Saves the run's changes so far as the pending set and applies it; the run then starts a fresh view. */
  private applyRunChanges(run: CommandRun, view: FileView, byRule: boolean): ApplyResult {
    const setId = this.changeSets.saveRunChanges({
      workspaceId: run.conversation.workspaceId,
      conversationId: run.conversation.id,
      agentId: run.agent.id,
      agentName: run.agent.name,
      files: view.changes()
    });
    if (!setId) return { ok: true };
    const result = this.changeSets.applyForRun(setId, { byRule });
    if (result.ok) {
      run.appliedSets.push(setId);
      run.setView(new FileView(view.sandbox));
    }
    return result;
  }

  private systemPrompt(
    agent: Agent,
    conversation: Conversation,
    chain: Chain,
    hasTools: boolean,
    canRunCommands: boolean,
    summary: ConversationSummary | null
  ): string {
    const workspace = this.workspaces.get(conversation.workspaceId);
    if (!workspace) throw new UserError('The workspace was removed.');
    let fileLine: string;
    if (!hasTools) {
      fileLine = "You can't read or change the project's files; if a task needs that, say so.";
    } else if (agent.toolAccess === 'read') {
      fileLine =
        'You can read and search the project with your tools (paths are relative to the project root), but not change files: describe the changes you suggest instead.';
    } else {
      const auto = workspace.approvalMode === 'auto';
      fileLine = [
        'You can read, search and change the project with your tools. Paths are relative to the project root.',
        auto
          ? 'Your file changes are applied to the project when you finish your reply; the user can undo them.'
          : 'Your file changes are not written to disk right away: they are collected and shown to the user, who approves or rejects them. Until then you see your own changes when you read the files, but other departments do not.',
        'Read a file before you change it, prefer edit_file for small changes, and keep changes focused on the request.',
        'At the end, say briefly what you changed.'
      ].join(' ');
    }
    const lines = [
      ...workplaceLines({
        agent,
        workspace,
        conversation,
        colleagues: this.agents.listMembers(conversation.id).filter((a) => a.id !== agent.id),
        departments: this.conversations
          .listByWorkspace(workspace.id)
          .filter((c) => c.id !== conversation.id)
          .map((c) => {
            const contact = this.contact(c);
            return { title: c.title, agents: contact ? [contact, ...this.agents.listMembers(c.id).filter((a) => a.id !== contact.id)] : [] };
          }),
        asker: this.askerOf(conversation, chain),
        hasTools,
        now: new Date(),
        tokens: {
          request: chain.request.tokens,
          previousRequest: this.runs.previousRequestTokens(conversation.id, chain.rootMessageId),
          perSecond: this.speeds.get(agent.id) ?? null
        }
      }),
      fileLine,
      canRunCommands
        ? 'You can run shell commands with run_command, e.g. to build and test your changes. The user approves each command first and may deny it. Commands see the files on disk: your unapplied changes are included only if the user applies them first. Change files with your file tools, not with commands.'
        : '',
      hasTools ? this.taskLines(workspace.id, conversation.id) : '',
      'Reply in Markdown.',
      summary ? `\nSummary of the earlier part of this conversation (those messages are not shown):\n${summary.content}\n` : '',
      ...ruleLines(this.houseRules.list(workspace.id), hasTools)
    ].filter(Boolean);
    return agent.systemPrompt ? `${agent.systemPrompt}\n\n${lines.join('\n')}` : lines.join('\n');
  }

  /** The chat of the department that waits for this reply, up to the message that asked. */
  private askersChat(here: Conversation, chain: Chain): { department: string; messages: Message[] } | null {
    const waiting = chain.replyTo;
    if (!waiting || waiting.conversationId === here.id) return null;
    const there = this.conversations.get(waiting.conversationId);
    if (!there) return null;
    const messages = this.messages
      .finishedBetween(there.id, null, waiting.messageId, -1)
      .filter((m) => (m.authorKind !== 'system' || m.from) && (m.content.trim() || m.attachments.length))
      .map(forAgents);
    // The message that asked is in this department's own chat already.
    return { department: there.title, messages: messages.filter((m) => m.id !== waiting.messageId) };
  }

  /** Who in another department this reply goes back to. */
  private askerOf(here: Conversation, chain: Chain): { department: string; agentName: string | null } | null {
    const waiting = chain.replyTo;
    if (!waiting || waiting.conversationId === here.id) return null;
    const there = this.conversations.get(waiting.conversationId);
    return there && { department: there.title, agentName: waiting.agentName };
  }

  private taskLines(workspaceId: string, conversationId: string): string {
    const open = this.taskService.openTasks(workspaceId);
    const head =
      'The project has a shared task board (list_tasks, create_task, update_task). Use it to plan and hand off work that takes several steps or agents (an agent you assign a task to starts on it when you finish), and keep the status of tasks you work on current.';
    if (open.length === 0) return head;
    const shown = open.slice(0, TASKS_IN_PROMPT).map((t) => describeTask(t, conversationId).split('\n')[0]);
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
      .filter((m) => (m.authorKind !== 'system' || m.from) && (m.content.trim() || m.attachments.length))
      .map(forAgents);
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

  /** Stops every reply in the workspace, and whatever would have followed them. */
  cancelWorkspace(workspaceId: string): void {
    const runs = [...this.active.values()].filter((run) => run.workspaceId === workspaceId);
    for (const run of runs) run.request.stopped = true;
    for (const run of runs) run.controller.abort();
  }

  /** The replies being written or waiting for their turn in a workspace. */
  activeReplies(workspaceId: string): ActiveReply[] {
    return [...this.active]
      .filter(([, run]) => run.workspaceId === workspaceId)
      .map(([runId, run]) => ({
        runId,
        conversationId: run.conversationId,
        agentName: run.agentName,
        needsApproval: this.commands.live(run.conversationId).some((c) => c.runId === runId && c.state === 'awaiting-approval')
      }));
  }

  /** What a workspace's agents used today and in the last 7 days. */
  usage(workspaceId: string): WorkspaceUsage {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return this.runs.usage(workspaceId, { today: today.toISOString(), week: new Date(today.getTime() - 6 * DAY).toISOString() });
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

/** How a task is handed to the agent it was assigned to. */
function taskRequest(task: Task): string {
  const who = task.assignee?.kind === 'agent' ? `@${task.assignee.name} ` : '';
  const due = task.dueAt ? ` (due ${formatLocal(new Date(task.dueAt))})` : '';
  return `${who}please work on task #${task.number}: ${task.title}${due}${task.notes ? `\n${task.notes}` : ''}`;
}

function formatSeconds(ms: number): string {
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`;
}

/** A command's result as the model sees it, with a one-line summary for the UI. */
function describeCommand(command: string, cwd: string, timeoutSeconds: number, result: CommandResult, note: string): ToolOutcome {
  let status: string;
  let summary: string;
  if (result.startError) {
    status = `The command could not be started: ${result.startError}`;
    summary = 'could not start';
  } else if (result.timedOut) {
    status = `It was stopped after ${timeoutSeconds} seconds (the time limit).`;
    summary = `stopped after ${timeoutSeconds} s (time limit)`;
  } else if (result.stopped) {
    status = 'It was stopped.';
    summary = 'stopped';
  } else {
    status = `Exit code: ${result.exitCode ?? 'none'}`;
    summary = `exit code ${result.exitCode ?? 'none'} · ${formatSeconds(result.durationMs)}`;
  }
  const output = result.output ? clipMiddle(result.output, COMMAND_OUTPUT_FOR_MODEL) : '(no output)';
  const content = [`$ ${command}${cwd ? `   (in ${cwd})` : ''}`, status, note, '', output].filter((line, i) => line || i === 3).join('\n');
  return {
    ok: !result.startError && !result.timedOut && !result.stopped && result.exitCode === 0,
    content,
    summary,
    output: result.output || '(no output)'
  };
}

function describeError(error: unknown): string {
  if (error instanceof UserError || error instanceof ProviderError) return error.message;
  return `Unexpected error: ${error instanceof Error ? error.message : String(error)}`;
}
