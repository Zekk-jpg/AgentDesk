import type { Benchmark } from '../../shared/domain';

/** What is known about a model: from its provider (OpenRouter says all of it, most others only the id) or the catalogue. */
export interface ModelInfo {
  id: string;
  /** US dollars per million tokens; `about` if it isn't the provider's own word. */
  price: { input: number; output: number; about?: true } | null;
  /** Independent test scores; higher is better, but each benchmark has its own scale. */
  scores: Partial<Record<Benchmark, number>>;
  /** Whether it can use tools, which agents need; null if unknown. */
  tools: boolean | null;
  /** Whether it can look at images; null if unknown. */
  images: boolean | null;
  /** How many tokens fit in a request; null if unknown. */
  context: number | null;
  /** The day the provider stops offering it (yyyy-mm-dd). */
  ends: string | null;
  /** The name of its open weights on Hugging Face, by which local servers know it. */
  weights: string | null;
}

/** Where each score comes from: an Artificial Analysis index, or a Design Arena category (Elo, from people's votes). */
const TESTS: Record<Benchmark, { name: string } & ({ index: string } | { arena: string; category: string })> = {
  general: { name: 'Artificial Analysis Intelligence Index', index: 'intelligence_index' },
  coding: { name: 'Artificial Analysis Coding Agent Index', index: 'coding_agent_index' },
  security: { name: 'Artificial Analysis Cyber Index', index: 'cyber_index' },
  web: { name: 'Design Arena Website (Elo)', arena: 'models', category: 'website' },
  mobile: { name: 'Design Arena Mobile Apps (Elo)', arena: 'agents', category: 'mobileapps' },
  games: { name: 'Design Arena Game Dev (Elo)', arena: 'models', category: 'gamedev' },
  '3d': { name: 'Design Arena 3D (Elo)', arena: 'models', category: '3d' },
  charts: { name: 'Design Arena Data Viz (Elo)', arena: 'models', category: 'dataviz' },
  languages: { name: 'Artificial Analysis Multilingual Index', index: 'multilingual_index' },
  engineering: { name: 'Artificial Analysis Engineering Index', index: 'engineering_index' },
  finance: { name: 'Artificial Analysis Finance and Accounting Index', index: 'finance_and_accounting_index' },
  legal: { name: 'Artificial Analysis Legal Index', index: 'legal_index' },
  health: { name: 'Artificial Analysis Healthcare and Medical Index', index: 'healthcare_and_medical_index' },
  strategy: { name: 'Artificial Analysis Strategy and Ops Index', index: 'strategy_and_ops_index' },
  economics: { name: 'Artificial Analysis Economics Index', index: 'economics_index' }
};

export const onlyId = (id: string): ModelInfo => ({ id, price: null, scores: {}, tools: null, images: null, context: null, ends: null, weights: null });

const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});
const positive = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null);

function readScores(benchmarks: Record<string, unknown>): ModelInfo['scores'] {
  const indexes = record(benchmarks.artificial_analysis);
  const votes = Array.isArray(benchmarks.design_arena) ? benchmarks.design_arena.map(record) : [];
  const scores: ModelInfo['scores'] = {};
  for (const [benchmark, test] of Object.entries(TESTS) as [Benchmark, (typeof TESTS)[Benchmark]][]) {
    const score = positive('index' in test ? indexes[test.index] : votes.find((v) => v.arena === test.arena && v.category === test.category)?.elo);
    if (score !== null) scores[benchmark] = score;
  }
  return scores;
}

/** Reads an entry of an OpenAI-style model list with the extra fields OpenRouter adds. */
export function readModelInfo(raw: { id: string }): ModelInfo {
  const model = record(raw);
  const pricing = record(model.pricing);
  // Routers that pass requests on to other models have a price of -1.
  const perMillion = (value: unknown): number | null => {
    const price = typeof value === 'string' && value.trim() ? Number(value) : NaN;
    return Number.isFinite(price) && price >= 0 ? Number((price * 1e6).toFixed(4)) : null;
  };
  const [input, output] = [perMillion(pricing.prompt), perMillion(pricing.completion)];
  const inputs = record(model.architecture).input_modalities;
  return {
    id: raw.id,
    price: input !== null && output !== null ? { input, output } : null,
    scores: readScores(record(model.benchmarks)),
    tools: Array.isArray(model.supported_parameters) ? model.supported_parameters.includes('tools') : null,
    images: Array.isArray(inputs) ? inputs.includes('image') : null,
    context: positive(model.context_length),
    ends: typeof model.expiration_date === 'string' ? model.expiration_date.slice(0, 10) : null,
    weights: typeof model.hugging_face_id === 'string' && model.hugging_face_id ? model.hugging_face_id : null
  };
}

