import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../src/main/db/migrations';
import { openSqlite, type Db } from '../src/main/db/sqlite';
import { RecordingEventSink } from '../src/main/services/events';
import { describeUpdateError, UpdateService, type Updater } from '../src/main/services/updateService';

/** Plays electron-updater's part: each check runs the script with the emitter. */
class FakeUpdater extends EventEmitter {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  checks = 0;
  installed: [boolean | undefined, boolean | undefined][] = [];
  constructor(public script: (u: FakeUpdater) => Promise<void> | void) {
    super();
  }
  async checkForUpdates() {
    this.checks++;
    this.emit('checking-for-update');
    await this.script(this);
    return null;
  }
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean) {
    this.installed.push([isSilent, isForceRunAfter]);
  }
}

let db: Db;
let events: RecordingEventSink;
beforeEach(() => {
  db = openSqlite(':memory:');
  migrate(db);
  events = new RecordingEventSink();
});

const make = (updater: FakeUpdater | null, extra: Partial<ConstructorParameters<typeof UpdateService>[3]> = {}) =>
  new UpdateService(db, events, updater as unknown as Updater, { currentVersion: '0.1.0', ...extra });

describe('UpdateService', () => {
  it('finds, downloads and installs a new version', async () => {
    const updater = new FakeUpdater((u) => {
      u.emit('update-available', { version: '0.2.0' });
      u.emit('download-progress', { percent: 41.7 });
      u.emit('update-downloaded', { version: '0.2.0' });
    });
    const updates = make(updater);
    expect(updater.autoDownload && updater.autoInstallOnAppQuit).toBe(true);
    expect(updates.status()).toEqual({ currentVersion: '0.1.0', autoCheck: true, state: { kind: 'idle' } });

    expect((await updates.check()).state).toEqual({ kind: 'ready', version: '0.2.0' });
    const states = events.events.flatMap((e) => (e.type === 'update.changed' ? [e.status.state] : []));
    expect(states).toEqual([
      { kind: 'checking' },
      { kind: 'checking' },
      { kind: 'downloading', version: '0.2.0', percent: 0 },
      { kind: 'downloading', version: '0.2.0', percent: 42 },
      { kind: 'ready', version: '0.2.0' }
    ]);
    // Checking again doesn't throw away the downloaded update.
    await updates.check();
    expect(updater.checks).toBe(1);
    updates.install();
    expect(updater.installed).toEqual([[true, true]]);
  });

  it('reports being up to date, and failures in plain words', async () => {
    const updater = new FakeUpdater((u) => void u.emit('update-not-available', { version: '0.1.0' }));
    const updates = make(updater);
    expect((await updates.check()).state).toMatchObject({ kind: 'up-to-date', checkedAt: expect.any(String) });

    updater.script = () => {
      throw new Error('HttpError: 404 \n"method: GET url: https://github.com/x/y/releases.atom"');
    };
    expect((await updates.check()).state).toEqual({ kind: 'error', message: 'No release has been published yet.' });
    expect(() => updates.install()).toThrow('No update is ready to install.');
  });

  it('turns automatic checks on and off, and remembers the choice', async () => {
    vi.useFakeTimers();
    try {
      const updater = new FakeUpdater((u) => void u.emit('update-not-available', { version: '0.1.0' }));
      const updates = make(updater, { firstCheckDelayMs: 1000, intervalMs: 5000 });
      updates.start();
      await vi.advanceTimersByTimeAsync(1000);
      expect(updater.checks).toBe(1);
      await vi.advanceTimersByTimeAsync(5000);
      expect(updater.checks).toBe(2);

      expect(updates.setAutoCheck(false).autoCheck).toBe(false);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(updater.checks).toBe(2);
      updates.stop();
      expect(make(new FakeUpdater(() => {})).status().autoCheck).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('explains when this copy cannot update itself', async () => {
    const updates = make(null, { unsupportedReason: 'Updates work only in installed copies of AgentDesk.' });
    updates.start();
    expect(updates.status().state).toEqual({ kind: 'unsupported', reason: 'Updates work only in installed copies of AgentDesk.' });
    await expect(updates.check()).rejects.toThrow('Updates work only in installed copies of AgentDesk.');
  });
});

describe('describeUpdateError', () => {
  it('names common causes', () => {
    expect(describeUpdateError(new Error('net::ERR_INTERNET_DISCONNECTED'))).toBe('Could not reach the update server. Check your connection.');
    expect(describeUpdateError(new Error('ENOENT: no such file, open C:\\app\\resources\\app-update.yml'))).toBe('This build has no update settings.');
    expect(describeUpdateError(new Error('Something odd\nstack'))).toBe('Updating failed: Something odd');
  });
});
