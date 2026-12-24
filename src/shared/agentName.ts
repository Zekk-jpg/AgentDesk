const MAX_NAME = 32;

/**
 * An @name for a model ("anthropic/claude-opus-5.5:free" → "claude-opus-5-5") that no other
 * agent of the department has ("coder" → "coder-2").
 */
export function suggestAgentName(source: string, taken: readonly string[]): string {
  const base =
    source
      .slice(source.lastIndexOf('/') + 1)
      .replace(/:.*$/, '')
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^[^A-Za-z]+/, '')
      .slice(0, MAX_NAME)
      .replace(/[-_]+$/, '') || 'agent';
  const used = new Set(taken.map((name) => name.toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const name = base.slice(0, MAX_NAME - suffix.length).replace(/[-_]+$/, '') + suffix;
    if (!used.has(name.toLowerCase())) return name;
  }
}
