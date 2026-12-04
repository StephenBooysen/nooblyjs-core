/**
 * @fileoverview Measuring service for capturing and aggregating metrics
 * with time-based filtering and statistical calculations.
 * @author NooblyJS Team
 * @version 1.0.14
 * @since 1.0.0
 */

'use strict';

/** Bucket sizes for series(), in milliseconds. */
const BUCKET_MS = { hour: 60 * 60 * 1000, day: 24 * 60 * 60 * 1000 };

/**
 * A class that implements a measuring service for metrics collection.
 * Provides methods for adding measures and calculating statistics over time periods.
 * @class
 */
class MeasuringService {
  /**
   * Initializes the measuring service with metric storage.
   * @param {Object=} options Configuration options for the service.
   * @param {EventEmitter=} eventEmitter Optional event emitter for measuring events.
   */
  constructor(options, eventEmitter) {
    /** @private @const {!Map<string, Array<{value: number, timestamp: Date}>>} */
    this.metrics = new Map(); // Stores metrics: Map<metricName, Array<{value: number, timestamp: Date}>>
    /** @private @const {Object} */
    this.options = options || {};
    /** @private @const {EventEmitter} */
    this.eventEmitter_ = eventEmitter;

    // Initialize logger from dependencies
    const { dependencies = {} } = this.options;
    /** @private */
    this.logger = dependencies.logging || null;

    // Settings configuration
    this.settings = {};
    this.settings.description = "Configuration settings for the measuring service";
    this.settings.list = [
      { setting: 'dataRetention', type: 'number', values: null },
      { setting: 'aggregationInterval', type: 'number', values: null },
      { setting: 'metricsLimit', type: 'number', values: null }
    ];
    this.settings.dataRetention = options.dataRetention || 30;
    this.settings.aggregationInterval = options.aggregationInterval || 60;
    this.settings.metricsLimit = options.metricsLimit || 1000;
  }

  /**
   * Adds a measure to a specified metric with current timestamp.
   * @param {string} metricName The name of the metric.
   * @param {number} value The value of the measure.
   * @return {void}
   */
  add(metricName, value) {
    if (!this.metrics.has(metricName)) {
      this.metrics.set(metricName, []);
    }
    const measure = { value, timestamp: new Date() };
    this.metrics.get(metricName).push(measure);
    if (this.eventEmitter_)
      this.eventEmitter_.emit('measuring:add', { metricName, measure });
  }

  /**
   * Filters measures within a specified date range.
   * @param {string} metricName The name of the metric.
   * @param {Date=} startDate The start date of the period (inclusive). Omit for no lower bound.
   * @param {Date=} endDate The end date of the period (inclusive). Omit for no upper bound.
   * @return {Array<{value: number, timestamp: Date}>} An array of measures within the period.
   * @private
   */
  _filterMeasuresByPeriod(metricName, startDate, endDate) {
    // Debug logging removed for production
    const measures = this.metrics.get(metricName);
    if (!measures) {
      return [];
    }
    // A missing bound is open: total('visits') covers all time.
    const from = startDate ? new Date(startDate).getTime() : -Infinity;
    const to = endDate ? new Date(endDate).getTime() : Infinity;
    return measures.filter((measure) => {
      const timestamp = measure.timestamp.getTime();
      return timestamp >= from && timestamp <= to;
    });
  }

  /**
   * Returns all measures for a given metric within a specified date range.
   * @param {string} metricName The name of the metric.
   * @param {Date} startDate The start date of the period (inclusive).
   * @param {Date} endDate The end date of the period (inclusive).
   * @return {Array<{value: number, timestamp: Date}>} An array of measures.
   */
  list(metricName, startDate, endDate) {
    const measures = this._filterMeasuresByPeriod(
      metricName,
      startDate,
      endDate,
    );
    if (this.eventEmitter_)
      this.eventEmitter_.emit('measuring:list', {
        metricName,
        startDate,
        endDate,
        measures,
      });
    return measures;
  }

  /**
   * Calculates the total of all measures for a given metric within a specified date range.
   * @param {string} metricName The name of the metric.
   * @param {Date} startDate The start date of the period (inclusive).
   * @param {Date} endDate The end date of the period (inclusive).
   * @return {number} The total sum of measures.
   */
  total(metricName, startDate, endDate) {
    const measures = this._filterMeasuresByPeriod(
      metricName,
      startDate,
      endDate,
    );
    const total = measures.reduce((sum, measure) => sum + measure.value, 0);
    if (this.eventEmitter_)
      this.eventEmitter_.emit('measuring:total', {
        metricName,
        startDate,
        endDate,
        total,
      });
    return total;
  }

