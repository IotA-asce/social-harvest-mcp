import path from 'node:path';

import { openInstagramContext } from './session.js';

export class InstagramSessionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'InstagramSessionError';
    this.code = code;
    this.details = details;
  }
}

export class InstagramSessionManager {
  constructor({ openContext = openInstagramContext, idleMs = 30_000,
    setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    this.openContext = openContext;
    this.idleMs = idleMs;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.sessions = new Map();
    this.closing = null;
  }

  async acquire({ profileDir = './.playwright-profile/instagram', headless = true, purpose = 'operation' } = {}) {
    if (this.closing) throw new InstagramSessionError('session_manager_closing', 'Instagram sessions are shutting down.');
    const resolved = path.resolve(profileDir);
    let session = this.sessions.get(resolved);
    if (session && session.headless !== headless) {
      throw new InstagramSessionError(
        'session_mode_conflict',
        `The Instagram profile is already open in ${session.headless ? 'headless' : 'visible'} mode.`,
        { profile_dir: resolved, active_headless: session.headless, requested_headless: headless },
      );
    }
    if (!session) {
      session = {
        profileDir: resolved,
        headless,
        context: null,
        opening: null,
        leases: new Set(),
        idleTimer: null,
        closed: false,
      };
      session.opening = Promise.resolve(this.openContext({ profileDir: resolved, headless }))
        .then((context) => {
          session.context = context;
          session.opening = null;
          return context;
        })
        .catch((error) => {
          this.sessions.delete(resolved);
          throw error;
        });
      this.sessions.set(resolved, session);
    }
    if (session.idleTimer) {
      this.clearTimer(session.idleTimer);
      session.idleTimer = null;
    }
    const context = session.context || await session.opening;
    const page = await context.newPage();
    const token = Symbol(purpose);
    session.leases.add(token);
    let released = false;
    return {
      context,
      page,
      profileDir: resolved,
      purpose,
      release: async () => {
        if (released) return;
        released = true;
        session.leases.delete(token);
        await page.close().catch(() => {});
        if (session.leases.size === 0 && !session.closed) this.#scheduleIdleClose(session);
      },
    };
  }

  #scheduleIdleClose(session) {
    if (session.idleTimer) this.clearTimer(session.idleTimer);
    session.idleTimer = this.setTimer(() => {
      this.#closeSession(session).catch(() => {});
    }, this.idleMs);
    session.idleTimer?.unref?.();
  }

  async #closeSession(session) {
    if (session.closed || session.leases.size > 0) return;
    session.closed = true;
    if (session.idleTimer) this.clearTimer(session.idleTimer);
    session.idleTimer = null;
    this.sessions.delete(session.profileDir);
    const context = session.context || await session.opening?.catch(() => null);
    await context?.close().catch(() => {});
  }

  status() {
    return [...this.sessions.values()].map((session) => ({
      profile_dir: session.profileDir,
      headless: session.headless,
      leases: session.leases.size,
      opening: Boolean(session.opening),
      idle_close_scheduled: Boolean(session.idleTimer),
    }));
  }

  async close() {
    if (this.closing) return this.closing;
    this.closing = Promise.all([...this.sessions.values()].map(async (session) => {
      session.leases.clear();
      await this.#closeSession(session);
    })).then(() => undefined);
    try {
      return await this.closing;
    } finally {
      this.closing = null;
    }
  }
}

export const instagramSessionManager = new InstagramSessionManager();

export async function leaseInstagramPage(options) {
  return instagramSessionManager.acquire(options);
}
