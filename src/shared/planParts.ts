import type { CompanyPlan, PlanReview } from './domain';

/** A part of a plan the user accepts or declines on its own. Rules are ticked separately. */
export interface PlanPart {
  /** Its place in the plan, such as "department:0:1"; only means something for that plan. */
  key: string;
  kind: 'agent' | 'change' | 'removal' | 'rename';
  department: string;
  /** Null for a renamed department. */
  agent: string | null;
}

export const partKey = {
  departmentAgent: (department: number, agent: number) => `department:${department}:${agent}`,
  newAgent: (i: number) => `agent:${i}`,
  change: (i: number) => `change:${i}`,
  removal: (i: number) => `removal:${i}`,
  rename: (i: number) => `rename:${i}`
};

export function planParts(plan: CompanyPlan): PlanPart[] {
  return [
    ...plan.departments.flatMap((d, i) =>
      d.agents.map((a, j): PlanPart => ({ key: partKey.departmentAgent(i, j), kind: 'agent', department: d.name, agent: a.name }))
    ),
    ...plan.newAgents.map((n, i): PlanPart => ({ key: partKey.newAgent(i), kind: 'agent', department: n.department, agent: n.agent.name })),
    ...plan.changes.map((c, i): PlanPart => ({ key: partKey.change(i), kind: 'change', department: c.department, agent: c.agent })),
    ...plan.removals.map((r, i): PlanPart => ({ key: partKey.removal(i), kind: 'removal', department: r.department, agent: r.agent })),
    ...plan.renames.map((r, i): PlanPart => ({ key: partKey.rename(i), kind: 'rename', department: r.department, agent: null }))
  ];
}

export const NO_REVIEW: PlanReview = { parts: {}, declinedRules: [], models: [] };

/** The parts by what the user decided. */
export function decisions(plan: CompanyPlan): { accepted: PlanPart[]; declined: PlanPart[]; open: PlanPart[] } {
  const parts = planParts(plan);
  const by = plan.review?.parts ?? {};
  return {
    accepted: parts.filter((p) => by[p.key] === 'accepted'),
    declined: parts.filter((p) => by[p.key] === 'declined'),
    open: parts.filter((p) => by[p.key] === undefined)
  };
}
