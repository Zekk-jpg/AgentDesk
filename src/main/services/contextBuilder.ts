import type { Agent, Message } from '../../shared/domain';
import type { ChatImage, ChatMessage } from '../providers';

/** What an image counts as, in characters of context (roughly 1,000-1,500 tokens). */
const IMAGE_CHARS = 5_000;
/** Images sent with the recent messages; older ones are mentioned by name only. */
export const MAX_CONTEXT_IMAGES = 6;
/** Longest single message in the text sent to be summarized. */
const SUMMARY_INPUT_MESSAGE_CHARS = 4_000;

export interface ContextLimits {
  /** Rough size budget for the messages sent to the model, in characters. */
  chars: number;
  /** Most messages sent to the model. */
  messages: number;
}

export interface ContextPlan {
  /** Messages to send as they are, oldest first. */
  recent: Message[];
  /** Older messages to fold into the summary first (empty when everything fits). */
  toSummarize: Message[];
  /** What to send if summarizing fails: as many recent messages as the limits allow. */
  fallback: Message[];
}

const size = (m: Message) => m.content.length + m.attachments.length * IMAGE_CHARS;

/** The newest messages that fit the limits (always at least the newest one). */
function newestWithin(messages: Message[], chars: number, count: number): Message[] {
  let total = 0;
  let start = messages.length;
  while (start > 0) {
    const next = messages[start - 1]!;
    if (start < messages.length && (total + size(next) > chars || messages.length - start >= count)) break;
    total += size(next);
    start--;
  }
  return messages.slice(start);
}

/**
 * Decides which messages go to the model as they are. When they don't all fit, the newest
 * half of the budget stays and the rest is summarized, so the next summary is only needed once
 * another half-budget of messages has piled up.
 */
export function planContext(messages: Message[], limits: ContextLimits): ContextPlan {
  const fallback = newestWithin(messages, limits.chars, limits.messages);
  if (fallback.length === messages.length) return { recent: messages, toSummarize: [], fallback };
  const recent = newestWithin(messages, limits.chars / 2, Math.max(1, Math.floor(limits.messages / 2)));
  return { recent, toSummarize: messages.slice(0, messages.length - recent.length), fallback };
}

const imageNote = (m: Message) =>
  m.attachments.length ? `[${m.attachments.length === 1 ? 'image' : 'images'}: ${m.attachments.map((a) => a.name).join(', ')}]` : '';

const speaker = (m: Message) => {
  if (m.authorKind === 'system') return 'AgentDesk';
  const who = m.authorKind === 'agent' ? `@${m.authorName ?? 'agent'}` : 'User';
  return m.from ? `${who} from #${m.from.department}` : who;
};

/**
 * A message as agents get it. Why a reply failed stays with the user: a provider's error can
 * tell about the account, such as what is left on it.
 */
export const forAgents = (m: Message): Message =>
  m.authorKind === 'system' ? { ...m, content: m.content.replace(/( did not finish): [^]*$/, '$1.') } : m;

/** Characters a token stands for, low enough to stay under a limit in most languages. */
const CHARS_PER_TOKEN = 3;

/**
 * The chat of a department that asked for something, as text for the one that answers. All of
 * it, or the newest part that fits `maxTokens`.
 */
export function chatText(department: string, messages: Message[], maxTokens: number | null): string {
  const lines = messages.map((m) => `[${speaker(m)}]: ${[imageNote(m), m.content].filter(Boolean).join(' ')}`);
  let kept = lines;
  if (maxTokens !== null) {
    let room = maxTokens * CHARS_PER_TOKEN;
    let start = lines.length;
    while (start > 0 && lines[start - 1]!.length + 2 <= room) room -= lines[--start]!.length + 2;
    kept = lines.slice(start);
  }
  if (kept.length === 0) return '';
  const left = lines.length - kept.length;
  const what = left ? `The newest part of the chat in #${department} (${left} older ${left === 1 ? 'message' : 'messages'} left out)` : `The whole chat in #${department}`;
  return `${what}, so you know what its message to you is about. Those messages are not addressed to you:\n<chat>\n${kept.join('\n\n')}\n</chat>`;
}

/** The text a model is asked to summarize. */
export function summaryInput(previous: string | null, messages: Message[]): string {
  const lines = messages.map((m) => {
    const text = m.content.length > SUMMARY_INPUT_MESSAGE_CHARS ? `${m.content.slice(0, SUMMARY_INPUT_MESSAGE_CHARS)} […]` : m.content;
    return `[${speaker(m)}]: ${[imageNote(m), text].filter(Boolean).join(' ')}`;
  });
  return [
    previous ? `Summary of the conversation so far:\n${previous}` : '',
    `${previous ? 'Messages that came after it' : 'The conversation'}:\n\n${lines.join('\n\n')}`
  ]
    .filter(Boolean)
    .join('\n\n');
}

export const SUMMARY_SYSTEM = [
  'You summarize a conversation between a person and AI agents working on a software project, so the agents can continue it without the full history.',
  'Write a compact summary (at most about 400 words) in plain Markdown. Keep: what the person asked for and decided, what each agent did and found, file names, task numbers, open questions and what is still to do. Leave out greetings and anything settled that no longer matters.',
  'If you are given an earlier summary, merge the new messages into it and return one updated summary.',
  'Reply with the summary only.'
].join('\n');

/**
 * The messages as a chat transcript from `agent`'s point of view: its own messages are
 * assistant turns, everything else user turns (other agents' prefixed with their name). The
 * newest images are attached; older ones are mentioned by name. `images` holds the bytes.
 */
export function toTranscript(agent: Agent, messages: Message[], images: Map<string, ChatImage>): ChatMessage[] {
  let budget = MAX_CONTEXT_IMAGES;
  const sendImages = new Set<string>();
  for (const m of [...messages].reverse()) {
    for (const a of m.attachments) {
      if (budget > 0 && images.has(a.id)) {
        sendImages.add(a.id);
        budget--;
      }
    }
  }

  const transcript: ChatMessage[] = [];
  for (const m of messages) {
    const own = m.authorKind === 'agent' && m.authorId === agent.id;
    const attached = m.attachments.filter((a) => sendImages.has(a.id)).map((a) => images.get(a.id)!);
    const mentioned = m.attachments.length > attached.length ? imageNote({ ...m, attachments: m.attachments.filter((a) => !sendImages.has(a.id)) }) : '';
    const text = [mentioned, m.content].filter(Boolean).join('\n');
    const last = transcript.at(-1);
    if (own) {
      if (last?.role === 'assistant') last.content += `\n\n${text}`;
      else transcript.push({ role: 'assistant', content: text });
      continue;
    }
    const content = m.authorKind === 'user' && !m.from ? text : `[${speaker(m)}]: ${text}`;
    if (last?.role === 'user') {
      last.content = [last.content, content].filter(Boolean).join('\n\n');
      if (attached.length) last.images = [...(last.images ?? []), ...attached];
    } else {
      transcript.push({ role: 'user', content, ...(attached.length && { images: attached }) });
    }
  }
  // Chat APIs expect the conversation to open with a user turn.
  while (transcript[0]?.role === 'assistant') transcript.shift();
  return transcript;
}
