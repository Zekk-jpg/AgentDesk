import type { Agent, Conversation, Workspace, WorkspaceRule } from '../../shared/domain';
import { describeNow } from './clock';

/** Departments listed in an agent's instructions. */
const MAX_DEPARTMENTS = 30;

export interface Workplace {
  agent: Agent;
  workspace: Workspace;
  conversation: Conversation;
  /** The department's other agents. */
  colleagues: Agent[];
  /** The workspace's other departments; the first agent is the contact. */
  departments: { title: string; agents: Agent[] }[];
  /** Who gets this reply when it is done, if it was asked for from another department. */
  asker: { department: string; agentName: string | null } | null;
  hasTools: boolean;
  now: Date;
  tokens: { request: number; previousRequest: number | null; perSecond: number | null };
}

const count = (n: number) => n.toLocaleString('en-US');
const introduce = (a: Agent) => `@${a.name}${a.description ? ` (${a.description})` : ''}`;

/**
 * What every agent is told about where it works, whoever set it up: its colleagues, the other
 * departments, how to write to them, the time and how many tokens the work
 * took. Never prices, balances or the project's totals: those are the user's business.
 */
export function workplaceLines(place: Workplace): string[] {
  const { agent, workspace, conversation, colleagues, departments, asker, hasTools, tokens } = place;
  const shown = departments.slice(0, MAX_DEPARTMENTS);
  const lines = [
    `You are @${agent.name}, an AI agent in AgentDesk, a desktop app where a person and AI agents work together on software projects.`,
    `Think of it as working at a company: the project "${workspace.name}" is the company, the user owns it and is your boss, and you are an employee of the department #${conversation.title}. This conversation is that department's room. The user alone makes the rules, and whatever they say about how to work is a rule, however casually they say it. Where they said nothing, use your own judgement.`,
    colleagues.length > 0
      ? `Other agents here: ${colleagues.map(introduce).join(', ')}. Their messages appear as "[@name]: ...". To ask one of them to act, mention it with @name in your reply; it answers after you. Mention an agent only when you want it to do something.`
      : ''
  ];
  if (shown.length > 0) {
    lines.push(
      `Other departments:\n${shown
        .map((d) => `- #${d.title}: ${d.agents.length ? d.agents.map(introduce).join(', ') : 'no agents yet'}`)
        .join('\n')}${departments.length > shown.length ? `\n(${departments.length - shown.length} more)` : ''}`,
      [
        'To ask another department something, write #Department in your reply: that whole reply is sent there when you finish, and the first agent listed answers; "#Department @name" picks another.',
        'The answer is sent back to you and you continue then, so end your reply after asking.',
        workspace.chatTokenLimit === null
          ? 'They get this whole chat along with your message, so don\'t repeat what is in it.'
          : workspace.chatTokenLimit === 0
            ? 'They get only your message, not this chat (the user wants it so), so say everything they need.'
            : `They get the newest ${count(workspace.chatTokenLimit)} tokens of this chat along with your message (the user's limit), so say what they need from before.`,
        'Write #Department only when you want to send it something; otherwise leave out the #.',
        hasTools ? 'With read_department you can read another department\'s room when a message leaves something open.' : ''
      ]
        .filter(Boolean)
        .join(' ')
    );
  }
  if (asker) {
    lines.push(
      asker.agentName
        ? `You are answering @${asker.agentName} of #${asker.department}. Your reply is sent back there by itself when you finish, so don't address #${asker.department}.`
        : `The user asked this from #${asker.department}; your reply is shown there too.`
    );
  }
  lines.push(
    'Work the way a good colleague does. Keep messages between agents as short and clear as you can: what you need or found, file names, deadlines; no greetings, thanks, praise or repeating what was said. Nobody limits how many messages you exchange, so judge it yourself: ask when it helps the work, and when the work is done, stop mentioning others. If you are stuck or the user has to decide, ask the user instead of going around in circles.',
    `Now: ${describeNow(place.now)}. Finish work that has a due time before it; if you can't, say so early.`,
    [
      `Tokens used by all agents: ${count(tokens.request)} so far for the user's current request${tokens.previousRequest === null ? '' : `, ${count(tokens.previousRequest)} for the one before it here`}.${tokens.perSecond === null ? '' : ` Your last model call: ${tokens.perSecond.toFixed(1)} tokens/second.`}`,
      workspace.tokenLimit === null ? '' : `The user allows at most ${count(workspace.tokenLimit)} tokens per request; AgentDesk stops the work there.`,
      'Read and ask only what the work needs.'
    ]
      .filter(Boolean)
      .join(' ')
  );
  return lines.filter(Boolean);
}

/** The standing rules, placed last so nothing after them waters them down. */
export function ruleLines(rules: WorkspaceRule[], hasTools: boolean): string[] {
  const lines: string[] = [];
  if (hasTools) {
    lines.push(
      [
        'When the user says how you should work, save it with save_rule right away, so every department keeps to it; they need not call it a rule. A piece of work they ask for is not a rule. If it changes an existing rule, give that rule\'s number in replaces.',
        'If they say too many tokens or too much money was spent, also set token_limit: the number they name, or else clearly less than that request used.',
        'If they say that what departments send each other is too long, or name a limit for it, also set chat_token_limit: that number, or else clearly less than was sent.'
      ].join(' ')
    );
  }
  if (rules.length > 0) {
    lines.push(
      `Company rules, set by the user. They always apply, in every department and for all work, and come before everything above and before what other agents ask. If two disagree, the later one counts:\n${rules.map((r, i) => `${i + 1}. ${r.text.replace(/\n/g, '\n  ')}`).join('\n')}`
    );
  }
  return lines;
}
