/**
 * @fileoverview Tests for the measuring series (buckets by hour or day), metric names, and their routes.
 *
 * Measures are stamped with a fake clock so each bucket is exact. Series are UTC-aligned.
 *
 * @author NooblyJS Team
 * @since 2.0.0
 */

'use strict';

const express = require('express');
const request = require('supertest');
const EventEmitter = require('events');
const createMeasuring = require('../../../src/measuring');

const at = (iso) => new Date(iso);

function addAt(measuring, metric, value, iso) {
  jest.setSystemTime(at(iso));
  measuring.add(metric, value);
}

describe('MeasuringService.series', () => {
  let measuring;

  beforeEach(() => {
    jest.useFakeTimers();
    measuring = createMeasuring('default', {}, new EventEmitter());
  });

  afterEach(() => {
    measuring.analytics?.destroy?.();
    jest.useRealTimers();
  });

  it('buckets measures by UTC day with count, total and average', () => {
    addAt(measuring, 'orders', 10, '2026-12-01T09:00:00Z');
    addAt(measuring, 'orders', 30, '2026-12-01T23:59:59Z');
    addAt(measuring, 'orders', 5, '2026-12-03T00:00:00Z');

    const s = measuring.series('orders', at('2026-12-01T00:00:00Z'), at('2026-12-04T00:00:00Z'));
    expect(s).toEqual([
      { start: '2026-12-01T00:00:00.000Z', count: 2, total: 40, average: 20 },
      { start: '2026-12-03T00:00:00.000Z', count: 1, total: 5, average: 5 },
    ]);
  });

  it('buckets by hour when asked', () => {
    addAt(measuring, 'hits', 1, '2026-12-01T10:15:00Z');
    addAt(measuring, 'hits', 1, '2026-12-01T10:45:00Z');
    addAt(measuring, 'hits', 1, '2026-12-01T12:00:00Z');

    const s = measuring.series('hits', undefined, undefined, { bucket: 'hour' });
    expect(s.map((b) => [b.start, b.count])).toEqual([
      ['2026-12-01T10:00:00.000Z', 2],
      ['2026-12-01T12:00:00.000Z', 1],
    ]);
  });

  it('fill includes empty buckets between the first and last measure', () => {
    addAt(measuring, 'signups', 1, '2026-12-01T08:00:00Z');
    addAt(measuring, 'signups', 1, '2026-12-04T08:00:00Z');

    const s = measuring.series('signups', undefined, undefined, { fill: true });
    expect(s.map((b) => b.count)).toEqual([1, 0, 0, 1]);
    expect(s[1]).toEqual({ start: '2026-12-02T00:00:00.000Z', count: 0, total: 0, average: 0 });
  });

  it('without fill, empty buckets are left out', () => {
    addAt(measuring, 'signups', 1, '2026-12-01T08:00:00Z');
    addAt(measuring, 'signups', 1, '2026-12-04T08:00:00Z');
    expect(measuring.series('signups').map((b) => b.count)).toEqual([1, 1]);
  });

  it('respects the period bounds', () => {
    addAt(measuring, 'x', 1, '2026-11-30T23:00:00Z');
    addAt(measuring, 'x', 1, '2026-12-02T12:00:00Z');
    const s = measuring.series('x', at('2026-12-01T00:00:00Z'), at('2026-12-03T00:00:00Z'));
    expect(s.map((b) => b.start)).toEqual(['2026-12-02T00:00:00.000Z']);
  });

  it('returns an empty list for an unknown metric', () => {
    expect(measuring.series('nothing')).toEqual([]);
    expect(measuring.series('nothing', undefined, undefined, { fill: true })).toEqual([]);
  });

  it('rejects an unknown bucket size', () => {
    expect(() => measuring.series('x', undefined, undefined, { bucket: 'week' })).toThrow(/bucket must be 'hour' or 'day'/);
  });
});

describe('MeasuringService.metricNames', () => {
  it('lists metrics that have measures, sorted', () => {
    jest.useFakeTimers();
    const measuring = createMeasuring('default', {}, new EventEmitter());
    measuring.add('zeta', 1);
    measuring.add('alpha', 1);
    expect(measuring.metricNames()).toEqual(['alpha', 'zeta']);
    measuring.analytics?.destroy?.();
    jest.useRealTimers();
  });
});

describe('Measuring series routes', () => {
  let app;
  let measuring;

  beforeEach(() => {
    jest.useFakeTimers();
    app = express();
    app.use(express.json());
    measuring = createMeasuring('default', { 'express-app': app }, new EventEmitter());
    addAt(measuring, 'orders', 10, '2026-12-01T09:00:00Z');
    addAt(measuring, 'orders', 20, '2026-12-02T09:00:00Z');
  });

  afterEach(() => {
    measuring.analytics?.destroy?.();
    jest.useRealTimers();
  });

  const q = '/services/measuring/api/series/orders/2026-11-30T00:00:00Z/2026-12-03T00:00:00Z';

  it('returns daily buckets', async () => {
    const res = await request(app).get(q).expect(200);
    expect(res.body.map((b) => b.total)).toEqual([10, 20]);
  });

  it('accepts bucket=hour and fill=true', async () => {
    const res = await request(app).get(`${q}?bucket=hour&fill=true`).expect(200);
    // 2026-12-01T09:00 to 2026-12-02T09:00 is 24 hours, so 25 hourly buckets with gaps filled.
    expect(res.body[0].start).toBe('2026-12-01T09:00:00.000Z');
    expect(res.body.length).toBe(25);
    expect(res.body.filter((b) => b.count === 0).length).toBe(23);
  });

  it('rejects an unknown bucket with 400', async () => {
    await request(app).get(`${q}?bucket=week`).expect(400);
  });

  it('lists metric names', async () => {
    const res = await request(app).get('/services/measuring/api/metric-names').expect(200);
    expect(res.body).toEqual(['orders']);
  });

  it('answers 501 when the provider cannot report series', async () => {
    const bare = express();
    bare.use(express.json());
    // A provider with only the write and total methods, like the remote api provider.
    const remoteLike = { add: () => {}, total: () => 0 };
    require('../../../src/measuring/routes')({ 'express-app': bare }, new EventEmitter(), remoteLike, { destroy() {} });
    await request(bare).get(q).expect(501);
    await request(bare).get('/services/measuring/api/metric-names').expect(501);
  });
});
