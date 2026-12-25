import path from 'node:path';

/**
 * The folder Windows gives a Microsoft Store app for its data, found from where the app is
 * installed (…\WindowsApps\<name>_<version>_<arch>_<resource>_<publisher id>\…), or null if it
 * doesn't run from there.
 *
 * Store copies keep their data here instead of in AppData\Roaming: Windows redirects new files
 * a packaged app writes there but not files that already exist, so a Store copy next to an
 * installed one would open the same database with a separate write-ahead log and damage it.
 */
export function storeDataDir(execPath: string, localAppData: string | undefined): string | null {
  const match = /\\WindowsApps\\([^\\_]+)_[^\\_]+_[^\\_]+_[^\\_]*_([a-z0-9]{13})\\/i.exec(execPath);
  if (!match || !localAppData) return null;
  return path.win32.join(localAppData, 'Packages', `${match[1]}_${match[2]}`, 'LocalState');
}
