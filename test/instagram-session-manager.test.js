import assert from 'node:assert/strict';
import test from 'node:test';

import { InstagramSessionManager } from '../src/instagram/session-manager.js';

function harness() {
  const contexts = [];
  const timers = [];
  const manager = new InstagramSessionManager({
    idleMs: 30_000,
    setTimer(callback, ms) {
      const timer = { callback, ms, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) { timer.cleared = true; },
    async openContext(options) {
      const context = {
        options,
        pages: [],
        closed: 0,
        async newPage() {
          const page = { closed: 0, async close() { this.closed += 1; } };
          this.pages.push(page);
          return page;
        },
        async close() { this.closed += 1; },
      };
      contexts.push(context);
      return context;
    },
  });
  return { manager, contexts, timers };
}

test('shares one persistent context while isolating concurrent pages', async () => {
  const { manager, contexts } = harness();
  const [left, right] = await Promise.all([
    manager.acquire({ profileDir: './profile-a', headless: true }),
    manager.acquire({ profileDir: './profile-a', headless: true, purpose: 'monitor' }),
  ]);
  assert.equal(contexts.length, 1);
  assert.notEqual(left.page, right.page);
  assert.equal(manager.status()[0].leases, 2);
  await left.release();
  assert.equal(contexts[0].closed, 0);
  await right.release();
  await manager.close();
});

test('rejects a headless-mode conflict for an already open profile', async () => {
  const { manager } = harness();
  const lease = await manager.acquire({ profileDir: './profile-a', headless: true });
  await assert.rejects(
    manager.acquire({ profileDir: './profile-a', headless: false }),
    (error) => error.code === 'session_mode_conflict',
  );
  await lease.release();
  await manager.close();
});

test('closes idle contexts after 30 seconds and shutdown is idempotent', async () => {
  const { manager, contexts, timers } = harness();
  const lease = await manager.acquire({ profileDir: './profile-a' });
  await lease.release();
  assert.equal(timers.at(-1).ms, 30_000);
  await timers.at(-1).callback();
  assert.equal(contexts[0].closed, 1);
  await Promise.all([manager.close(), manager.close()]);
  assert.equal(contexts[0].closed, 1);
});
