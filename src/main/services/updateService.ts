import type { UpdateState, UpdateStatus } from '../../shared/domain';
import type { Db } from '../db/sqlite';
import { SettingsRepository } from '../repositories/settingsRepository';
import { UserError } from './errors';
import type { EventSink } from './events';

/** The part of electron-updater's autoUpdater this service uses (so tests can fake it). */
export interface Updater {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  on(event: 'checking-for-update', listener: () => void): unknown;
  on(event: 'update-available' | 'update-not-available' | 'update-downloaded', listener: (info: { version: string }) => void): unknown;
  on(event: 'download-progress', listener: (progress: { percent: number }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export interface UpdateOptions {
  currentVersion: string;
  /** Why this copy can't update itself (not installed, managed by a package manager, ...). */
  unsupportedReason?: string | null;
  /** Wait after startup before the first automatic check. */
  firstCheckDelayMs?: number;
  intervalMs?: number;
}

const AUTO_CHECK_KEY = 'updates.autoCheck';

/** A failure in words a person can act on. */
export function describeUpdateError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  if (/\b404\b|HttpError: 404|Cannot find latest|No published versions|latest(-mac|-linux)?\.yml/i.test(text)) {
    return 'No release has been published yet.';
  }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EAI_AGAIN|net::ERR_/i.test(text)) return 'Could not reach the update server. Check your connection.';
  if (/app-update\.yml/i.test(text)) return 'This build has no update settings.';
  if (/code signature|not signed|signature/i.test(text)) return `The update could not be verified: ${text.split('\n')[0]}`;
  return `Updating failed: ${text.split('\n')[0]}`;
}

/**
 * Checks for, downloads and installs new versions through electron-updater. Updates download
 * in the background and are installed when the app quits, or right away when the person
 * chooses "Restart to update". Checks run at startup and every few hours unless turned off.
 */
export class UpdateService {
  private readonly settings: SettingsRepository;
  private state: UpdateState;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly firstCheckDelayMs: number;
  private readonly intervalMs: number;

  constructor(
    db: Db,
    private readonly events: EventSink,
    private readonly updater: Updater | null,
    private readonly options: UpdateOptions
  ) {
    this.settings = new SettingsRepository(db);
    this.firstCheckDelayMs = options.firstCheckDelayMs ?? 10_000;
    this.intervalMs = options.intervalMs ?? 6 * 60 * 60_000;
    this.state = options.unsupportedReason || !updater ? { kind: 'unsupported', reason: options.unsupportedReason ?? 'Updates are not available.' } : { kind: 'idle' };
    if (!updater || options.unsupportedReason) return;

    updater.autoDownload = true;
    updater.autoInstallOnAppQuit = true;
    updater.on('checking-for-update', () => this.set({ kind: 'checking' }));
    updater.on('update-not-available', () => this.set({ kind: 'up-to-date', checkedAt: new Date().toISOString() }));
    updater.on('update-available', (info) => this.set({ kind: 'downloading', version: info.version, percent: 0 }));
    updater.on('download-progress', (progress) => {
      if (this.state.kind === 'downloading') this.set({ ...this.state, percent: Math.round(progress.percent) });
    });
    updater.on('update-downloaded', (info) => this.set({ kind: 'ready', version: info.version }));
    updater.on('error', (error) => {
      // A downloaded update stays ready even if a later check fails.
      if (this.state.kind !== 'ready') this.set({ kind: 'error', message: describeUpdateError(error) });
    });
  }

  private get supported(): boolean {
    return this.state.kind !== 'unsupported';
  }

  private set(state: UpdateState): void {
    this.state = state;
    this.events.emit({ type: 'update.changed', status: this.status() });
  }

  status(): UpdateStatus {
    return { currentVersion: this.options.currentVersion, autoCheck: this.autoCheck(), state: this.state };
  }

  private autoCheck(): boolean {
    return this.settings.get(AUTO_CHECK_KEY, true);
  }

  /** Call once at startup: schedules automatic checks if they are on. */
  start(): void {
    this.schedule(this.firstCheckDelayMs);
  }

  private schedule(delay: number): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.supported || !this.autoCheck()) return;
    this.timer = setTimeout(() => {
      void this.check().catch(() => {});
      this.schedule(this.intervalMs);
    }, delay);
    this.timer.unref?.();
  }

  setAutoCheck(on: boolean): UpdateStatus {
    this.settings.set(AUTO_CHECK_KEY, on);
    this.schedule(this.firstCheckDelayMs);
    this.events.emit({ type: 'update.changed', status: this.status() });
    return this.status();
  }

  /** Looks for a new version now; a new one starts downloading. */
  async check(): Promise<UpdateStatus> {
    if (!this.updater || !this.supported) throw new UserError(this.state.kind === 'unsupported' ? this.state.reason : 'Updates are not available.');
    if (this.state.kind === 'checking' || this.state.kind === 'downloading' || this.state.kind === 'ready') return this.status();
    this.set({ kind: 'checking' });
    try {
      await this.updater.checkForUpdates();
    } catch (error) {
      this.set({ kind: 'error', message: describeUpdateError(error) });
    }
    // electron-updater reports "nothing new" through an event; make sure the state moves on.
    // (Events may have changed the state while awaiting, which TypeScript can't see.)
    if ((this.state as UpdateState).kind === 'checking') this.set({ kind: 'up-to-date', checkedAt: new Date().toISOString() });
    return this.status();
  }

  /** Quits and installs a downloaded update, then starts the new version. */
  install(): void {
    if (this.state.kind !== 'ready' || !this.updater) throw new UserError('No update is ready to install.');
    this.updater.quitAndInstall(true, true);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