  /**
   * Calculates the average of all measures for a given metric within a specified date range.
   * @param {string} metricName The name of the metric.
   * @param {Date} startDate The start date of the period (inclusive).
   * @param {Date} endDate The end date of the period (inclusive).
   * @return {number} The average of measures.
   */
  average(metricName, startDate, endDate) {
    const measures = this._filterMeasuresByPeriod(
      metricName,
      startDate,
      endDate,
    );
    if (measures.length === 0) {
      if (this.eventEmitter_)
        this.eventEmitter_.emit('measuring:average', {
          metricName,
          startDate,
          endDate,
          average: 0,
        });
      return 0;
    }
    const sum = measures.reduce((acc, measure) => acc + measure.value, 0);
    const average = sum / measures.length;
    if (this.eventEmitter_)
      this.eventEmitter_.emit('measuring:average', {
        metricName,
        startDate,
        endDate,
        average,
      });
    return average;
  }

  /**
   * Buckets a metric's measures in a period by hour or day (UTC), for charts and daily reports.
   *
   * Each bucket reports its start, the number of measures, their total and their average. With `fill` set,
   * buckets with no measures between the first and last bucket are included with zeros, so a chart has no gaps.
   * Without it, only buckets that have measures are returned.
   *
   * @param {string} metricName The name of the metric.
   * @param {Date|string=} startDate Start of the period (inclusive). Omit for no lower bound.
   * @param {Date|string=} endDate End of the period (inclusive). Omit for no upper bound.
   * @param {{bucket?: 'hour'|'day', fill?: boolean}=} options Bucket size (default 'day') and gap filling (default false).
   * @return {Array<{start: string, count: number, total: number, average: number}>} Buckets in time order.
   * @throws {Error} When the bucket is not 'hour' or 'day'.
   */
  series(metricName, startDate, endDate, options = {}) {
    const bucket = options.bucket || 'day';
    const size = BUCKET_MS[bucket];
    if (!size) throw new Error(`series: bucket must be 'hour' or 'day', not '${bucket}'`);

    const byStart = new Map();
    for (const measure of this._filterMeasuresByPeriod(metricName, startDate, endDate)) {
      const start = Math.floor(measure.timestamp.getTime() / size) * size;
      const entry = byStart.get(start) || { start, count: 0, total: 0 };
      entry.count += 1;
      entry.total += measure.value;
      byStart.set(start, entry);
    }

    let starts = [...byStart.keys()].sort((a, b) => a - b);
    if (options.fill && starts.length > 0) {
      const filled = [];
      for (let t = starts[0]; t <= starts[starts.length - 1]; t += size) filled.push(t);
      starts = filled;
    }
    return starts.map((start) => {
      const entry = byStart.get(start) || { start, count: 0, total: 0 };
      return {
        start: new Date(start).toISOString(),
        count: entry.count,
        total: entry.total,
        average: entry.count === 0 ? 0 : entry.total / entry.count,
      };
    });
  }

  /**
   * Names of every metric that has at least one measure, sorted.
   * @return {Array<string>} Metric names.
   */
  metricNames() {
    return [...this.metrics.keys()].sort();
  }

  /**
   * Get all settings for the measuring service.
   * @return {Promise<Object>} A promise that resolves to the settings object.
   */
  async getSettings() {
    return this.settings;
  }

  /**
   * Save settings for the measuring service.
   * @param {Object} settings The settings to save.
   * @return {Promise<void>} A promise that resolves when settings are saved.
   */
  async saveSettings(settings) {
    for (let i = 0; i < this.settings.list.length; i++) {
      if (settings[this.settings.list[i].setting] != null) {
        this.settings[this.settings.list[i].setting] = settings[this.settings.list[i].setting];
        this.logger?.info(`[${this.constructor.name}] Setting changed`, {
          setting: this.settings.list[i].setting,
          newValue: settings[this.settings.list[i].setting],
          operation: 'saveSettings'
        });
      }
    }
  }
}

module.exports = MeasuringService;
