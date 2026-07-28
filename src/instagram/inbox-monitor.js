import { asError, clampInt, nowIso } from '../core/utils.js';
import { instagramSessionManager } from './session-manager.js';

export class InboxMonitorError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'InboxMonitorError';
    this.code = code;
    this.details = details;
  }
}

export class InstagramInboxMonitor {
  constructor({ service, sessionManager = instagramSessionManager, setTimer = setTimeout,
    clearTimer = clearTimeout, random = Math.random, now = nowIso } = {}) {
    if (!service) throw new TypeError('InstagramInboxMonitor requires an inbox service.');
    this.service = service;
    this.sessionManager = sessionManager;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.random = random;
    this.now = now;
    this.state = 'stopped';
    this.options = null;
    this.timer = null;
    this.holdLease = null;
    this.pollPromise = null;
    this.failures = 0;
    this.startedAt = null;
    this.lastPollAt = null;
    this.lastSuccessAt = null;
    this.lastError = null;
    this.nextPollAt = null;
    this.pauseReason = null;
    this.polls = 0;
  }

  async start(input = {}) {
    if (this.state === 'running') throw new InboxMonitorError('monitor_already_running', 'The Instagram inbox monitor is already running.');
    this.options = {
      ...input,
      intervalMs: clampInt(input.intervalMs, 5_000, 15 * 60_000, 60_000),
      maxBackoffMs: clampInt(input.maxBackoffMs, 60_000, 60 * 60_000, 15 * 60_000),
      jitterRatio: Math.max(0, Math.min(0.5, Number(input.jitterRatio ?? 0.15))),
      profileDir: input.profileDir || './.playwright-profile/instagram',
      headless: input.headless !== false,
      maxInboxPages: clampInt(input.maxInboxPages, 1, 20, 1),
      maxMessagePages: clampInt(input.maxMessagePages, 1, 20, 2),
    };
    this.holdLease = await this.sessionManager.acquire({ profileDir: this.options.profileDir,
      headless: this.options.headless, purpose: 'inbox-monitor-hold' });
    this.state = 'running';
    this.startedAt = this.now();
    this.failures = 0;
    this.lastError = null;
    this.pauseReason = null;
    await this.#poll();
    return this.status();
  }

  async stop() {
    this.state = 'stopped';
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
    this.nextPollAt = null;
    if (this.pollPromise) await this.pollPromise.catch(() => {});
    await this.holdLease?.release().catch(() => {});
    this.holdLease = null;
    this.pauseReason = null;
    return this.status();
  }

  status() {
    return {
      status: this.state,
      started_at: this.startedAt,
      last_poll_at: this.lastPollAt,
      last_success_at: this.lastSuccessAt,
      next_poll_at: this.nextPollAt,
      consecutive_failures: this.failures,
      last_error: this.lastError,
      pause_reason: this.pauseReason,
      polls: this.polls,
      interval_ms: this.options?.intervalMs ?? null,
      max_backoff_ms: this.options?.maxBackoffMs ?? null,
      session_held: Boolean(this.holdLease),
    };
  }

  async #poll() {
    if (this.state !== 'running' || this.pollPromise) return;
    this.pollPromise = (async () => {
      this.lastPollAt = this.now();
      this.polls += 1;
      try {
        await this.service.sync({
          ...this.options,
          maxInboxPages: this.options.maxInboxPages,
          maxMessagePages: this.options.maxMessagePages,
          resumeFromCursor: false,
        });
        this.failures = 0;
        this.lastError = null;
        this.lastSuccessAt = this.now();
        this.#schedule(this.#jitter(this.options.intervalMs));
      } catch (error) {
        this.lastError = { code: error.code || 'inbox_monitor_poll_failed', ...asError(error) };
        if (['instagram_auth_required', 'instagram_challenge_required', 'checkpoint_required'].includes(error.code)) {
          this.state = 'paused';
          this.pauseReason = error.code;
          await this.holdLease?.release().catch(() => {});
          this.holdLease = null;
          return;
        }
        this.failures += 1;
        const backoff = Math.min(this.options.maxBackoffMs,
          this.options.intervalMs * (2 ** Math.max(0, this.failures - 1)));
        this.#schedule(this.#jitter(backoff));
      }
    })();
    try { await this.pollPromise; } finally { this.pollPromise = null; }
  }

  #jitter(value) {
    const factor = 1 + ((this.random() * 2 - 1) * this.options.jitterRatio);
    return Math.max(1, Math.round(value * factor));
  }

  #schedule(delay) {
    if (this.state !== 'running') return;
    if (this.timer) this.clearTimer(this.timer);
    this.nextPollAt = new Date(Date.now() + delay).toISOString();
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.nextPollAt = null;
      this.#poll().catch(() => {});
    }, delay);
    this.timer?.unref?.();
  }
}
