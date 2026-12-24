import { describe, expect, it } from 'vitest';
import { parseAddresses } from '../src/main/services/addresses';
import { formatLocal, numbersIn, parseLocal } from '../src/main/services/clock';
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

it('finds the amounts named in a text', () => {
  expect(numbersIn('50.000 ya da 50,000, 20k, 30 binden az, 1.5 milyon, 2 km, 7')).toEqual([50_000, 50_000, 20_000, 30_000, 1_500_000, 2, 7]);
});

describe('local times', () => {
  it('reads and writes them', () => {
    expect(formatLocal(parseLocal('2026-12-24 18:05')!)).toBe('2026-12-24 18:05');
    expect(formatLocal(parseLocal('2026-12-24')!)).toBe('2026-12-24 23:59');
    for (const bad of ['2026-02-31 10:00', '2026-12-24 25:00', 'tomorrow', '']) expect(parseLocal(bad)).toBeNull();
  });
});
