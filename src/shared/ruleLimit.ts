import type { RuleLimit } from './domain';

/** Smallest limits that still leave room for an answer. */
const MINIMUM: Record<RuleLimit['kind'], number> = { reply: 20, request: 1000, chat: 0 };

const UNITS: Record<string, number> = { k: 1e3, bin: 1e3, thousand: 1e3, m: 1e6, milyon: 1e6, million: 1e6 };
const AMOUNT = /(\d+(?:[.,]\d+)*)\s*(k(?!\p{L})|m(?!\p{L})|bin(?!\p{L})|thousand|milyon|million)?(\s*-?\s*token)?/giu;

function amounts(text: string): { tokens: number; named: boolean }[] {
  return [...text.matchAll(AMOUNT)].map(([, digits, unit, named]) => {
    const factor = unit && UNITS[unit.toLowerCase()];
    return {
      // "1.5 million", but "50.000" and "50,000" are fifty thousand.
      tokens: factor ? Math.round(Number.parseFloat(digits!.replace(',', '.')) * factor) : Number(digits!.replace(/\D/g, '')),
      named: !!named
    };
  });
}

/**
 * The token limit a rule names, in Turkish or English, for AgentDesk to enforce: "en fazla 250
 * token yazın", "at most 40k tokens per request". Null if it names none it can enforce.
 */
export function limitIn(rule: string): RuleLimit | null {
  const text = rule.replace(/İ/g, 'i').toLowerCase();
  if (!text.includes('token')) return null;
  // A minimum, a speed, or a total over days isn't a limit AgentDesk can keep.
  if (/en az(?!\p{L})|at least|minimum|saniye|second|günde|günlük|per day|a day|daily|hafta|week|aylık|month/u.test(text)) return null;
  const all = amounts(text);
  const tokens = (all.find((a) => a.named) ?? (all.length === 1 ? all[0] : undefined))?.tokens;
  if (tokens === undefined) return null;
  if (/sohbet|konuşma|(?<!\p{L})chat|conversation/u.test(text)) return { kind: 'chat', tokens };
  if (/toplam|istek|isteğ|görev|total|request|task|altogether/u.test(text)) return { kind: 'request', tokens };
  if (/mesaj|yanıt|cevap|cevab|yaz|message|repl(y|ies)|answer|respon|writ/u.test(text)) return { kind: 'reply', tokens };
  // "at most 250 tokens" can only be about a message: reading the chat alone takes more.
  return { kind: tokens < 2000 ? 'reply' : 'request', tokens };
}

/** Whether a rule names more than one token amount; only one limit is kept per rule. */
export const namesSeveralLimits = (rule: string): boolean => limitIn(rule) !== null && amounts(rule).filter((a) => a.named).length > 1;

/** Why a limit can't be used, or null if it can. */
export function limitProblem({ kind, tokens }: RuleLimit): string | null {
  const least = MINIMUM[kind];
  if (tokens >= least) return null;
  return kind === 'reply'
    ? `A message needs at least ${least} tokens.`
    : `A request needs at least ${least.toLocaleString('en-US')} tokens: reading the chat already uses them.`;
}

/** What AgentDesk does to keep a limit. */
export function describeLimit({ kind, tokens }: RuleLimit): string {
  const n = tokens.toLocaleString('en-US');
  if (kind === 'reply') return `Each message an agent writes is cut off at ${n} tokens.`;
  if (kind === 'request') return `Agents stop once a message of yours has led to ${n} tokens.`;
  return tokens === 0 ? 'Only the message goes to another department, not the chat.' : `At most ${n} tokens of a chat go along to another department.`;
}
