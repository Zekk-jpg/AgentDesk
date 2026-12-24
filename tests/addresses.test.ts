import { describe, expect, it } from 'vitest';
import { parseAddresses } from '../src/main/services/addresses';
import { limitIn } from '../src/shared/ruleLimit';
import { cutToTokens, estimateTokens } from '../src/main/services/tokens';
import { formatLocal, parseLocal } from '../src/main/services/clock';
import type { Agent, Conversation } from '../src/shared/domain';

const department = (title: string) => ({ id: title, title }) as Conversation;
const departments = ['Backend', 'Backend API', 'Tasarım', 'QA'].map(department);
const members = (id: string) => (id === 'Backend' ? ['coder', 'tester'] : ['ece']).map((name) => ({ id: `${id}/${name}`, name }) as Agent);
const parse = (text: string) => {
  const { departments: found, names } = parseAddresses(text, departments, members);
  return [found.map((d) => [d.conversation.title, ...d.agents.map((a) => a.name)].join(' ')), names];
};

describe('parseAddresses', () => {
  it('finds departments by their longest name, whatever the case', () => {
    expect(parse('#backend api please, and #tasarım.')).toEqual([['Backend API', 'Tasarım'], []]);
    expect(parse("#Backend'e sor; #Backend again")).toEqual([['Backend'], []]);
  });

  it('takes the agents named right after a department as its own', () => {
    expect(parse('#Backend @coder, @tester: hi @ece')).toEqual([['Backend coder tester'], ['ece']]);
    expect(parse('#Backend @ece hi')).toEqual([['Backend'], ['ece']]); // not an agent there
    expect(parse('#Backend: please\n@coder hi')).toEqual([['Backend'], ['coder']]);
  });

  it('ignores headings, code, links, task numbers and longer words', () => {
    expect(parse('# Backend\n## QA\n`#QA` see x.md#QA, http://a/#QA, task #3, #Backends, #QA-team, #QA_1')).toEqual([[], []]);
    expect(parse('```\n#QA\n```')).toEqual([[], []]);
  });
});

describe('token limits in rules', () => {
  it.each([
    ['örneğin en fazla 250 token harcayın', 'reply', 250],
    ['Mesajlarınız 300 tokeni geçmesin', 'reply', 300],
    ['Keep every answer under 1,500 tokens', 'reply', 1500],
    ['İstek başına en fazla 50.000 token', 'request', 50_000],
    ['Toplam token sınırı 40 bin olsun', 'request', 40_000],
    ['En fazla 1.5 milyon token', 'request', 1_500_000],
    ['At most 40k tokens', 'request', 40_000],
    ['Departmanlara giden sohbet 500 tokeni geçmesin', 'chat', 500],
    ['Send 0 tokens of the chat', 'chat', 0],
    ['2 mesajda bir özet yaz, her mesaj en fazla 100 token', 'reply', 100]
  ])('%s', (text, kind, tokens) => expect(limitIn(text)).toEqual({ kind, tokens }));

  it.each(['Daha kısa yazın', 'En fazla 3 dosya değiştir', 'Az token harcayın', 'Günde en fazla 100 bin token', 'En az 500 token yazın'])('%s: none', (text) =>
    expect(limitIn(text)).toBeNull()
  );

  it('cuts at a word, counting letters such as ş as more', () => {
    expect(cutToTokens('short', 20)).toBe('short');
    const cut = cutToTokens('görüşmek üzere '.repeat(50), 40);
    expect(estimateTokens(cut)).toBeLessThanOrEqual(40);
    expect(cut).toMatch(/(görüşmek|üzere)…$/);
  });
});

describe('local times', () => {
  it('reads and writes them', () => {
    expect(formatLocal(parseLocal('2026-12-24 18:05')!)).toBe('2026-12-24 18:05');
    expect(formatLocal(parseLocal('2026-12-24')!)).toBe('2026-12-24 23:59');
    for (const bad of ['2026-02-31 10:00', '2026-12-24 25:00', 'tomorrow', '']) expect(parseLocal(bad)).toBeNull();
  });
});
