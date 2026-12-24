import type { Agent, Conversation } from '../../shared/domain';
import { parseMentions, withoutCode } from './agentService';

/** A department a message is addressed to, with the agents named right after it, if any. */
export interface DepartmentAddress {
  conversation: Conversation;
  /** Empty when only the department is named: its contact answers. */
  agents: Agent[];
}

export interface Addresses {
  departments: DepartmentAddress[];
  /** The other @names in the message, meant for the department it was written in. */
  names: string[];
}

/** All four Turkish i's count as one, or "#api" wouldn't find "API" on a computer set to Turkish. */
const fold = (text: string) => text.replace(/[İIı]/g, 'i').toLowerCase();

/** Whether two department names are the same, ignoring case. */
export const sameTitle = (a: string, b: string): boolean => fold(a) === fold(b);

/**
 * Who a message is for: `#Department` (names may contain spaces; the longest match wins) and
 * `@agent`. An @name directly after a department ("#Backend @coder") means that department's
 * agent. Like mentions, a `#Department` in code doesn't count; "# Heading" and "#3" aren't
 * departments unless one is called that.
 */
export function parseAddresses(text: string, departments: Conversation[], membersOf: (conversationId: string) => Agent[]): Addresses {
  let prose = withoutCode(text);
  const byLength = [...departments].sort((a, b) => b.title.length - a.title.length);
  const found = new Map<string, DepartmentAddress>();
  for (let at = prose.indexOf('#'); at !== -1; at = prose.indexOf('#', at + 1)) {
    if (at > 0 && /[\p{L}\p{N}_#/&@]/u.test(prose[at - 1]!)) continue;
    const conversation = byLength.find((d) => {
      const end = at + 1 + d.title.length;
      return sameTitle(prose.slice(at + 1, end), d.title) && !/^-?[\p{L}\p{N}_]/u.test(prose.slice(end));
    });
    if (!conversation) continue;
    const address = found.get(conversation.id) ?? { conversation, agents: [] };
    found.set(conversation.id, address);
    let end = at + 1 + conversation.title.length;
    const members = membersOf(conversation.id);
    for (;;) {
      const next = /^[ \t,:]*(@[A-Za-z][A-Za-z0-9_-]{0,31})/.exec(prose.slice(end));
      const name = next && parseMentions(next[1]!)[0];
      const agent = name && members.find((m) => m.name.toLowerCase() === name.toLowerCase());
      if (!agent) break;
      if (!address.agents.some((a) => a.id === agent.id)) address.agents.push(agent);
      end += next![0].length;
    }
    // Blank what was used, so its names aren't also looked up in the own department.
    prose = prose.slice(0, at) + ' '.repeat(end - at) + prose.slice(end);
  }
  return { departments: [...found.values()], names: parseMentions(prose) };
}
