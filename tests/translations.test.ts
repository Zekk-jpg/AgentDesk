import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { tr } from '../src/renderer/src/tr';

const sources = (dir: string): string =>
  fs
    .readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f) && path.basename(f) !== 'tr.ts')
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .join('\n');

const values = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

// That every text used has a translation is checked by the types.
describe('Turkish texts', () => {
  it('have the same values as the English ones', () => {
    for (const [en, turkish] of Object.entries(tr)) {
      expect(turkish.trim(), en).not.toBe('');
      expect(values(turkish), en).toEqual(values(en));
    }
  });

  it('are all of texts that are still used, in the interface or by the main process', () => {
    const code = sources('src/renderer/src') + sources('src/main');
    const written = (text: string) => {
      const plain = text.replace(/\n/g, '\\n');
      return [`'${plain}'`, `"${plain}"`, `'${plain.replace(/'/g, "\\'")}'`, `"${plain.replace(/"/g, '\\"')}"`, `${plain}:`];
    };
    expect(Object.keys(tr).filter((text) => !written(text).some((w) => code.includes(w)))).toEqual([]);
  });
});
