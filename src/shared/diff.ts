/** A line of a diff: kept (' '), removed ('-') or added ('+'), with its line numbers. */
export interface DiffLine {
  kind: ' ' | '-' | '+';
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface Hunk {
  lines: DiffLine[];
}

/** Above this many line pairs, the changed middle is shown as removed then added. */
const MAX_CELLS = 4_000_000;

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/**
 * Line diff of two texts (null = no file). The common start and end are matched directly; the
 * rest with a longest-common-subsequence table, which is exact for the sizes agents edit.
 */
export function diffLines(before: string | null, after: string | null): DiffLine[] {
  const a = splitLines(before ?? '');
  const b = splitLines(after ?? '');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const out: DiffLine[] = [];
  for (let i = 0; i < start; i++) out.push({ kind: ' ', text: a[i]!, oldLine: i + 1, newLine: i + 1 });

  const n = endA - start;
  const m = endB - start;
  if (n * m > MAX_CELLS) {
    for (let i = start; i < endA; i++) out.push({ kind: '-', text: a[i]!, oldLine: i + 1, newLine: null });
    for (let j = start; j < endB; j++) out.push({ kind: '+', text: b[j]!, oldLine: null, newLine: j + 1 });
  } else {
    // lcs[i][j] = length of the LCS of a[start+i..endA) and b[start+j..endB), flattened.
    const width = m + 1;
    const lcs = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * width + j] =
          a[start + i] === b[start + j]
            ? lcs[(i + 1) * width + j + 1]! + 1
            : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) {
        out.push({ kind: ' ', text: a[start + i]!, oldLine: start + i + 1, newLine: start + j + 1 });
        i++;
        j++;
      } else if (j < m && (i === n || lcs[i * width + j + 1]! >= lcs[(i + 1) * width + j]!)) {
        out.push({ kind: '+', text: b[start + j]!, oldLine: null, newLine: start + j + 1 });
        j++;
      } else {
        out.push({ kind: '-', text: a[start + i]!, oldLine: start + i + 1, newLine: null });
        i++;
      }
    }
  }

  const shift = endB - endA;
  for (let i = endA; i < a.length; i++) out.push({ kind: ' ', text: a[i]!, oldLine: i + 1, newLine: i + 1 + shift });
  // Removed lines read better before the added lines that replace them.
  return reorderChanges(out);
}

function reorderChanges(lines: DiffLine[]): DiffLine[] {
  const out: DiffLine[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.kind === ' ') {
      out.push(lines[i++]!);
      continue;
    }
    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    while (i < lines.length && lines[i]!.kind !== ' ') (lines[i]!.kind === '-' ? removed : added).push(lines[i++]!);
    out.push(...removed, ...added);
  }
  return out;
}

/** Groups changed lines with `context` unchanged lines around them. */
export function toHunks(lines: DiffLine[], context = 3): Hunk[] {
  const hunks: Hunk[] = [];
  let from = -1; // first line of the open hunk
  let lastChange = -1;
  const close = () => hunks.push({ lines: lines.slice(from, Math.min(lines.length, lastChange + context + 1)) });
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.kind === ' ') continue;
    if (from >= 0 && i - lastChange > 2 * context + 1) {
      close();
      from = -1;
    }
    if (from < 0) from = Math.max(0, i - context);
    lastChange = i;
  }
  if (from >= 0) close();
  return hunks;
}
export function countChanges(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === '+') added++;
    else if (line.kind === '-') removed++;
  }
  return { added, removed };
}
