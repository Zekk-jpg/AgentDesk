import type { RuleLimit } from '../../shared/domain';
import { MINIMUM, limitProblem as problemOf } from '../../shared/ruleLimit';
import { number, t } from './i18n';

/** Why a limit can't be used, or null if it can. */
export function limitProblem(limit: RuleLimit): string | null {
  if (!problemOf(limit)) return null;
  const n = number(MINIMUM[limit.kind]);
  return limit.kind === 'reply'
    ? t('A message needs at least {n} tokens.', { n })
    : t('A request needs at least {n} tokens: reading the chat already uses them.', { n });
}

/** What AgentDesk does to keep a limit. */
export function describeLimit({ kind, tokens }: RuleLimit): string {
  const n = number(tokens);
  if (kind === 'reply') return t('Each message an agent writes is cut off at {n} tokens.', { n });
  if (kind === 'request') return t('Agents stop once a message of yours has led to {n} tokens.', { n });
  return tokens === 0
    ? t('Only the message goes to another department, not the chat.')
    : t('At most {n} tokens of a chat go along to another department.', { n });
}
