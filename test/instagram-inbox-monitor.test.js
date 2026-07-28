import assert from 'node:assert/strict';
import test from 'node:test';

import { InstagramInboxMonitor } from '../src/instagram/inbox-monitor.js';

function harness(sync) {
  const timers = [];
  let releases = 0;
  const monitor = new InstagramInboxMonitor({
    service: { sync },
    sessionManager: { async acquire() { return { release: async () => { releases += 1; } }; } },
    random: () => 0.5,
    now: () => '2026-07-28T10:00:00.000Z',
    setTimer(callback, delay) {
      const timer = { callback, delay, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) { timer.cleared = true; },
  });
  return { monitor, timers, releases: () => releases };
}

test('starts manually, holds a session, polls without overlap, and stops cleanly', async () => {
  let polls = 0;
  const { monitor, timers, releases } = harness(async () => { polls += 1; });
  const started = await monitor.start({ intervalMs: 60_000 });
  assert.equal(started.status, 'running');
  assert.equal(started.session_held, true);
  assert.equal(polls, 1);
  assert.equal(timers[0].delay, 60_000);
  await timers[0].callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(polls, 2);
  const stopped = await monitor.stop();
  assert.equal(stopped.status, 'stopped');
  assert.equal(releases(), 1);
});

test('stopping during a poll prevents that poll from scheduling another timer', async () => {
  let releasePoll;
  const poll = new Promise((resolve) => { releasePoll = resolve; });
  const { monitor, timers } = harness(async () => poll);
  const starting = monitor.start();
  await new Promise((resolve) => setImmediate(resolve));
  const stopping = monitor.stop();
  releasePoll();
  await Promise.all([starting, stopping]);
  assert.equal(monitor.status().status, 'stopped');
  assert.equal(timers.length, 0);
});

test('uses exponential backoff capped at 15 minutes', async () => {
  const { monitor, timers } = harness(async () => { throw new Error('temporary'); });
  await monitor.start({ intervalMs: 60_000, maxBackoffMs: 900_000 });
  assert.equal(timers[0].delay, 60_000);
  for (let index = 0; index < 5; index += 1) {
    await timers.at(-1).callback();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(timers.map((timer) => timer.delay), [60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
  await monitor.stop();
});

test('pauses on authentication and never schedules an automatic resume', async () => {
  const error = Object.assign(new Error('login'), { code: 'instagram_auth_required' });
  const { monitor, timers, releases } = harness(async () => { throw error; });
  const state = await monitor.start();
  assert.equal(state.status, 'paused');
  assert.equal(state.pause_reason, 'instagram_auth_required');
  assert.equal(timers.length, 0);
  assert.equal(releases(), 1);
});

test('applies plus or minus fifteen percent jitter to the default interval', async () => {
  const observed = [];
  for (const random of [0, 1]) {
    const timers = [];
    const monitor = new InstagramInboxMonitor({ service: { sync: async () => {} },
      sessionManager: { async acquire() { return { release: async () => {} }; } }, random: () => random,
      setTimer(callback, delay) { const timer = { callback, delay, unref() {} }; timers.push(timer); return timer; },
      clearTimer() {} });
    await monitor.start();
    observed.push(timers[0].delay);
    await monitor.stop();
  }
  assert.deepEqual(observed, [51_000, 69_000]);
});
