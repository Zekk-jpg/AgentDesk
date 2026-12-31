import { z } from 'zod';
import { BENCHMARKS, type Agent, type CompanyPlan, type Conversation, type PlanAgent, type PlanDecision } from '../../shared/domain';
import { NO_REVIEW, decisions, planParts, type PlanPart } from '../../shared/planParts';
import { limitIn, limitProblem } from '../../shared/ruleLimit';
import { sameTitle } from './addresses';
import { AGENT_NAME_PATTERN } from './agentService';
import { MAX_RULE_LENGTH } from './workspaceRules';

const department = z.string().min(1).max(120).describe('Department name, without #. Any letters, e.g. "Arayüz".');
const agentName = z.string().min(1).max(60).describe('Name used as @mention: starts with a letter; only a-z, A-Z, 0-9, "-" and "_"; max 32.');

export const BENCHMARKS_HELP =
  'The benchmark that tests what the work mostly is. coding: writing, testing or reviewing software (also backend and databases); security: finding and fixing vulnerabilities; web: how websites and interfaces look and work; mobile: mobile apps; games: game development; 3d: 3D scenes; charts: showing data; languages: translation and writing in languages other than English; engineering: technical engineering other than software; finance, legal, health, strategy (business and operations), economics: those fields; general: anything else, such as coordinating, planning and writing.';

const agentShape = {
  name: agentName,
  description: z.string().max(500).describe('Its role in one line; its colleagues see it.'),
  instructions: z.string().max(20_000).describe('What it is responsible for and how it should work.'),
  reason: z.string().min(1).max(500).describe('For the user, who accepts or declines each agent: what they get from it, and what nobody does without it. One sentence.'),
  provider: z.string().max(500).describe('Provider name, as listed.'),
  benchmark: z.enum(BENCHMARKS).describe(BENCHMARKS_HELP),
  min_score: z.number().min(0).nullable().describe('The score on that benchmark this agent\'s work needs, on the benchmark\'s own scale (see list_benchmarks). Null only if no scores are known for the provider\'s models.'),
  model: z.string().min(1).max(200).describe('Exact model id from list_models: the cheapest suitable one with at least min_score.'),
  file_access: z.enum(['none', 'read', 'write']).describe('What it may do with the project\'s files.'),
  can_run_commands: z.boolean().default(false).describe('May ask to run shell commands such as tests (needs write access).')
};

/** What the consultant's model fills in; `toPlan` turns it into a CompanyPlan. */
export const planInput = z.object({
  summary: z.string().min(1).max(2000).describe('What this plan does and why, in one to three sentences, in the user\'s language.'),
  company_name: z.string().max(120).optional().describe('Name of the new company (project). Only when it does not exist yet.'),
  new_departments: z
    .array(
      z.object({
        name: department,
        purpose: z.string().max(500).describe('What the department does, in one sentence.'),
        contact: z.string().max(60).optional().describe('The agent that answers when other departments write to this one; default: its first.'),
        agents: z.array(z.object(agentShape)).min(1).max(10)
      })
    )
    .max(20)
    .default([]),
  add_agents: z.array(z.object({ department, ...agentShape })).max(30).default([]).describe('New agents for existing departments.'),
  change_agents: z
    .array(
      z.object({
        department,
        agent: agentName,
        new_name: agentName.optional(),
        description: agentShape.description.optional(),
        instructions: agentShape.instructions.optional().describe('Replaces its instructions completely.'),
        provider: agentShape.provider.optional(),
        model: agentShape.model.optional(),
        file_access: agentShape.file_access.optional(),
        can_run_commands: z.boolean().optional()
      })
    )
    .max(50)
    .default([])
    .describe('Changes to existing agents: give only what changes.'),
  remove_agents: z.array(z.object({ department, agent: agentName })).max(50).default([]),
  rename_departments: z.array(z.object({ department, new_name: department })).max(20).default([]),
  communication: z
    .array(
      z.object({
        from: department.describe('Department that asks or informs; must get new agents in this plan.'),
        to: department,
        about: z.string().min(1).max(500).describe('What it goes to the other department for, and when.')
      })
    )
    .max(50)
    .default([])
    .describe('Who works with whom. Added to the instructions of the new agents of "from".'),
  rules: z
    .array(z.object({ text: z.string().min(1).max(MAX_RULE_LENGTH), department: department.optional().describe('Only for this department; leave out for all.') }))
    .max(20)
    .default([])
    .describe('Company rules to suggest; the user accepts or declines each.')
});

