/**
 * Roughly how many tokens a text takes. Every model counts differently; letters outside ASCII
 * (such as Turkish ones) take about one each, the rest about a quarter.
 */
const weight = (char: string) => (char.charCodeAt(0) < 128 ? 0.25 : 1);

export function estimateTokens(text: string): number {
  let tokens = 0;
  for (const char of text) tokens += weight(char);
  return Math.ceil(tokens);
}

/** The start of a text that fits `max` tokens, ending at a word where possible. */
export function cutToTokens(text: string, max: number): string {
  if (estimateTokens(text) <= max) return text;
  let tokens = 1; // for the "…"
  let end = 0;
  for (const char of text) {
    tokens += weight(char);
    if (tokens > max) break;
    end += char.length;
  }
  const kept = text.slice(0, end);
  const word = kept.search(/\s\S*$/);
  return `${(word > end - 40 && word > 0 ? kept.slice(0, word) : kept).trimEnd()}…`;
}
