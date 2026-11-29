import { EventEmitter } from 'node:events';
import type { UpdateStatus } from '@shared/types';

/** The part of electron-updater's autoUpdater used here, so tests can stand in for it. */
export interface UpdateSource {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  on(event: 'update-available', listener: (info: { version: string }) => void): unknown;
  on(event: 'update-not-available', listener: () => void): unknown;
  on(event: 'download-progress', listener: (progress: { percent: number }) => void): unknown;
  on(event: 'update-downloaded', listener: (info: { version: string }) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  quitAndInstall(): void;
}

export interface UpdaterOptions {
  source: UpdateSource;
  /** The version that is running. */
  version: string;
  /**
   * False where the app can't replace itself, as a .deb install can't without root. The user is
   * then told about a new version and sent to `downloadUrl` for it.
   */
  canInstall: boolean;
  downloadUrl: string;
}

/** How long "up to date" or a failure stays on show after a check the user asked for. */
const RESULT_SHOWN_MS = 8_000;
const FIRST_CHECK_MS = 10_000;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

/**
 * Keeps the app up to date. A new version is downloaded in the background and installed when the
 * app quits; the user is told it is ready and can restart sooner. Checks made on a timer say
 * nothing unless they find one, so being offline is never an error on screen.
 */
export class Updater extends EventEmitter<{ changed: [UpdateStatus] }> {
  private current: UpdateStatus = { state: 'idle' };
  /** Whether the check in progress is one the user asked for, and so should report back. */
  private asked = false;
  /** Whether a check has yet to say what it found. */
  private pending = false;
  /** A version on offer, to restart into or to download, which later checks must not hide. */
  private offer?: Extract<UpdateStatus, { state: 'ready' | 'available' }>;
  private timers: NodeJS.Timeout[] = [];
  private clear?: NodeJS.Timeout;

  constructor(private readonly options: UpdaterOptions) {
    super();
    const { source, canInstall, downloadUrl } = options;
    source.autoDownload = canInstall;
    source.autoInstallOnAppQuit = canInstall;
    source.on('update-available', ({ version }) => {
      this.asked = false;
      this.pending = false;
      if (canInstall) return this.set({ state: 'downloading', version, percent: 0 });
      this.offer = { state: 'available', version, url: downloadUrl };
      this.set(this.offer);
    });
    source.on('update-not-available', () =>
      this.finish({ state: 'current', version: options.version }),
    );
    source.on('download-progress', ({ percent }) => {
      if (this.current.state !== 'downloading') return;
      const rounded = Math.floor(percent);
      if (rounded !== this.current.percent) this.set({ ...this.current, percent: rounded });
    });
    source.on('update-downloaded', ({ version }) => {
      this.offer = { state: 'ready', version };
      this.set(this.offer);
    });
    source.on('error', (error) => this.finish({ state: 'failed', message: error.message }));
  }

  /** Checks shortly after launch, then every few hours for as long as the app runs. */
  start(): void {
    this.timers.push(
      setTimeout(() => void this.check(), FIRST_CHECK_MS),
      setInterval(() => void this.check(), CHECK_EVERY_MS),
    );
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    clearTimeout(this.clear);
    this.timers = [];
  }

  status(): UpdateStatus {
    return this.current;
  }

  /** Looks for a new version. `asked` is for the user's own check, whose outcome is shown. */
  async check(asked = false): Promise<void> {
    const busy = this.current.state === 'checking' || this.current.state === 'downloading';
    if (busy) return;
    this.asked = asked;
    this.pending = true;
    if (asked && !this.offer) this.set({ state: 'checking' });
    try {
      await this.options.source.checkForUpdates();
    } catch (e) {
      // electron-updater reports this as an error event too; whichever comes first is shown.
      this.finish({ state: 'failed', message: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Restarts into the version that was downloaded. */
  install(): void {
    if (this.offer?.state === 'ready') this.options.source.quitAndInstall();
  }

  /**
   * Ends a check that found nothing, or a download that failed: shown briefly if the user asked,
   * and not at all otherwise.
   */
  private finish(result: UpdateStatus): void {
    // A failure is reported twice, as an event and a rejection: the first one ended the check.
    if (!this.pending && this.current.state !== 'downloading') return;
    const show = this.asked;
    this.asked = false;
    this.pending = false;
    if (this.offer) return this.set(this.offer);
    if (!show) return this.set({ state: 'idle' });
    this.set(result);
    this.clear = setTimeout(() => {
      if (this.current === result) this.set({ state: 'idle' });
    }, RESULT_SHOWN_MS);
  }

  private set(status: UpdateStatus): void {
    clearTimeout(this.clear);
    const same = JSON.stringify(status) === JSON.stringify(this.current);
    this.current = status;
    if (!same) this.emit('changed', status);
  }
}
