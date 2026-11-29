import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpdateStatus } from '@shared/types';
import { Updater, type UpdateSource } from './updates';

/** Stands in for electron-updater: a test decides what each check finds. */
class FakeSource extends EventEmitter {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  checks = 0;
  installed = false;
  /** What the next check does. */
  finds: () => void = () => this.emit('update-not-available');
  async checkForUpdates(): Promise<void> {
    this.checks++;
    this.finds();
  }
  quitAndInstall(): void {
    this.installed = true;
  }
}

function setup(canInstall = true) {
  const source = new FakeSource();
  const updater = new Updater({
    source: source as unknown as UpdateSource,
    version: '3.1.0',
    canInstall,
    downloadUrl: 'https://example.test/download',
  });
  const seen: UpdateStatus[] = [];
  updater.on('changed', (status) => seen.push(status));
  return { source, updater, seen };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('Updater', () => {
  it('downloads a new version and offers a restart', async () => {
    const { source, updater, seen } = setup();
    source.finds = () => {
      source.emit('update-available', { version: '3.2.0' });
      source.emit('download-progress', { percent: 41.7 });
      source.emit('download-progress', { percent: 41.9 });
      source.emit('update-downloaded', { version: '3.2.0' });
    };
    await updater.check();
    expect(seen).toEqual([
      { state: 'downloading', version: '3.2.0', percent: 0 },
      { state: 'downloading', version: '3.2.0', percent: 41 },
      { state: 'ready', version: '3.2.0' },
    ]);
    updater.install();
    expect(source.installed).toBe(true);
  });

  it('does not restart when nothing was downloaded', () => {
    const { source, updater } = setup();
    updater.install();
    expect(source.installed).toBe(false);
  });

  it('says nothing when a check on a timer finds nothing or fails', async () => {
    const { source, updater, seen } = setup();
    await updater.check();
    source.finds = () => source.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));
    await updater.check();
    source.finds = () => {
      throw new Error('offline');
    };
    await updater.check();
    expect(seen).toEqual([]);
    expect(updater.status()).toEqual({ state: 'idle' });
  });

  it('shows the outcome of a check the user asked for, for a while', async () => {
    const { updater, seen } = setup();
    await updater.check(true);
    expect(seen).toEqual([{ state: 'checking' }, { state: 'current', version: '3.1.0' }]);
    vi.advanceTimersByTime(10_000);
    expect(updater.status()).toEqual({ state: 'idle' });
  });

  it('shows why a check the user asked for failed', async () => {
    const { source, updater } = setup();
    source.finds = () => {
      source.emit('error', new Error('offline'));
      throw new Error('offline');
    };
    await updater.check(true);
    expect(updater.status()).toEqual({ state: 'failed', message: 'offline' });
    vi.advanceTimersByTime(10_000);
    expect(updater.status()).toEqual({ state: 'idle' });
  });

  it('keeps offering the restart when a later check finds nothing or fails', async () => {
    const { source, updater } = setup();
    source.finds = () => source.emit('update-downloaded', { version: '3.2.0' });
    await updater.check();
    source.finds = () => source.emit('update-not-available');
    await updater.check(true);
    source.finds = () => source.emit('error', new Error('offline'));
    await updater.check(true);
    vi.advanceTimersByTime(10_000);
    expect(updater.status()).toEqual({ state: 'ready', version: '3.2.0' });
  });

  it('points to the download where the app cannot install for itself', async () => {
    const { source, updater } = setup(false);
    expect(source.autoDownload).toBe(false);
    expect(source.autoInstallOnAppQuit).toBe(false);
    source.finds = () => source.emit('update-available', { version: '3.2.0' });
    await updater.check();
    const available = {
      state: 'available',
      version: '3.2.0',
      url: 'https://example.test/download',
    };
    expect(updater.status()).toEqual(available);
    source.finds = () => source.emit('error', new Error('offline'));
    await updater.check(true);
    expect(updater.status()).toEqual(available);
    updater.install();
    expect(source.installed).toBe(false);
  });

  it('does not start a second check while one is downloading', async () => {
    const { source, updater } = setup();
    source.finds = () => source.emit('update-available', { version: '3.2.0' });
    await updater.check();
    await updater.check(true);
    expect(source.checks).toBe(1);
    expect(updater.status()).toMatchObject({ state: 'downloading' });
  });

  it('checks soon after starting and again every few hours', async () => {
    const { source, updater } = setup();
    updater.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(source.checks).toBe(1);
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    expect(source.checks).toBe(2);
    updater.stop();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(source.checks).toBe(2);
  });
});
