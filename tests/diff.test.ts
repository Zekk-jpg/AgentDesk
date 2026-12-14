import { describe, expect, it } from 'vitest';
import { countChanges, diffLines, toHunks } from '../src/shared/diff';

const show = (lines: ReturnType<typeof diffLines>) => lines.map((l) => `${l.kind}${l.text}`);

describe('diff', () => {
  it('marks replaced, added and removed lines with line numbers', () => {
    const lines = diffLines('a\nb\nc\nd\n', 'a\nB\nc\nd\ne\n');
    expect(show(lines)).toEqual([' a', '-b', '+B', ' c', ' d', '+e']);
    expect(lines[2]).toEqual({ kind: '+', text: 'B', oldLine: null, newLine: 2 });
    expect(lines[3]).toEqual({ kind: ' ', text: 'c', oldLine: 3, newLine: 3 });
    expect(countChanges(lines)).toEqual({ added: 2, removed: 1 });
  });

  it('handles new and deleted files and Windows line endings', () => {
    expect(show(diffLines(null, 'x\ny'))).toEqual(['+x', '+y']);
    expect(show(diffLines('x\r\ny\r\n', null))).toEqual(['-x', '-y']);
    expect(show(diffLines('x\r\ny\r\n', 'x\ny\n'))).toEqual([' x', ' y']);
  });

  it('finds the common lines in the middle', () => {
    expect(show(diffLines('1\nkeep\n2\n', 'A\nkeep\nB\n'))).toEqual(['-1', '+A', ' keep', '-2', '+B']);
  });

  it('keeps line numbers right after the changed middle', () => {
    const lines = diffLines('a\nb\nz\n', 'a\nx\ny\nb\nz\n');
    expect(lines.at(-1)).toEqual({ kind: ' ', text: 'z', oldLine: 3, newLine: 5 });
  });

  it('groups changes into hunks with context', () => {
    const before = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
    const after = before.replace('line 2\n', 'line two\n').replace('line 25\n', 'line twenty-five\n');
    const hunks = toHunks(diffLines(before, after), 3);
    expect(hunks).toHaveLength(2);
    expect(show(hunks[0]!.lines)).toEqual([' line 1', '-line 2', '+line two', ' line 3', ' line 4', ' line 5']);
    expect(show(hunks[1]!.lines)[0]).toBe(' line 22');
    // Close changes share one hunk.
    const near = before.replace('line 10\n', 'ten\n').replace('line 14\n', 'fourteen\n');
    const merged = toHunks(diffLines(before, near), 3);
    expect(merged).toHaveLength(1);
    expect(show(merged[0]!.lines)).toEqual([
      ' line 7', ' line 8', ' line 9', '-line 10', '+ten', ' line 11', ' line 12', ' line 13', '-line 14', '+fourteen', ' line 15', ' line 16', ' line 17'
    ]);
    expect(toHunks(diffLines('same', 'same'))).toEqual([]);
  });
});
