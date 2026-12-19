import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Ad, AdClient } from './api.js';
import { createReservedRow } from './reserved-row.js';
import { startReservedRowEarnLoop } from './run.js';

const timingConfig = {
  visibilityMs: 25,
  cooldownMs: 50,
  rotationIntervalMs: 40,
  version: 'test-config',
  cacheTtlMs: 10_000,
};

const ad: Ad = {
  adId: 'ad-id',
  text: 'Sponsored after lease expiry',
  url: 'https://advertiser.example',
  trackingSignature: 'single-use-signature',
  timingConfig,
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('reserved terminal retry', () => {
  it('keeps the TUI running and paints a later ad on the configured rotation interval', async () => {
    vi.useFakeTimers();
    const output: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      output.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const client = {
      getRuntimeTimingConfig: () => timingConfig,
      refreshRuntimeTimingConfig: vi.fn().mockResolvedValue(timingConfig),
      fetchCurrentAd: vi.fn().mockResolvedValue(ad),
      recordImpression: vi.fn().mockResolvedValue(undefined),
    } as unknown as AdClient;
    const row = createReservedRow(80, 24);
    const session = startReservedRowEarnLoop(row, { ad: null, client });

    expect(session.paint()).toBe('');
    expect(output).toEqual([]);
    await vi.advanceTimersByTimeAsync(timingConfig.rotationIntervalMs - 1);
    expect(client.fetchCurrentAd).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(client.fetchCurrentAd).toHaveBeenCalledTimes(1);
    expect(output.join('')).toContain(ad.text);
    await vi.advanceTimersByTimeAsync(timingConfig.visibilityMs);
    expect(client.recordImpression).toHaveBeenCalledWith(
      ad,
      expect.any(Date),
      timingConfig.visibilityMs,
      expect.any(Function),
    );

    await session.stop();
  });

  it('does not retry or paint until a valid runtime timing config exists', async () => {
    vi.useFakeTimers();
    const client = {
      getRuntimeTimingConfig: () => undefined,
      refreshRuntimeTimingConfig: vi.fn().mockResolvedValue(undefined),
      fetchCurrentAd: vi.fn().mockResolvedValue(ad),
      recordImpression: vi.fn(),
    } as unknown as AdClient;
    const session = startReservedRowEarnLoop(createReservedRow(80, 24), {
      ad: null,
      client,
    });

    await vi.advanceTimersByTimeAsync(120_000);
    expect(client.fetchCurrentAd).not.toHaveBeenCalled();
    await session.stop();
  });

  it('clears an expired ad before retrying when another surface owns the next turn', async () => {
    vi.useFakeTimers();
    const output: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      output.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const client = {
      getRuntimeTimingConfig: () => timingConfig,
      refreshRuntimeTimingConfig: vi.fn().mockResolvedValue(timingConfig),
      fetchCurrentAd: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(null),
      recordImpression: vi.fn().mockResolvedValue(undefined),
    } as unknown as AdClient;
    const row = createReservedRow(80, 24);
    const session = startReservedRowEarnLoop(row, { ad, client });
    output.push(session.paint());

    await vi.advanceTimersByTimeAsync(timingConfig.rotationIntervalMs);

    expect(output.join('')).toContain(ad.text);
    expect(output.at(-1)).toContain('\u001b[24;1H\u001b[K');
    expect(session.paint()).toBe('');
    await session.stop();
  });
});
