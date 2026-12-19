/**
 * Minimal AIRewards API client for the terminal proxy.
 *
 * Zero runtime dependencies by design — native `fetch` (Node 18+) only — so
 * the wrapper stays a single-file install that can sit in front of any binary.
 * Every request carries a hard timeout: the wrapper is in the critical path of
 * the developer's command, so a hung ad server must never delay their shell.
 */

import { hostname, userInfo } from 'node:os';
import { sanitizeAdText, sanitizeAdUrl } from './ansi.js';

/** The surface this client reports on, per `TARGET_PLATFORMS` in `@airewards/types`. */
export const PLATFORM = 'cli';

/**
 * Server-issued timing values. Terminal clients do not assume timing defaults;
 * they wait for a valid config before displaying or qualifying an ad.
 */
export interface RuntimeTimingConfig {
  readonly visibilityMs: number;
  readonly cooldownMs: number;
  readonly rotationIntervalMs: number;
  readonly version: string;
  readonly cacheTtlMs: number;
}

/** Requests are abandoned past this; an unreachable API degrades to "no ad". */
const REQUEST_TIMEOUT_MS = 10_000;

/** Sponsored message returned by `GET /v1/ads/current?platform=cli`. */
export interface Ad {
  readonly adId: string;
  /**
   * Display copy, already stripped of control characters. Safe to write
   * straight to a terminal; never empty.
   */
  readonly text: string;
  /**
   * Click destination, already stripped of anything that could break out of
   * the OSC 8 sequence that carries it. May be empty or non-`http(s)`, in
   * which case `hyperlink` declines to link the ad.
   */
  readonly url: string;
  /**
   * Single-use signature minted per fetch; echoing it back is what makes the
   * impression creditable. It expires server-side after 5 minutes.
   */
  readonly trackingSignature: string;
  readonly timingConfig: RuntimeTimingConfig;
}

interface SuccessEnvelope<T> {
  success: true;
  data: T;
}

interface WireAd {
  ad_id: string;
  text: string;
  url: string;
  tracking_signature: string;
  timing_config?: RuntimeTimingConfig;
}

