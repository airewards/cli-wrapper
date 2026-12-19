import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdClient } from './api.js';

const timingConfig = {
  visibilityMs: 7_000,
  cooldownMs: 25_000,
  rotationIntervalMs: 90_000,
  version: '2026-12-19T00:00:00.000Z',
  cacheTtlMs: 30_000,
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('AdClient terminal lease and timing config', () => {
  it('uses an ephemeral session id and server-provided timing for a served ad', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ success: true, data: timingConfig }))
      .mockResolvedValueOnce(
        Response.json({
          success: true,
          data: {
            ad_id: 'ad-id',
            text: 'Sponsored text',
            url: 'https://advertiser.example',
            tracking_signature: 'signature',
            timing_config: timingConfig,
          },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const client = new AdClient('https://www.airewards.tech', 'air_dev_test', '0123456789abcdef');

    const ad = await client.fetchCurrentAd();

    expect(ad?.timingConfig).toEqual(timingConfig);
    const adRequest = fetchMock.mock.calls[1]?.[1] as RequestInit;
    const headers = new Headers(adRequest.headers);
    expect(headers.get('x-airewards-session-id')).toBe('0123456789abcdef');
  });

  it('keeps runtime timing available when an ad request returns a lease 404', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ success: true, data: timingConfig }))
      .mockResolvedValueOnce(
        Response.json({ success: false, error: { code: 'NOT_FOUND' } }, { status: 404 }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const client = new AdClient('https://www.airewards.tech', 'air_dev_test');

    await expect(client.fetchCurrentAd()).resolves.toBeNull();
    expect(client.getRuntimeTimingConfig()).toEqual(timingConfig);
  });

  it('refreshes a changed rotation interval after the cached config TTL', async () => {
    vi.useFakeTimers();
    const updatedConfig = { ...timingConfig, rotationIntervalMs: 120_000, version: 'new' };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ success: true, data: timingConfig }))
      .mockResolvedValueOnce(Response.json({ success: false }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ success: true, data: updatedConfig }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new AdClient('https://www.airewards.tech', 'air_dev_test');

    await client.fetchCurrentAd();
    await vi.advanceTimersByTimeAsync(timingConfig.cacheTtlMs + 1);
    await expect(client.refreshRuntimeTimingConfig()).resolves.toEqual(updatedConfig);
  });
});
