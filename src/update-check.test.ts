import { describe, expect, it, vi } from 'vitest';
import { UPDATE_CHECK_INTERVAL_MS, checkForCliUpdate } from './update-check.js';

function response(version: string): Response {
  return new Response(JSON.stringify({ version }), { status: 200 });
}

describe('CLI update checks', () => {
  it('silently installs a newer version then prints one notice', async () => {
    const output = vi.fn();
    const result = await checkForCliUpdate('0.1.4', {
      now: UPDATE_CHECK_INTERVAL_MS + 1,
      state: {},
      fetcher: vi.fn().mockResolvedValue(response('0.1.5')),
      output,
      saveState: vi.fn(),
      installer: vi.fn().mockResolvedValue(true),
    });
    expect(result).toBe('updated');
    expect(output).toHaveBeenCalledTimes(1);
    expect(output).toHaveBeenCalledWith(expect.stringContaining('updated to v0.1.5'));
  });

  it('keeps the current CLI when installation fails', async () => {
    const output = vi.fn();
    const result = await checkForCliUpdate('0.1.4', {
      now: UPDATE_CHECK_INTERVAL_MS + 1,
      state: {},
      fetcher: vi.fn().mockResolvedValue(response('0.1.5')),
      installer: vi.fn().mockResolvedValue(false),
      output,
      saveState: vi.fn(),
    });
    expect(result).toBe('update-failed');
    expect(output).toHaveBeenCalledWith(expect.stringContaining('keeping v0.1.4'));
  });

  it('does not notify when versions match', async () => {
    const output = vi.fn();
    const result = await checkForCliUpdate('0.1.5', {
      manual: true,
      now: UPDATE_CHECK_INTERVAL_MS + 1,
      state: {},
      fetcher: vi.fn().mockResolvedValue(response('0.1.5')),
      output,
      saveState: vi.fn(),
    });
    expect(result).toBe('current');
    expect(output).toHaveBeenCalledWith('AIRewards CLI v0.1.5 is up to date.\n');
  });

  it('fails offline without throwing or notifying', async () => {
    const output = vi.fn();
    const result = await checkForCliUpdate('0.1.4', {
      now: UPDATE_CHECK_INTERVAL_MS + 1,
      state: {},
      fetcher: vi.fn().mockRejectedValue(new Error('offline')),
      output,
      saveState: vi.fn(),
    });
    expect(result).toBe('offline');
    expect(output).not.toHaveBeenCalled();
  });

  it('respects opt-out and throttles repeated registry requests', async () => {
    const fetcher = vi.fn().mockResolvedValue(response('0.1.5'));
    const disabled = await checkForCliUpdate('0.1.4', {
      state: { enabled: false },
      fetcher,
    });
    const throttled = await checkForCliUpdate('0.1.4', {
      now: 100,
      state: { lastCheckAt: 99 },
      fetcher,
    });
    expect(disabled).toBe('disabled');
    expect(throttled).toBe('throttled');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not invoke installer while opted out', async () => {
    const installer = vi.fn().mockResolvedValue(true);
    const result = await checkForCliUpdate('0.1.4', {
      state: { enabled: false },
      fetcher: vi.fn().mockResolvedValue(response('0.1.5')),
      installer,
    });
    expect(result).toBe('disabled');
    expect(installer).not.toHaveBeenCalled();
  });
});
