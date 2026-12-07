/**
 * @fileoverview The working service's start() is async: when it rejects (the worker manager is stopped, its queue is
 * full), the scheduler records a failed run instead of leaving an unhandled rejection. Seen when an app shuts down
 * while a scheduled run is starting: every service stops at once.
 */

'use strict';

const { EventEmitter } = require('node:events');
const SchedulerProvider = require('../../../src/scheduling/providers/scheduling');

describe('a worker whose start() rejects', () => {
  let scheduler;
  let unhandled;
  const onUnhandled = (reason) => unhandled.push(reason);

  beforeEach(() => {
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(async () => {
    process.off('unhandledRejection', onUnhandled);
    await scheduler?.shutdown();
  });

  it('records the run as an error, with the reason, and leaves no unhandled rejection', async () => {
    const events = new EventEmitter();
    const executed = [];
    events.on('scheduler:taskExecuted', (e) => executed.push(e));
    const worker = { start: async () => { throw new Error('Worker manager is stopped'); } };
    scheduler = new SchedulerProvider({}, events, worker);

    await scheduler.startCron({ scriptPath: 'nightly.js' }, '0 1 * * *', 'nightly');
    scheduler.evaluateCronTasks_(new Date(2026, 6, 8, 1, 0, 0, 0));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(unhandled).toEqual([]);
    const last = executed[executed.length - 1];
    expect(last.status).toBe('error');
    expect(String(last.data)).toMatch(/Worker manager is stopped/);
  });
});
