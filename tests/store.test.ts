import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { storeDataDir } from '../src/main/services/storePackage';
import { REPORT_AI_CONTENT_URL } from '../src/shared/links';

const { storeVersion } = createRequire(import.meta.url)('../scripts/store-manifest.cjs') as { storeVersion(version: string): string };

describe('Microsoft Store package', () => {
  it('finds the data folder of the package the app runs from', () => {
    const exe = 'C:\\Program Files\\WindowsApps\\12345Dev.AgentDesk_1.6.0.0_x64__8wekyb3d8bbwe\\app\\AgentDesk.exe';
    expect(storeDataDir(exe, 'C:\\Users\\me\\AppData\\Local')).toBe('C:\\Users\\me\\AppData\\Local\\Packages\\12345Dev.AgentDesk_8wekyb3d8bbwe\\LocalState');
    expect(storeDataDir(exe, undefined)).toBeNull();
    expect(storeDataDir('C:\\Users\\me\\AppData\\Local\\Programs\\AgentDesk\\AgentDesk.exe', 'C:\\x')).toBeNull();
  });

  it('gives versions the Store accepts, in the same order', () => {
    expect(['0.6.0', '0.10.2', '1.0.0'].map(storeVersion)).toEqual(['1.6.0.0', '1.10.2.0', '2.0.0.0']);
    expect(() => storeVersion('1.0.0-beta')).toThrow(/needs a version/);
  });

  it('reports AI content on a page GitHub can open', () => {
    const url = new URL(REPORT_AI_CONTENT_URL);
    expect(url.origin + url.pathname).toBe('https://github.com/Zekk-jpg/AgentDesk/issues/new');
    expect(url.searchParams.get('title')).toBe('Inappropriate AI content');
  });
});
