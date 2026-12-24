import { describe, expect, it } from 'vitest';
import { suggestAgentName } from '../src/shared/agentName';
import { AGENT_NAME_PATTERN } from '../src/main/services/agentService';

describe('suggestAgentName', () => {
  it('makes a short, valid name from a model name', () => {
    expect(suggestAgentName('anthropic/claude-opus-5.5:free', [])).toBe('claude-opus-5-5');
    expect(suggestAgentName('gpt-5', [])).toBe('gpt-5');
    expect(suggestAgentName('01-ai/01.yi', [])).toBe('yi');
    expect(suggestAgentName('123', [])).toBe('agent');
    for (const model of ['a/' + 'x'.repeat(80), 'org/Some Model (v2)!', '~/...']) {
      expect(suggestAgentName(model, [])).toMatch(AGENT_NAME_PATTERN);
    }
  });

  it('avoids names already in the department, regardless of case', () => {
    expect(suggestAgentName('coder', ['Coder', 'coder-2'])).toBe('coder-3');
    const long = 'x'.repeat(32);
    expect(suggestAgentName(long, [long])).toBe(`${'x'.repeat(30)}-2`);
  });
});