export const hasScores = (models: ModelInfo[]): boolean => models.some((m) => Object.keys(m.scores).length > 0);

// ---- the same model at another provider ----------------------------------------------------

/** "anthropic/claude-opus-5.5" and "claude-opus-5-5" are one model; so are "qwen4:35b" and "Qwen/Qwen4-35B". */
const nameOf = (id: string): string => id.slice(id.lastIndexOf('/') + 1).toLowerCase().replace(/:latest$/, '').replace(/[^a-z0-9]+/g, '-');
/** Without the release date some providers add: "-20251001", "-2026-11-17". */
const undated = (name: string): string => name.replace(/-20\d\d-?\d\d-?\d\d$/, '');
/** Variants such as ":free" and ":batch" of a model that is listed itself, and "~" names that move on to newer models. */
const isVariant = (id: string): boolean => id.includes(':') || id.startsWith('~');

/**
 * Adds what the catalogue knows to a provider's models, matched by name only: a model that isn't
 * found stays unknown rather than getting the scores of one that looks similar.
 */
export function withCatalogue(models: ModelInfo[], catalogue: ModelInfo[], listPrices: boolean): ModelInfo[] {
  const byName = new Map<string, ModelInfo | null>();
  for (const known of catalogue) {
    if (isVariant(known.id)) continue;
    for (const name of new Set([nameOf(known.id), ...(known.weights ? [nameOf(known.weights)] : [])])) {
      byName.set(name, byName.has(name) ? null : known); // two different models: unusable
    }
  }
  return models.map((m) => {
    const known = byName.get(nameOf(m.id)) ?? byName.get(undated(nameOf(m.id)));
    if (!known) return m;
    return {
      ...m,
      scores: known.scores,
      price: m.price ?? (listPrices && known.price ? { ...known.price, about: true } : null),
      tools: m.tools ?? known.tools,
      images: m.images ?? known.images,
      context: m.context ?? known.context
    };
  });
}

// ---- choosing by score ---------------------------------------------------------------------

/** For comparing: agents read about five times as many tokens as they write. */
const cost = (m: ModelInfo): number => (m.price ? (5 * m.price.input + m.price.output) / 6 : Infinity);

/**
 * The models with at least this score, cheapest first (without prices, as on a local server, the
 * lowest score that will do). Leaves out those agents can't rely on: without tools, soon gone, or
 * free with tight usage limits.
 */
export function reaching(models: ModelInfo[], benchmark: Benchmark, minScore: number): ModelInfo[] {
  const score = (m: ModelInfo) => m.scores[benchmark] ?? -Infinity;
  return models
    .filter((m) => m.tools !== false && !m.ends && !m.id.endsWith(':free') && score(m) >= minScore)
    .sort((a, b) => (cost(a) === cost(b) ? score(a) - score(b) : cost(a) - cost(b)));
}

/**
 * One line per benchmark, so a score can be judged: how all tested models do, whoever offers
 * them, and the best of `offered`.
 */
export function describeBenchmarks(tested: ModelInfo[], offered: ModelInfo[]): string {
  const scoresOf = (models: ModelInfo[], b: Benchmark) => models.flatMap((m) => (isVariant(m.id) ? [] : (m.scores[b] ?? []))).sort((x, y) => y - x);
  return (Object.keys(TESTS) as Benchmark[])
    .flatMap((b) => {
      const all = scoresOf(tested, b);
      if (!all.length) return [];
      const at = (share: number) => all[Math.floor(share * (all.length - 1))];
      const here = reaching(offered, b, 0).map((m) => m.scores[b]!);
      return `${b} | ${TESTS[b].name} | best ${all[0]}, upper quarter from ${at(0.25)}, middle ${at(0.5)}, lower quarter below ${at(0.75)} | ${here.length ? `this provider: ${here.length} usable models, best ${Math.max(...here)}` : 'this provider: none tested'}`;
    })
    .join('\n');
}

/** One line for the consultant. */
export function describeModel(model: ModelInfo, benchmark: Benchmark): string {
  const { price } = model;
  const score = model.scores[benchmark];
  const facts = [
    score !== undefined && `${benchmark} score ${score}`,
    price && `${price.about ? 'about ' : ''}$${price.input} in / $${price.output} out per 1M tokens`,
    model.context && `${Math.round(model.context / 1000)}K context`,
    model.images && 'sees images',
    model.tools === false && 'no tools: unusable for agents',
    model.ends && `ends ${model.ends}`
  ].filter(Boolean);
  return [model.id, ...facts].join(' | ');
}