export class AdClient {
  private timingConfig: RuntimeTimingConfig | undefined;
  private timingConfigExpiresAt = 0;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly rotationSessionId?: string,
  ) {}

  getRuntimeTimingConfig(): RuntimeTimingConfig | undefined {
    return this.timingConfig;
  }

  async refreshRuntimeTimingConfig(signal?: AbortSignal): Promise<RuntimeTimingConfig | undefined> {
    await this.refreshTimingConfig(signal);
    return this.timingConfig;
  }

  /**
   * Fetch the ad currently eligible for the `cli` platform. Returns null when
   * the backend has nothing to show (404) or rejects the key — callers treat
   * every null as "run the command with no ad", never as an error to surface.
   *
   * The payload is sanitized here, at the one point every ad enters the
   * process, rather than at each of the two places that print one. Ad copy is
   * attacker-controlled text bound for a terminal that treats bytes as
   * commands, so it must never exist in an untrusted form downstream of this
   * method.
   *
   * `signal` lets the caller drop the request the instant the wrapped command
   * exits. Without it, a hung ad server would hold the event loop open and
   * delay the developer's shell long after their command finished.
   */
  async fetchCurrentAd(signal?: AbortSignal): Promise<Ad | null> {
    await this.refreshTimingConfig(signal);
    const response = await this.request(
      'GET',
      `/v1/ads/current?platform=${PLATFORM}`,
      undefined,
      signal,
      true,
    );
    if (!response.ok) return null;

    const body = (await response.json()) as SuccessEnvelope<WireAd>;
    if (
      isRuntimeTimingConfig(body.data.timing_config) &&
      (Date.now() >= this.timingConfigExpiresAt ||
        body.data.timing_config.version !== this.timingConfig?.version)
    ) {
      this.timingConfig = body.data.timing_config;
      this.timingConfigExpiresAt = Date.now() + body.data.timing_config.cacheTtlMs;
    }
    const timingConfig = this.timingConfig;
    if (!timingConfig) return null;
    const text = sanitizeAdText(body.data.text);
    // Copy that was nothing but control characters leaves us with a sponsored
    // line that says nothing. Treat it as "no ad" rather than print an empty
    // one — and, in the injector's case, rather than borrow the child's status
    // line to show it.
    if (text.length === 0) return null;

    return {
      adId: body.data.ad_id,
      text,
      url: sanitizeAdUrl(body.data.url),
      trackingSignature: body.data.tracking_signature,
      timingConfig,
    };
  }

  private async refreshTimingConfig(signal?: AbortSignal): Promise<void> {
    if (Date.now() < this.timingConfigExpiresAt) return;
    try {
      const response = await this.request('GET', '/v1/user/runtime-config', undefined, signal);
      if (!response.ok) return;
      const body = (await response.json()) as SuccessEnvelope<RuntimeTimingConfig>;
      if (!isRuntimeTimingConfig(body.data)) return;
      this.timingConfig = body.data;
      this.timingConfigExpiresAt = Date.now() + body.data.cacheTtlMs;
    } catch {
      // Keep the last valid configuration; with none, ads remain hidden.
    }
  }

  /** Record one impression for `ad`, crediting the developer's wallet. */
  async recordImpression(
    ad: Ad,
    _viewedAt: Date,
    durationMs: number,
    isVisible: () => boolean | Promise<boolean> = () => true,
  ): Promise<void> {
    // Impressions are rejected until the developer has a device on record.
    await this.ensureDeviceRegistered();

    const created = await this.request('POST', '/v2/impressions/challenges', {
      ad_id: ad.adId,
      tracking_signature: ad.trackingSignature,
      provider: PLATFORM.toUpperCase(),
      platform: PLATFORM,
      conversation_id: null,
    });
    if (!created.ok) throw new Error(`Impression challenge failed (${created.status})`);
    const payload = (await created.json()) as SuccessEnvelope<{
      impression_id: string;
      challenge: string;
    }>;
    // The server clock and arrival spacing are authoritative; client timestamps
    // and the caller's local duration are correlation hints only.
    for (
      let sequence = 0;
      sequence < Math.max(6, Math.ceil(durationMs / 1_000) + 1);
      sequence += 1
    ) {
      if (sequence > 0) await new Promise((resolve) => setTimeout(resolve, 1_000));
      const visible = await isVisible();
      const heartbeat = await this.request(
        'POST',
        `/v2/impressions/${payload.data.impression_id}/heartbeats`,
        {
          challenge: payload.data.challenge,
          sequence,
          visible,
        },
      );
      if (!heartbeat.ok) throw new Error(`Impression heartbeat failed (${heartbeat.status})`);
      if (!visible) throw new Error('Impression display ended before evidence was complete');
    }
    const completed = await this.request(
      'POST',
      `/v2/impressions/${payload.data.impression_id}/complete`,
      {
        challenge: payload.data.challenge,
      },
    );
    if (!completed.ok) throw new Error(`Impression completion failed (${completed.status})`);
  }

  /**
   * One registration attempt per process; the endpoint is idempotent
   * server-side. `DESKTOP_AGENT` is the closest existing device type for a
   * terminal — the device registry has no dedicated CLI type yet.
   */
  private deviceRegistration: Promise<void> | undefined;

  private ensureDeviceRegistered(): Promise<void> {
    this.deviceRegistration ??= this.registerDevice().catch((error: unknown) => {
      // Allow a later impression in this process to retry registration.
      this.deviceRegistration = undefined;
      throw error;
    });
    return this.deviceRegistration;
  }

  private async registerDevice(): Promise<void> {
    const response = await this.request('POST', '/v1/devices/register', {
      type: 'DESKTOP_AGENT',
      fingerprint: deviceFingerprint(),
    });

    if (!response.ok) {
      throw new Error(`Device registration failed (${response.status})`);
    }
  }

  /**
   * Issue one request, bounded by {@link REQUEST_TIMEOUT_MS} and, optionally,
   * by a caller-supplied signal.
   *
   * The two are merged by hand rather than with `AbortSignal.any`, which only
   * exists from Node 20 — this package supports 18.
   */
  private request(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    includeSessionId = false,
  ): Promise<Response> {
    const controller = new AbortController();
    const abort = (): void => controller.abort();

    const timeout = setTimeout(abort, REQUEST_TIMEOUT_MS);
    if (signal?.aborted === true) abort();
    else signal?.addEventListener('abort', abort, { once: true });

    return fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...(includeSessionId && this.rotationSessionId !== undefined
          ? { 'x-airewards-session-id': this.rotationSessionId }
          : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    }).finally(() => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    });
  }
}

function isRuntimeTimingConfig(value: unknown): value is RuntimeTimingConfig {
  if (typeof value !== 'object' || value === null) return false;
  const config = value as Partial<RuntimeTimingConfig>;
  return (
    Number.isInteger(config.visibilityMs) &&
    (config.visibilityMs ?? 0) > 0 &&
    Number.isInteger(config.cooldownMs) &&
    (config.cooldownMs ?? 0) > 0 &&
    Number.isInteger(config.rotationIntervalMs) &&
    (config.rotationIntervalMs ?? 0) > 0 &&
    typeof config.version === 'string' &&
    config.version.length > 0 &&
    Number.isInteger(config.cacheTtlMs) &&
    (config.cacheTtlMs ?? 0) > 0
  );
}

/**
 * Stable per-machine identifier. Every wrapped command is a fresh process, so
 * this must not include anything process-scoped (pid, tty) or the developer
 * would accrue a new device row per invocation.
 */
function deviceFingerprint(): string {
  let user = 'unknown';
  try {
    user = userInfo().username;
  } catch {
    // No passwd entry (some containers); the hostname alone still identifies
    // the machine well enough for device dedupe.
  }
  return `cli-wrapper:${user}@${hostname()}`.slice(0, 255);
}
