import { describe, expect, it, vi } from 'vitest';
import { ModelCatalogue } from '../src/main/providers/modelCatalogue';
import { describeBenchmarks, onlyId, reaching, withCatalogue, type ModelInfo } from '../src/main/providers/modelInfo';

const info = (id: string, more: Partial<ModelInfo> = {}): ModelInfo => ({ ...onlyId(id), ...more });

describe('choosing by score', () => {
  const price = (input: number) => ({ input, output: input * 4 });
  const models = [
    info('expert', { scores: { security: 60, general: 40 }, price: price(3) }),
    info('cheap-expert', { scores: { security: 40, general: 10 }, price: price(1) }),
    info('untested', { scores: { general: 60 }, price: price(0.1) }),
    info('no-tools', { scores: { security: 70 }, price: price(0.1), tools: false })
  ];
  const ids = (benchmark: 'security' | 'general', min: number) => reaching(models, benchmark, min).map((m) => m.id);

  it('gives the models that reach a score on that benchmark, cheapest first', () => {
    expect(ids('security', 40)).toEqual(['cheap-expert', 'expert']);
    expect(ids('security', 41)).toEqual(['expert']);
    expect(ids('general', 40)).toEqual(['untested', 'expert']);
  });

  it('starts with the lowest sufficient score where there are no prices', () => {
    const local = [info('big', { scores: { coding: 50 } }), info('small', { scores: { coding: 30 } }), info('tiny', { scores: { coding: 9 } })];
    expect(reaching(local, 'coding', 20).map((m) => m.id)).toEqual(['small', 'big']);
  });

  it('describes the scale of every benchmark that has scores', () => {
    const tested = [60, 50, 40, 30, 20].map((n) => info(`m/${n}`, { scores: { coding: n } }));
    expect(describeBenchmarks([...tested, info('m/60:batch', { scores: { coding: 60 } })], tested.slice(2))).toBe(
      'coding | Artificial Analysis Coding Agent Index | best 60, upper quarter from 50, middle 40, lower quarter below 30 | this provider: 3 usable models, best 40'
    );
  });
});

describe('models of other providers', () => {
  const catalogue = [
    info('anthropic/claude-haiku-5.5', { scores: { coding: 40 }, price: { input: 0.1, output: 0.5 }, context: 1000 }),
    info('qwen/qwen4-35b-a3b', { weights: 'Qwen/Qwen4-35B-A3B', scores: { coding: 35 } }),
    info('one/same', { scores: { coding: 10 } }),
    info('two/same', { scores: { coding: 50 } }),
    info('qwen/qwen4-35b-a3b:free', { scores: { coding: 1 } })
  ];

  it('are found by name, however the provider writes it', () => {
    const ids = ['claude-haiku-5-5', 'claude-haiku-5-5-20261001', 'qwen4:35b-a3b', 'Qwen/Qwen4-35B-A3B', 'qwen4:7b', 'same', 'claude-haiku-5-5-mini'];
    const found = withCatalogue(ids.map(onlyId), catalogue, false);
    expect(found.map((m) => m.scores.coding ?? null)).toEqual([40, 40, 35, 35, null, null, null]);
    expect(found[0]).toMatchObject({ id: 'claude-haiku-5-5', price: null, context: 1000 });
  });

  it('get a price only where it is the same', () => {
    expect(withCatalogue([onlyId('claude-haiku-5-5')], catalogue, true)[0]!.price).toEqual({ input: 0.1, output: 0.5, about: true });
  });
});

describe('the public model list', () => {
  const data = [{ id: 'a/b', benchmarks: { artificial_analysis: { coding_agent_index: 50 } } }, null, { name: 'no id' }];

  it('is fetched once without anything about the user, and kept', async () => {
    const fetchFn = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ data })));
    const list = new ModelCatalogue(fetchFn as unknown as typeof fetch);
    const [first] = await Promise.all([list.models(), list.models()]);
    await list.models();
    expect(first).toMatchObject([{ id: 'a/b', scores: { coding: 50 } }]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0]![1]).not.toHaveProperty('headers');
  });

  it('is empty without a connection', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const list = new ModelCatalogue((async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch);
    expect(await list.models()).toEqual([]);
    warn.mockRestore();
  });
});