/** A provider the company's agents may use, under the name the consultant knows it by. */
export interface UsableProvider {
  id: string;
  label: string;
}

/** The company as it is now; null when it doesn't exist yet. */
export interface CompanyNow {
  departments: Conversation[];
  members(conversationId: string): Agent[];
}

const clean = (name: string) => name.trim().replace(/^#\s*/, '').replace(/\s+/g, ' ');
const handle = (name: string) => name.trim().replace(/^@/, '');
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Turns the model's input into a plan, with everything wrong with it (for the model to correct). */
export function toPlan(raw: z.infer<typeof planInput>, company: CompanyNow | null, providers: UsableProvider[]): { plan: CompanyPlan; problems: string[] } {
  const problems = new Set<string>();
  const providerId = (label: string): string => {
    const found = providers.find((p) => sameName(p.label, label.trim()));
    if (!found) problems.add(`There is no provider "${label}". Available: ${providers.map((p) => p.label).join(', ') || 'none'}.`);
    return found?.id ?? '';
  };
  const toAgent = (a: Omit<z.infer<typeof planInput>['add_agents'][number], 'department'>): PlanAgent => ({
    name: handle(a.name),
    description: a.description.trim(),
    instructions: a.instructions.trim(),
    providerId: providerId(a.provider),
    model: a.model.trim(),
    toolAccess: a.file_access,
    canRunCommands: a.can_run_commands,
    reason: a.reason.trim(),
    benchmark: a.benchmark,
    minScore: a.min_score
  });

  const plan: CompanyPlan = {
    summary: raw.summary.trim(),
    companyName: company ? null : (raw.company_name?.trim() ?? ''),
    departments: raw.new_departments.map((d) => ({
      name: clean(d.name),
      purpose: d.purpose.trim(),
      contact: d.contact ? handle(d.contact) : null,
      agents: d.agents.map(toAgent)
    })),
    newAgents: raw.add_agents.map(({ department: d, ...a }) => ({ department: clean(d), agent: toAgent(a) })),
    changes: raw.change_agents.map((c) => ({
      department: clean(c.department),
      agent: handle(c.agent),
      set: {
        ...(c.new_name !== undefined && { name: handle(c.new_name) }),
        ...(c.description !== undefined && { description: c.description.trim() }),
        ...(c.instructions !== undefined && { instructions: c.instructions.trim() }),
        ...(c.provider !== undefined && { providerId: providerId(c.provider) }),
        ...(c.model !== undefined && { model: c.model.trim() }),
        ...(c.file_access !== undefined && { toolAccess: c.file_access }),
        ...(c.can_run_commands !== undefined && { canRunCommands: c.can_run_commands })
      }
    })),
    removals: raw.remove_agents.map((r) => ({ department: clean(r.department), agent: handle(r.agent) })),
    renames: raw.rename_departments.map((r) => ({ department: clean(r.department), name: clean(r.new_name) })),
    communication: raw.communication.map((c) => ({ from: clean(c.from), to: clean(c.to), about: c.about.trim() })),
    rules: raw.rules.map((r) => ({ text: r.text.trim(), department: r.department ? clean(r.department) : null }))
  };

  const existing = company?.departments ?? [];
  const find = (title: string) => existing.find((d) => sameTitle(d.title, title));
  /** Names departments have once the plan is set up. */
  const titles = [
    ...existing.map((d) => plan.renames.find((r) => sameTitle(r.department, d.title))?.name ?? d.title),
    ...plan.departments.map((d) => d.name)
  ];
  const known = (title: string) => titles.some((t) => sameTitle(t, title)) || find(title) !== undefined;
  const mustExist = (title: string) => {
    const found = find(title);
    if (!found) problems.add(`There is no department "${title}" yet.`);
    return found;
  };

  if (!company) {
    if (!plan.companyName) problems.add('Give the new company a company_name.');
    if (plan.departments.length === 0) problems.add('A new company needs at least one department in new_departments.');
  }
  titles.forEach((title, i) => {
    if (!title) problems.add('A department needs a name.');
    if (/[#@]/.test(title)) problems.add(`The department name "${title}" can't contain # or @.`);
    if (titles.findIndex((t) => sameTitle(t, title)) !== i) problems.add(`Two departments would be called "${title}".`);
  });

  const checkAgent = (where: string, a: Partial<PlanAgent>) => {
    if (a.name !== undefined && !AGENT_NAME_PATTERN.test(a.name)) {
      problems.add(`"${a.name}" can't be an agent name: start with a letter and use only a-z, A-Z, 0-9, "-" and "_" (max 32).`);
    }
    if (a.canRunCommands && a.toolAccess !== undefined && a.toolAccess !== 'write') {
      problems.add(`@${a.name ?? '?'} in ${where} can only run commands with write access.`);
    }
  };
  const checkNames = (where: string, names: string[]) => {
    names.forEach((n, i) => {
      if (names.findIndex((m) => sameName(m, n)) !== i) problems.add(`Two agents in ${where} would be called @${n}.`);
    });
  };
  for (const d of plan.departments) {
    d.agents.forEach((a) => checkAgent(`#${d.name}`, a));
    checkNames(`#${d.name}`, d.agents.map((a) => a.name));
    if (d.contact && !d.agents.some((a) => sameName(a.name, d.contact!))) problems.add(`The contact @${d.contact} is not an agent of #${d.name}.`);
  }
  for (const { department: d, agent } of plan.newAgents) {
    if (plan.departments.some((n) => sameTitle(n.name, d))) problems.add(`#${d} is new: put its agents in new_departments.`);
    else mustExist(d);
    checkAgent(`#${d}`, agent);
  }
  for (const c of [...plan.changes, ...plan.removals]) {
    const found = mustExist(c.department);
    if (found && !company!.members(found.id).some((a) => sameName(a.name, c.agent))) problems.add(`There is no @${c.agent} in #${c.department}.`);
  }
  for (const c of plan.changes) {
    if (Object.keys(c.set).length === 0) problems.add(`The change to @${c.agent} in #${c.department} changes nothing.`);
    checkAgent(`#${c.department}`, c.set);
    if (c.set.providerId !== undefined && c.set.model === undefined) problems.add(`Give @${c.agent} a model of its new provider too.`);
  }
  for (const d of existing) {
    const inIt = <T extends { department: string }>(list: T[]) => list.filter((x) => sameTitle(x.department, d.title));
    const kept = (company?.members(d.id) ?? [])
      .filter((a) => !inIt(plan.removals).some((r) => sameName(r.agent, a.name)))
      .map((a) => inIt(plan.changes).find((c) => sameName(c.agent, a.name))?.set.name ?? a.name);
    checkNames(`#${d.title}`, [...kept, ...inIt(plan.newAgents).map((n) => n.agent.name)]);
  }
  for (const r of plan.renames) mustExist(r.department);
  for (const c of plan.communication) {
    if (![...plan.departments.map((d) => d.name), ...plan.newAgents.map((n) => n.department)].some((t) => sameTitle(t, c.from))) {
      problems.add(`#${c.from} gets no new agents in this plan: change the instructions of its agents with change_agents instead of communication.`);
    }
    if (!known(c.to)) problems.add(`communication: there is no department "${c.to}".`);
    if (sameTitle(c.from, c.to)) problems.add(`communication: #${c.from} can't be on both sides.`);
  }
  for (const r of plan.rules) {
    if (r.department && !known(r.department)) problems.add(`rules: there is no department "${r.department}".`);
    const limit = limitIn(r.text);
    const problem = limit && limitProblem(limit);
    if (problem) problems.add(`The rule "${r.text}": ${problem}`);
  }
  const empty = [plan.departments, plan.newAgents, plan.changes, plan.removals, plan.renames, plan.rules].every((list) => list.length === 0);
  if (company && empty) problems.add('The plan changes nothing.');
  return { plan, problems: [...problems] };
}

/** The plan with the models the user chose, and without what they decided. */
export function withChosenModels({ review, adjusted: _adjusted, ...plan }: CompanyPlan): CompanyPlan {
  const choose = (department: string, agent: PlanAgent): PlanAgent => {
    const other = review?.models.find((m) => m.department === department && m.agent === agent.name);
    return other ? { ...agent, providerId: other.providerId, model: other.model, modelFacts: undefined } : agent;
  };
  return {
    ...plan,
    departments: plan.departments.map((d) => ({ ...d, agents: d.agents.map((a) => choose(d.name, a)) })),
    newAgents: plan.newAgents.map((n) => ({ ...n, agent: choose(n.department, n.agent) }))
  };
}

/** A part as people read it, such as "@coder in #Backend". */
export function describePart(part: PlanPart): string {
  const who = `@${part.agent} in #${part.department}`;
  return { agent: who, change: `the change to ${who}`, removal: `removing ${who}`, rename: `the new name of #${part.department}` }[part.kind];
}

const samePart = (a: PlanPart, b: PlanPart) => a.kind === b.kind && sameTitle(a.department, b.department) && sameName(a.agent ?? '', b.agent ?? '');

const agentOf = (plan: CompanyPlan, part: PlanPart): PlanAgent | undefined =>
  part.kind !== 'agent'
    ? undefined
    : (plan.departments.find((d) => d.name === part.department)?.agents.find((a) => a.name === part.agent) ??
      plan.newAgents.find((n) => n.department === part.department && n.agent.name === part.agent)?.agent);

/** Everything a part would do, to tell whether it is still what the user accepted. */
function contentOf(plan: CompanyPlan, part: PlanPart): string {
  const agent = agentOf(plan, part);
  if (agent) {
    const { reason: _reason, benchmark: _benchmark, minScore: _score, modelFacts: _facts, ...set } = agent;
    return JSON.stringify({ ...set, instructions: instructionsFor(plan, part.department, agent) });
  }
  const i = Number(part.key.split(':')[1]);
  return JSON.stringify(part.kind === 'change' ? plan.changes[i]!.set : part.kind === 'rename' ? plan.renames[i]!.name : null);
}

/** What a new plan gets wrong about the user's review of the one before. */
export function reviewProblems(before: CompanyPlan, plan: CompanyPlan): string[] {
  const { accepted, declined } = decisions(before);
  const old = withChosenModels(before);
  const parts = planParts(plan);
  const problems: string[] = [];
  for (const part of accepted) {
    const now = parts.find((p) => samePart(p, part));
    if (!now) {
      problems.push(`The user accepted ${describePart(part)}: keep it in the plan.`);
      continue;
    }
    const [was, is] = [agentOf(old, part), agentOf(plan, now)];
    if (was && is && (was.providerId !== is.providerId || was.model !== is.model)) problems.push(`The user accepted ${describePart(part)} with the model ${was.model}: keep its provider and model.`);
  }
  for (const part of declined) {
    const now = parts.find((p) => samePart(p, part));
    // An existing agent may get another change instead, and a department another name.
    if (now && (part.kind === 'agent' || contentOf(plan, now) === contentOf(old, part))) problems.push(`The user declined ${describePart(part)}: leave it out.`);
  }
  return problems;
}

/** Carries the user's decisions over to a newer plan, for the parts that are still the same. */
export function keepDecisions(before: CompanyPlan, plan: CompanyPlan): CompanyPlan {
  const { accepted } = decisions(before);
  const old = withChosenModels(before);
  const kept: Record<string, PlanDecision> = {};
  const adjusted: string[] = [];
  for (const part of planParts(plan)) {
    const was = accepted.find((p) => samePart(p, part));
    if (!was) continue;
    if (contentOf(old, was) === contentOf(plan, part)) kept[part.key] = 'accepted';
    else adjusted.push(part.key);
  }
  const ticked = before.rules.filter((_, i) => before.review?.rules?.includes(i));
  const isTicked = (rule: CompanyPlan['rules'][number]) => ticked.some((t) => t.text === rule.text && t.department === rule.department);
  return { ...plan, adjusted, review: { ...NO_REVIEW, parts: kept, rules: plan.rules.flatMap((r, i) => (isTicked(r) ? [i] : [])) } };
}

/** Every model the plan gives to an agent. */
export function planModels(plan: CompanyPlan): { providerId: string; model: string }[] {
  return [...plan.departments.flatMap((d) => d.agents), ...plan.newAgents.map((n) => n.agent)].map(({ providerId, model }) => ({ providerId, model }));
}

/** A new agent's instructions, with who its department works with. */
export function instructionsFor(plan: CompanyPlan, departmentName: string, agent: PlanAgent): string {
  const lines = plan.communication.filter((c) => sameTitle(c.from, departmentName)).map((c) => `- #${c.to}: ${c.about}`);
  return [agent.instructions, lines.length ? `Working with other departments:\n${lines.join('\n')}` : ''].filter(Boolean).join('\n\n');
}
